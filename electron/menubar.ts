import { createHash } from "node:crypto";
import type {
  AccountRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  MergedAccountParticipation,
  MergedCalendarEvent,
  ResponseStatus,
  SubCalendarRecord,
} from "../src/types/calendar";

export const DEFAULT_LOOKAHEAD_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_PRE_MEETING_LEAD_MS = 60_000;
export const DEFAULT_MAX_TITLE_LENGTH = 26;

export interface RendererSyncPayload {
  origin?: string;
  documentId: string;
  isHydrated: boolean;
  authRequired?: boolean;
  resetPending?: boolean;
  revision: number;
  serverCursor: string | null;
  soloAccountId: string | null;
  accounts?: AccountRecord[];
  calendars?: SubCalendarRecord[];
  events?: CalendarEventRecord[];
  mergedEvents?: MergedCalendarEvent[];
}

export interface DesktopStatusSnapshot {
  isDesktop: true;
  appUrl: string;
  origin: string;
  authMode: "cookie" | "bearer-fallback" | "unauthenticated";
  recoveryRequired: boolean;
  recoveryReason: string | null;
  shortcutRegistered: boolean;
  launchAtLogin: boolean;
  soloAccountId: string | null;
  lastSyncedAt: string | null;
}

export interface DavecalDesktopBridge {
  syncState(payload: RendererSyncPayload): void;
  setTheme?(themeId: string): void;
  getInitialThemeId?(): string;
  openExternalMeeting(url: string): Promise<{ ok: boolean; error?: string }>;
  startGoogleOAuth(startPath?: string): Promise<{ ok: boolean; error?: string }>;
  getDesktopStatus(): Promise<DesktopStatusSnapshot>;
  setLaunchAtLogin(enabled: boolean): Promise<{ ok: boolean; launchAtLogin: boolean }>;
  retryAuth(): Promise<{ ok: boolean; error?: string }>;
  onFocusEvent(cb: (eventId: string) => void): () => void;
  onRefreshRequested(cb: () => void): () => void;
  onWindowShown?(cb: () => void): () => void;
}

export interface TrayAgendaItem {
  occurrenceKey: string;
  primaryEventId: string;
  mergeKey: string;
  title: string;
  startIso: string;
  endIso: string;
  startMs: number;
  endMs: number;
  isAllDay: boolean;
  isActive: boolean;
  timeLabel: string;
  primaryColorHex: string;
  accountColors: string[];
  primaryShortLabel: string;
  conferenceUrl: string | null;
  responseRank: number;
}

export interface MenuBarSnapshot {
  trayTitle: string;
  tooltip: string;
  activeEvent: TrayAgendaItem | null;
  nextEvent: TrayAgendaItem | null;
  conflictingEvents: TrayAgendaItem[];
  joinTarget: TrayAgendaItem | null;
  joinTargets: TrayAgendaItem[];
  agendaItems: TrayAgendaItem[];
  nextTransitionMs: number | null;
}

export interface PreMeetingHudCandidate {
  occurrenceKey: string;
  primaryEventId: string;
  title: string;
  startIso: string;
  endIso: string;
  startMs: number;
  secondsUntilStart: number;
  minutesUntilStart: number;
  timeLabel: string;
  primaryColorHex: string;
  primaryShortLabel: string;
  conferenceUrl: string | null;
  revision?: number;
  hudTheme?: Record<string, string>;
}

export interface PreMeetingHudTracker {
  dismissedKeys: Set<string>;
  joinedKeys: Set<string>;
}

export interface PreMeetingHudWindowOptions {
  width: number;
  height: number;
  frame: false;
  resizable: false;
  minimizable: false;
  maximizable: false;
  fullscreenable: false;
  alwaysOnTop: true;
  skipTaskbar: true;
  focusable: false;
  acceptFirstMouse: true;
  hiddenInMissionControl?: true;
  type?: "panel";
  backgroundColor: string;
  show: false;
  webPreferences: {
    preload: string;
    sandbox: true;
    contextIsolation: true;
    nodeIntegration: false;
  };
}

export interface DiskCacheSnapshot {
  version: 1;
  origin: string;
  savedAt: string;
  cursor: string | null;
  accounts: AccountRecord[];
  calendars: SubCalendarRecord[];
  events: CalendarEventRecord[];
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

function responseRank(status: ResponseStatus | null): number {
  if (status === null) return 3;
  return RESPONSE_RANK[status] ?? 3;
}

function accessRoleRank(role: string): number {
  return ACCESS_ROLE_RANK[role] ?? 4;
}

function compareStringsAsc(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function extractDateKey(iso: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  if (match) return match[1];
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.trim();
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function localDayBounds(nowMs: number): { dayStartMs: number; dayEndMs: number; todayKey: string } {
  const d = new Date(nowMs);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return { dayStartMs: start.getTime(), dayEndMs: end.getTime(), todayKey };
}

function isRecognizedMeetingUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  if (host === "meet.google.com") {
    return /^\/(?:lookup\/[^/?#]+|_meet\/[^/?#]+|[a-z0-9]{2,}-[a-z0-9]{2,}-[a-z0-9]{2,}|[a-z0-9-]{6,})\/?$/i.test(
      pathname,
    );
  }

  if (
    host === "zoom.us" ||
    host.endsWith(".zoom.us") ||
    host === "zoom.com" ||
    host.endsWith(".zoom.com") ||
    host.endsWith(".zoomgov.com")
  ) {
    return /^\/(?:j|w|wc|my|s)\/[^?#]+/i.test(pathname);
  }

  if (
    host === "teams.microsoft.com" ||
    host.endsWith(".teams.microsoft.com") ||
    host === "teams.live.com"
  ) {
    return /^\/(?:l\/meetup-join|meet)\/[^?#]+/i.test(pathname);
  }

  if (host === "webex.com" || host.endsWith(".webex.com")) {
    return /^\/(?:meet|join|m|wbxmjs)\/[^?#]+/i.test(pathname);
  }

  if (
    host === "whereby.com" ||
    host.endsWith(".whereby.com") ||
    host === "around.co" ||
    host.endsWith(".around.co") ||
    host === "chime.aws" ||
    host.endsWith(".chime.aws") ||
    host === "meet.jit.si" ||
    host === "bluejeans.com" ||
    host.endsWith(".bluejeans.com") ||
    host.endsWith(".daily.co") ||
    host === "tuple.app" ||
    host.endsWith(".tuple.app")
  ) {
    return /^\/[^?#]+/i.test(pathname);
  }

  if (
    host === "gotomeeting.com" ||
    host.endsWith(".gotomeeting.com") ||
    host === "goto.com" ||
    host.endsWith(".goto.com")
  ) {
    return /^\/join\/[^?#]+/i.test(pathname);
  }

  if (host === "cal.com" || host.endsWith(".cal.com")) {
    return /^\/video\/[^?#]+/i.test(pathname);
  }

  if (host === "riverside.fm" || host.endsWith(".riverside.fm")) {
    return /^\/studio\/[^?#]+/i.test(pathname);
  }

  if (host === "app.slack.com") {
    return /^\/huddle\/[^?#]+/i.test(pathname);
  }

  return false;
}

export function validateConferenceUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  if (parsed.port !== "") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (!isRecognizedMeetingUrl(parsed)) return null;

  return parsed.toString();
}

function scanTextForMeetingUrls(text: string | null | undefined): string | null {
  if (!text || typeof text !== "string") return null;
  const urlMatches = text.match(/https:\/\/[^\s<>"'`]+/gi);
  if (!urlMatches) return null;

  for (const rawMatch of urlMatches) {
    // Strip trailing prose punctuation that often trails pasted URLs in invite descriptions.
    const cleaned = rawMatch.replace(/[.,;:!?)\]>]+$/, "");
    const validated = validateConferenceUrl(cleaned);
    if (validated) return validated;
  }
  return null;
}

export function extractConferenceUrl(event: {
  conferenceUrl?: string | null;
  location?: string | null;
  description?: string | null;
}): string | null {
  return (
    validateConferenceUrl(event.conferenceUrl) ??
    scanTextForMeetingUrls(event.location) ??
    scanTextForMeetingUrls(event.description)
  );
}

export function sortAccountsDeterministically(
  accounts: readonly AccountRecord[],
): AccountRecord[] {
  return [...accounts].sort((a, b) => {
    const aMs = Date.parse(a.createdAt);
    const bMs = Date.parse(b.createdAt);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
      return aMs - bMs;
    }
    const createdCmp = compareStringsAsc(a.createdAt, b.createdAt);
    if (createdCmp !== 0) return createdCmp;
    const emailCmp = compareStringsAsc(a.email.toLowerCase(), b.email.toLowerCase());
    if (emailCmp !== 0) return emailCmp;
    return compareStringsAsc(a.id, b.id);
  });
}

export function resolveEffectiveSoloAccountId(
  accounts: readonly AccountRecord[],
  soloAccountId: string | null | undefined,
): string | null {
  if (!soloAccountId) return null;
  return accounts.some((a) => a.id === soloAccountId) ? soloAccountId : null;
}

export function isAccountVisible(
  account: AccountRecord,
  effectiveSoloAccountId: string | null,
): boolean {
  // Soloing temporarily overrides account.enabled without persisting mutations.
  return effectiveSoloAccountId !== null ? account.id === effectiveSoloAccountId : account.enabled;
}

export function mergeRawEventsForDesktop(input: {
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  events: readonly CalendarEventRecord[];
  soloAccountId?: string | null;
}): MergedCalendarEvent[] {
  const orderedAccounts = sortAccountsDeterministically(input.accounts);
  const effectiveSolo = resolveEffectiveSoloAccountId(orderedAccounts, input.soloAccountId);
  const accountById = new Map<string, AccountRecord>();
  const accountOrderIndex = new Map<string, number>();

  orderedAccounts.forEach((account, index) => {
    accountById.set(account.id, account);
    accountOrderIndex.set(account.id, index);
  });

  const calendarById = new Map<string, SubCalendarRecord>();
  for (const cal of input.calendars) {
    calendarById.set(cal.id, cal);
  }

  // Deduplicate input events by id keeping newest changeSeq/updatedAt.
  const dedupedById = new Map<string, CalendarEventRecord>();
  for (const ev of input.events) {
    const existing = dedupedById.get(ev.id);
    if (!existing) {
      dedupedById.set(ev.id, ev);
      continue;
    }
    const evSeq = /^\d+$/.test(ev.changeSeq) ? BigInt(ev.changeSeq) : 0n;
    const exSeq = /^\d+$/.test(existing.changeSeq) ? BigInt(existing.changeSeq) : 0n;
    if (evSeq > exSeq || (evSeq === exSeq && ev.updatedAt > existing.updatedAt)) {
      dedupedById.set(ev.id, ev);
    }
  }

  interface CandidateCopy {
    event: CalendarEventRecord;
    account: AccountRecord;
    calendar: SubCalendarRecord;
    accountIndex: number;
  }

  const groups = new Map<string, CandidateCopy[]>();
  for (const event of dedupedById.values()) {
    if (event.deletedAt !== null || event.status === "cancelled") continue;
    const account = accountById.get(event.accountId);
    if (!account || !isAccountVisible(account, effectiveSolo)) continue;
    const calendar = calendarById.get(event.subCalendarId);
    if (!calendar || calendar.accountId !== account.id || !calendar.visible) continue;

    const cleanUid = event.iCalUid?.trim() || null;
    let mergeKey: string;
    if (cleanUid !== null) {
      if (event.isAllDay) {
        mergeKey = `uid:${cleanUid}::allday:${extractDateKey(event.startIso)}`;
      } else {
        const startMs = Date.parse(event.startIso);
        mergeKey = Number.isFinite(startMs)
          ? `uid:${cleanUid}::timed:${startMs}`
          : `uid:${cleanUid}::raw:${event.startIso}`;
      }
    } else {
      mergeKey = `event:${event.id}`;
    }

    const list = groups.get(mergeKey);
    const entry: CandidateCopy = {
      event,
      account,
      calendar,
      accountIndex: accountOrderIndex.get(account.id) ?? Number.MAX_SAFE_INTEGER,
    };
    if (list) {
      list.push(entry);
    } else {
      groups.set(mergeKey, [entry]);
    }
  }

  const sortable: Array<{
    event: MergedCalendarEvent;
    startMs: number;
    endMs: number;
  }> = [];
  for (const [mergeKey, copies] of groups.entries()) {
    if (copies.length > 1) {
      copies.sort((a, b) => {
        if (a.calendar.muted !== b.calendar.muted) {
          return a.calendar.muted ? 1 : -1;
        }
        const rA = responseRank(a.event.selfResponseStatus);
        const rB = responseRank(b.event.selfResponseStatus);
        if (rA !== rB) return rA - rB;

        const aIsOrg =
          a.event.organizerEmail !== null &&
          a.event.organizerEmail.toLowerCase() === a.account.email.toLowerCase();
        const bIsOrg =
          b.event.organizerEmail !== null &&
          b.event.organizerEmail.toLowerCase() === b.account.email.toLowerCase();
        if (aIsOrg !== bIsOrg) return aIsOrg ? -1 : 1;

        const roleCmp =
          accessRoleRank(a.calendar.accessRole) - accessRoleRank(b.calendar.accessRole);
        if (roleCmp !== 0) return roleCmp;

        if (a.calendar.primary !== b.calendar.primary) {
          return a.calendar.primary ? -1 : 1;
        }
        if (a.accountIndex !== b.accountIndex) {
          return a.accountIndex - b.accountIndex;
        }
        const calCmp = compareStringsAsc(a.calendar.id, b.calendar.id);
        if (calCmp !== 0) return calCmp;
        return compareStringsAsc(a.event.id, b.event.id);
      });
    }

    const primary = copies[0];
    const participations: MergedAccountParticipation[] = copies.map((c) => ({
      accountId: c.account.id,
      subCalendarId: c.calendar.id,
      eventId: c.event.id,
      googleEventId: c.event.googleEventId,
      email: c.account.email,
      shortLabel: c.account.shortLabel,
      colorHex: c.account.colorHex,
      selfResponseStatus: c.event.selfResponseStatus,
      isMutedCalendar: c.calendar.muted,
      accessRole: c.calendar.accessRole,
    }));

    let firstValidConference: string | null = null;
    for (const c of copies) {
      const url = extractConferenceUrl(c.event);
      if (url !== null) {
        firstValidConference = url;
        break;
      }
    }
    const firstNonEmpty = <
      K extends
        | "location"
        | "description"
        | "htmlLink"
        | "organizerEmail"
        | "timeZone"
        | "recurringEventId",
    >(
      key: K,
    ): string | null => {
      for (const c of copies) {
        const val = c.event[key];
        if (typeof val === "string" && val.trim().length > 0) return val;
      }
      return null;
    };

    let attendees: CalendarEventRecord["attendees"];
    if (copies.length === 1 && primary.event.attendees.length <= 1) {
      attendees =
        primary.event.attendees.length === 1 &&
        primary.event.attendees[0].email.trim().length > 0
          ? [primary.event.attendees[0]]
          : [];
    } else {
      const attendeeMap = new Map<string, CalendarEventRecord["attendees"][number]>();
      for (const c of copies) {
        for (const att of c.event.attendees) {
          const normEmail = att.email.trim().toLowerCase();
          if (!normEmail || attendeeMap.has(normEmail)) continue;
          attendeeMap.set(normEmail, att);
        }
      }
      attendees = Array.from(attendeeMap.values());
    }

    const isDeclinedAll = participations.every((p) => p.selfResponseStatus === "declined");
    const isMutedOnly = participations.every((p) => p.isMutedCalendar);
    const nonDeclined = participations.filter((p) => p.selfResponseStatus !== "declined");
    const hasAccepted = nonDeclined.some((p) => p.selfResponseStatus === "accepted");
    const status: MergedCalendarEvent["status"] = copies.some(
      (c) => c.event.status === "confirmed",
    )
      ? "confirmed"
      : "tentative";
    const isTentativeOnly =
      !isDeclinedAll &&
      !hasAccepted &&
      (nonDeclined.some((p) => p.selfResponseStatus === "tentative") ||
        (nonDeclined.every((p) => p.selfResponseStatus === null) && status === "tentative"));

    let latestUpdatedAt = primary.event.updatedAt;
    for (let i = 1; i < copies.length; i += 1) {
      if (copies[i].event.updatedAt > latestUpdatedAt) {
        latestUpdatedAt = copies[i].event.updatedAt;
      }
    }

    const mergedEvent: MergedCalendarEvent = {
      mergeKey,
      iCalUid: primary.event.iCalUid?.trim() || null,
      primaryEventId: primary.event.id,
      primaryAccountId: primary.account.id,
      primaryColorHex: primary.account.colorHex,
      primaryShortLabel: primary.account.shortLabel,
      title: primary.event.title,
      description: firstNonEmpty("description"),
      location: firstNonEmpty("location"),
      htmlLink: firstNonEmpty("htmlLink"),
      conferenceUrl: firstValidConference,
      startIso: primary.event.startIso,
      endIso: primary.event.endIso,
      isAllDay: primary.event.isAllDay,
      timeZone: firstNonEmpty("timeZone"),
      status,
      organizerEmail: firstNonEmpty("organizerEmail"),
      attendees,
      recurringEventId: firstNonEmpty("recurringEventId"),
      isDeclinedAll,
      isTentativeOnly,
      isMutedOnly,
      participations,
      updatedAt: latestUpdatedAt,
    };

    sortable.push({
      event: mergedEvent,
      startMs: Date.parse(mergedEvent.startIso),
      endMs: Date.parse(mergedEvent.endIso),
    });
  }

  sortable.sort((a, b) => {
    if (Number.isFinite(a.startMs) && Number.isFinite(b.startMs) && a.startMs !== b.startMs) {
      return a.startMs - b.startMs;
    }
    if (Number.isFinite(a.endMs) && Number.isFinite(b.endMs) && a.endMs !== b.endMs) {
      return a.endMs - b.endMs;
    }
    if (a.event.isAllDay !== b.event.isAllDay) return a.event.isAllDay ? -1 : 1;
    const titleCmp = compareStringsAsc(a.event.title, b.event.title);
    if (titleCmp !== 0) return titleCmp;
    return compareStringsAsc(a.event.mergeKey, b.event.mergeKey);
  });

  const merged = new Array<MergedCalendarEvent>(sortable.length);
  for (let i = 0; i < sortable.length; i += 1) {
    merged[i] = sortable[i].event;
  }
  return merged;
}

export function makeOccurrenceKey(event: {
  iCalUid: string | null;
  primaryEventId: string;
  startIso: string;
  isAllDay: boolean;
}): string {
  const uid = event.iCalUid?.trim();
  const base = uid || event.primaryEventId;
  if (event.isAllDay) {
    return `${base}::allday:${extractDateKey(event.startIso)}`;
  }
  const ms = Date.parse(event.startIso);
  return `${base}::${Number.isFinite(ms) ? ms : event.startIso}`;
}

export function truncateTrayTitle(
  title: string,
  maxLength: number = DEFAULT_MAX_TITLE_LENGTH,
): string {
  const cleaned = title.replace(/\s+/g, " ").trim() || "(Untitled)";
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

const TIME_RANGE_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function resolveCurrentSystemTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

function getTimeRangeFormatter(locale: string, timeZone?: string): Intl.DateTimeFormat {
  const effectiveTz = timeZone ?? resolveCurrentSystemTimeZone();
  const cacheKey = `${locale}::${effectiveTz ?? ""}`;
  let fmt = TIME_RANGE_FORMATTER_CACHE.get(cacheKey);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      hour: "numeric",
      minute: "2-digit",
      ...(effectiveTz ? { timeZone: effectiveTz } : {}),
    });
    TIME_RANGE_FORMATTER_CACHE.set(cacheKey, fmt);
  }
  return fmt;
}

export function formatTimeRangeLabel(
  startMs: number,
  endMs: number,
  isAllDay: boolean,
  locale: string = "en-US",
  timeZone?: string,
): string {
  if (isAllDay) return "All day";
  const fmt = getTimeRangeFormatter(locale, timeZone);
  return `${fmt.format(new Date(startMs))} – ${fmt.format(new Date(endMs))}`;
}

export function formatCountdownTitle(
  kind: "active" | "upcoming",
  deltaMs: number,
  title: string,
  maxTitleLength: number = DEFAULT_MAX_TITLE_LENGTH,
): string {
  const shortTitle = truncateTrayTitle(title, maxTitleLength);
  const mins = Math.max(1, Math.ceil(deltaMs / 60_000));
  if (kind === "active") {
    return `Now · ${mins}m left · ${shortTitle}`;
  }
  if (mins < 60) {
    return `${mins}m · ${shortTitle}`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  const prefix = remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
  return `${prefix} · ${shortTitle}`;
}

function resolveOwnEventResponseRank(
  event: MergedCalendarEvent,
  ownEmails?: ReadonlySet<string>,
): number {
  // Rank: 0 = accepted, 1 = tentative (Maybe), 2 = needsAction / unresponded.
  const candidateEmails =
    ownEmails && ownEmails.size > 0
      ? ownEmails
      : new Set(
          event.participations
            .filter((p) => !p.isMutedCalendar && p.selfResponseStatus !== "declined")
            .map((p) => p.email.trim().toLowerCase())
            .filter(Boolean),
        );

  let bestAttendeeRank: number | null = null;
  if (candidateEmails.size > 0 && Array.isArray(event.attendees)) {
    for (const att of event.attendees) {
      const email = typeof att.email === "string" ? att.email.trim().toLowerCase() : "";
      if (!email || !candidateEmails.has(email) || att.responseStatus === "declined") {
        continue;
      }
      const rank =
        att.responseStatus === "accepted" ? 0 : att.responseStatus === "tentative" ? 1 : 2;
      if (bestAttendeeRank === null || rank < bestAttendeeRank) {
        bestAttendeeRank = rank;
      }
    }
  }
  if (bestAttendeeRank !== null) {
    return bestAttendeeRank;
  }

  // Self-created 0-attendee personal appointments (e.g. doctor / PT appointments on your own calendar)
  // carry `attendees: []` and `selfResponseStatus: null` in Google Calendar, so treat them as confirmed (0).
  if (!Array.isArray(event.attendees) || event.attendees.length === 0) {
    const orgEmail =
      typeof event.organizerEmail === "string" ? event.organizerEmail.trim().toLowerCase() : "";
    if (orgEmail && candidateEmails.has(orgEmail)) {
      return 0;
    }
  }

  let bestPartRank = 2;
  for (const p of event.participations) {
    if (p.isMutedCalendar || p.selfResponseStatus === "declined") continue;
    const rank =
      p.selfResponseStatus === "accepted" ? 0 : p.selfResponseStatus === "tentative" ? 1 : 2;
    if (rank < bestPartRank) {
      bestPartRank = rank;
    }
  }
  return bestPartRank;
}

function formatTrayConflictLabel(
  primary: TrayAgendaItem,
  coStartingOrActive: readonly TrayAgendaItem[],
  staggeredOverlapsCount: number,
  maxTitleLength: number,
): string {
  // Co-starting (upcoming) or concurrently active meetings show both short titles side-by-side,
  // plus `(+N)` when 3+ collide or when staggered partial overlaps exist in the same block.
  if (coStartingOrActive.length <= 1) {
    const base = truncateTrayTitle(primary.title, maxTitleLength);
    return staggeredOverlapsCount > 0 ? `${base} (+${staggeredOverlapsCount})` : base;
  }

  const perItemMax = Math.max(12, Math.floor((maxTitleLength + 8) / 2));
  const first = truncateTrayTitle(coStartingOrActive[0].title, perItemMax);
  const second = truncateTrayTitle(coStartingOrActive[1].title, perItemMax);
  const extraCount = coStartingOrActive.length - 2 + staggeredOverlapsCount;
  return extraCount > 0 ? `${first} / ${second} (+${extraCount})` : `${first} / ${second}`;
}

function formatRawCountdownPrefix(kind: "active" | "upcoming", deltaMs: number): string {
  const mins = Math.max(1, Math.ceil(deltaMs / 60_000));
  if (kind === "active") {
    return `Now · ${mins}m left`;
  }
  if (mins < 60) {
    return `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
}

interface AgendaItemFilterBounds {
  minTimedEndMs: number;
  allDayStartBeforeMs: number;
  allDayEndAfterMs: number;
}

function toAgendaItem(
  event: MergedCalendarEvent,
  nowMs: number,
  locale?: string,
  timeZone?: string,
  ownEmails?: ReadonlySet<string>,
  filterBounds?: AgendaItemFilterBounds,
): TrayAgendaItem | null {
  if (event.status === "cancelled" || event.isDeclinedAll || event.isMutedOnly) {
    return null;
  }
  let startMs: number;
  let endMs: number;
  if (event.isAllDay) {
    const startKey = extractDateKey(event.startIso);
    const endKey = extractDateKey(event.endIso);
    startMs = Date.parse(`${startKey}T00:00:00`);
    endMs = Date.parse(`${endKey}T00:00:00`);
  } else {
    startMs = Date.parse(event.startIso);
    endMs = Date.parse(event.endIso);
  }
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return null;
  }
  if (filterBounds) {
    if (event.isAllDay) {
      if (
        startMs >= filterBounds.allDayStartBeforeMs ||
        endMs <= filterBounds.allDayEndAfterMs
      ) {
        return null;
      }
    } else if (endMs <= filterBounds.minTimedEndMs) {
      return null;
    }
  }

  const accountColors = Array.from(
    new Set(
      event.participations
        .filter((p) => !p.isMutedCalendar && p.selfResponseStatus !== "declined")
        .map((p) => p.colorHex),
    ),
  );
  if (accountColors.length === 0) {
    accountColors.push(event.primaryColorHex);
  }

  return {
    occurrenceKey: makeOccurrenceKey(event),
    primaryEventId: event.primaryEventId,
    mergeKey: event.mergeKey,
    title: event.title || "(Untitled)",
    startIso: event.startIso,
    endIso: event.endIso,
    startMs,
    endMs,
    isAllDay: event.isAllDay,
    isActive: startMs <= nowMs && nowMs < endMs,
    timeLabel: formatTimeRangeLabel(startMs, endMs, event.isAllDay, locale, timeZone),
    primaryColorHex: event.primaryColorHex,
    accountColors,
    primaryShortLabel: event.primaryShortLabel,
    conferenceUrl: extractConferenceUrl(event),
    responseRank: resolveOwnEventResponseRank(event, ownEmails),
  };
}

export function isInvitedAppointment(
  event: Pick<MergedCalendarEvent, "attendees"> &
    Partial<Pick<MergedCalendarEvent, "organizerEmail" | "participations" | "isDeclinedAll">>,
  ownEmails: ReadonlySet<string>,
): boolean {
  if (ownEmails.size === 0 || event.isDeclinedAll === true) {
    return false;
  }

  if (Array.isArray(event.attendees) && event.attendees.length > 0) {
    for (const att of event.attendees) {
      const email = typeof att.email === "string" ? att.email.trim().toLowerCase() : "";
      if (!email || !ownEmails.has(email)) continue;
      if (att.responseStatus !== "declined") {
        return true;
      }
    }
    return false;
  }

  // Zero-attendee event: include personal appointments organized by one of the user's own visible accounts
  // on an owned/writable non-muted calendar, while excluding teammate reminders (e.g. a coworker's solo reminder blocks),
  // sports/holiday/community feeds (@import / @group.calendar.google.com), and free/busy mirrors.
  const orgEmail =
    typeof event.organizerEmail === "string" ? event.organizerEmail.trim().toLowerCase() : "";
  if (!orgEmail || !ownEmails.has(orgEmail)) {
    return false;
  }

  if (Array.isArray(event.participations) && event.participations.length > 0) {
    return event.participations.some((p) => {
      if (p.isMutedCalendar || p.selfResponseStatus === "declined") return false;
      if (p.accessRole !== "owner" && p.accessRole !== "writer") return false;
      const partEmail = typeof p.email === "string" ? p.email.trim().toLowerCase() : "";
      return Boolean(partEmail && ownEmails.has(partEmail));
    });
  }

  return true;
}

function collapseDuplicatePersonalAppointments(
  events: readonly MergedCalendarEvent[],
): MergedCalendarEvent[] {
  const result: MergedCalendarEvent[] = [];
  const indexBySlotTitle = new Map<string, number[]>();

  for (const event of events) {
    const normTitle = (event.title || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!normTitle || normTitle === "(no title)" || normTitle === "(untitled)") {
      result.push(event);
      continue;
    }

    const windowKey = event.isAllDay
      ? `allday:${extractDateKey(event.startIso)}:${extractDateKey(event.endIso)}`
      : `timed:${Date.parse(event.startIso)}:${Date.parse(event.endIso)}`;
    const dedupeKey = `${normTitle}::${windowKey}`;
    const candidateIndices = indexBySlotTitle.get(dedupeKey);

    if (!candidateIndices) {
      indexBySlotTitle.set(dedupeKey, [result.length]);
      result.push(event);
      continue;
    }

    let matchedIdx: number | null = null;
    for (const idx of candidateIndices) {
      const existing = result[idx];
      const bothHaveDistinctUrls =
        existing.conferenceUrl !== null &&
        event.conferenceUrl !== null &&
        existing.conferenceUrl !== event.conferenceUrl;
      if (!bothHaveDistinctUrls) {
        matchedIdx = idx;
        break;
      }
    }

    if (matchedIdx === null) {
      candidateIndices.push(result.length);
      result.push(event);
      continue;
    }

    const existing = result[matchedIdx];
    const seenEventIds = new Set(existing.participations.map((p) => p.eventId));
    const mergedParticipations = [...existing.participations];
    for (const p of event.participations) {
      if (!seenEventIds.has(p.eventId)) {
        seenEventIds.add(p.eventId);
        mergedParticipations.push(p);
      }
    }

    const seenAttendees = new Set(existing.attendees.map((a) => a.email.trim().toLowerCase()));
    const mergedAttendees = [...existing.attendees];
    for (const a of event.attendees) {
      const norm = a.email.trim().toLowerCase();
      if (norm && !seenAttendees.has(norm)) {
        seenAttendees.add(norm);
        mergedAttendees.push(a);
      }
    }

    result[matchedIdx] = {
      ...existing,
      conferenceUrl: existing.conferenceUrl ?? event.conferenceUrl,
      location: existing.location ?? event.location,
      description: existing.description ?? event.description,
      htmlLink: existing.htmlLink ?? event.htmlLink,
      attendees: mergedAttendees,
      participations: mergedParticipations,
      updatedAt: existing.updatedAt >= event.updatedAt ? existing.updatedAt : event.updatedAt,
    };
  }

  return result;
}

export function filterInvitedMergedEvents(
  events: readonly MergedCalendarEvent[],
  ownEmails: Iterable<string>,
): MergedCalendarEvent[] {
  const normalized = new Set<string>();
  for (const raw of ownEmails) {
    if (typeof raw === "string") {
      const clean = raw.trim().toLowerCase();
      if (clean) normalized.add(clean);
    }
  }
  if (normalized.size === 0) return [];
  const filtered = events.filter((ev) => isInvitedAppointment(ev, normalized));
  return collapseDuplicatePersonalAppointments(filtered);
}

export function resolveMenuBarSnapshot(
  mergedEvents: readonly MergedCalendarEvent[],
  nowMs: number,
  options: {
    lookaheadMs?: number;
    maxTitleLength?: number;
    locale?: string;
    timeZone?: string;
    ownEmails?: Iterable<string>;
  } = {},
): MenuBarSnapshot {
  const lookaheadMs = options.lookaheadMs ?? DEFAULT_LOOKAHEAD_MS;
  const maxTitleLength = options.maxTitleLength ?? DEFAULT_MAX_TITLE_LENGTH;
  const effectiveTimeZone = options.timeZone ?? resolveCurrentSystemTimeZone();
  const { dayStartMs, dayEndMs } = localDayBounds(nowMs);
  const normalizedOwnEmails = options.ownEmails
    ? new Set(
        Array.from(options.ownEmails)
          .map((e) => (typeof e === "string" ? e.trim().toLowerCase() : ""))
          .filter(Boolean),
      )
    : undefined;

  const filterBounds: AgendaItemFilterBounds = {
    minTimedEndMs: nowMs,
    allDayStartBeforeMs: dayEndMs,
    allDayEndAfterMs: dayStartMs,
  };
  const validItems: TrayAgendaItem[] = [];
  for (const event of mergedEvents) {
    const item = toAgendaItem(
      event,
      nowMs,
      options.locale,
      effectiveTimeZone,
      normalizedOwnEmails,
      filterBounds,
    );
    if (item) validItems.push(item);
  }

  const timedItems = validItems.filter((item) => !item.isAllDay);
  const activeTimed = timedItems
    .filter((item) => item.startMs <= nowMs && nowMs < item.endMs)
    .sort((a, b) => {
      if (a.responseRank !== b.responseRank) return a.responseRank - b.responseRank;
      const aHasUrl = a.conferenceUrl !== null;
      const bHasUrl = b.conferenceUrl !== null;
      if (aHasUrl !== bHasUrl) return aHasUrl ? -1 : 1;
      if (a.startMs !== b.startMs) return b.startMs - a.startMs;
      if (a.endMs !== b.endMs) return a.endMs - b.endMs;
      return compareStringsAsc(a.mergeKey, b.mergeKey);
    });

  const upcomingTimed = timedItems
    .filter((item) => item.startMs > nowMs)
    .sort((a, b) => {
      if (a.startMs !== b.startMs) return a.startMs - b.startMs;
      if (a.responseRank !== b.responseRank) return a.responseRank - b.responseRank;
      const aHasUrl = a.conferenceUrl !== null;
      const bHasUrl = b.conferenceUrl !== null;
      if (aHasUrl !== bHasUrl) return aHasUrl ? -1 : 1;
      if (a.endMs !== b.endMs) return a.endMs - b.endMs;
      return compareStringsAsc(a.mergeKey, b.mergeKey);
    });

  const activeEvent = activeTimed[0] ?? null;
  const nextEvent = upcomingTimed[0] ?? null;

  let conflictingEvents: TrayAgendaItem[] = [];
  let joinTargets: TrayAgendaItem[] = [];

  if (activeEvent) {
    conflictingEvents = activeTimed;
    const activeJoinable = activeTimed.filter((item) => item.conferenceUrl !== null);
    if (activeJoinable.length > 0) {
      joinTargets = activeJoinable;
    } else if (nextEvent) {
      const nextOverlappingJoinable = upcomingTimed.filter(
        (item) =>
          item.startMs < nextEvent.endMs &&
          item.endMs > nextEvent.startMs &&
          item.conferenceUrl !== null,
      );
      joinTargets = nextOverlappingJoinable;
    }
  } else if (nextEvent) {
    conflictingEvents = upcomingTimed.filter(
      (item) => item.startMs < nextEvent.endMs && item.endMs > nextEvent.startMs,
    );
    joinTargets = conflictingEvents.filter((item) => item.conferenceUrl !== null);
    if (joinTargets.length === 0) {
      const laterJoinable = upcomingTimed.find((item) => item.conferenceUrl !== null);
      if (laterJoinable) joinTargets = [laterJoinable];
    }
  }

  const joinTarget = joinTargets[0] ?? null;

  let trayTitle = "";
  let tooltip = "davecal · No upcoming meetings";
  let nextTransitionMs: number | null = null;

  if (activeEvent) {
    const upcomingDuringActive = upcomingTimed.filter(
      (item) => item.startMs < activeEvent.endMs,
    );
    const labelBody = formatTrayConflictLabel(
      activeEvent,
      activeTimed,
      0,
      maxTitleLength,
    );
    const prefix = formatRawCountdownPrefix("active", activeEvent.endMs - nowMs);
    trayTitle = `${prefix} · ${labelBody}`;
    tooltip =
      activeTimed.length > 1
        ? `Now (${activeTimed.length} overlapping): ${activeTimed.map((e) => `${e.title} (${e.timeLabel})`).join(" · ")}`
        : `Now: ${activeEvent.title} (${activeEvent.timeLabel})`;

    let earliestTransition = Math.min(...activeTimed.map((e) => e.endMs));
    if (upcomingDuringActive.length > 0) {
      earliestTransition = Math.min(earliestTransition, upcomingDuringActive[0].startMs);
    }
    nextTransitionMs = earliestTransition;
  } else if (nextEvent && nextEvent.startMs - nowMs <= lookaheadMs) {
    const coStarting = conflictingEvents.filter((item) => item.startMs === nextEvent.startMs);
    const staggeredCount = conflictingEvents.length - coStarting.length;
    const labelBody = formatTrayConflictLabel(
      nextEvent,
      coStarting,
      staggeredCount,
      maxTitleLength,
    );
    const prefix = formatRawCountdownPrefix("upcoming", nextEvent.startMs - nowMs);
    trayTitle = `${prefix} · ${labelBody}`;
    tooltip =
      conflictingEvents.length > 1
        ? `Next (${conflictingEvents.length} overlapping): ${conflictingEvents.map((e) => `${e.title} (${e.timeLabel})`).join(" · ")}`
        : `Next: ${nextEvent.title} (${nextEvent.timeLabel})`;
    nextTransitionMs = nextEvent.startMs;
  } else if (nextEvent) {
    tooltip = `Next: ${nextEvent.title} (${nextEvent.timeLabel})`;
    nextTransitionMs = nextEvent.startMs - lookaheadMs;
  }

  const agendaItems = validItems
    .filter((item) => {
      if (item.isAllDay) {
        return item.startMs < dayEndMs && item.endMs > dayStartMs;
      }
      return item.endMs > nowMs && item.startMs < dayEndMs;
    })
    .sort((a, b) => {
      if (a.isAllDay !== b.isAllDay) return a.isAllDay ? -1 : 1;
      if (a.startMs !== b.startMs) return a.startMs - b.startMs;
      if (a.responseRank !== b.responseRank) return a.responseRank - b.responseRank;
      return compareStringsAsc(a.mergeKey, b.mergeKey);
    });

  return {
    trayTitle,
    tooltip,
    activeEvent,
    nextEvent,
    conflictingEvents,
    joinTarget,
    joinTargets,
    agendaItems,
    nextTransitionMs,
  };
}

export function resolveJoinTarget(
  mergedEvents: readonly MergedCalendarEvent[],
  nowMs: number,
  preferredOccurrenceKey?: string | null,
  options: { locale?: string; timeZone?: string; ownEmails?: Iterable<string> } = {},
): TrayAgendaItem | null {
  const effectiveTimeZone = options.timeZone ?? resolveCurrentSystemTimeZone();
  const normalizedOwn = options.ownEmails
    ? new Set(
        Array.from(options.ownEmails)
          .map((e) => (typeof e === "string" ? e.trim().toLowerCase() : ""))
          .filter(Boolean),
      )
    : undefined;
  if (preferredOccurrenceKey) {
    for (const event of mergedEvents) {
      const item = toAgendaItem(event, nowMs, options.locale, effectiveTimeZone, normalizedOwn);
      if (item && item.occurrenceKey === preferredOccurrenceKey) {
        return item.conferenceUrl ? item : null;
      }
    }
    return null;
  }
  return resolveMenuBarSnapshot(mergedEvents, nowMs, {
    ...options,
    timeZone: effectiveTimeZone,
  }).joinTarget;
}

export function createPreMeetingHudTracker(): PreMeetingHudTracker {
  return {
    dismissedKeys: new Set<string>(),
    joinedKeys: new Set<string>(),
  };
}

/**
 * Builds BrowserWindow options for the pre-meeting toast HUD so clicking Dismiss or Join
 * works on the first click without activating the davecal app or raising the main window.
 */
export function buildPreMeetingHudWindowOptions(input: {
  platform: NodeJS.Platform;
  preloadPath: string;
  backgroundColor?: string;
}): PreMeetingHudWindowOptions {
  const isMac = input.platform === "darwin";
  const bg =
    typeof input.backgroundColor === "string" && /^#[0-9A-Fa-f]{6}$/.test(input.backgroundColor)
      ? input.backgroundColor
      : "#111520";
  return {
    width: 360,
    height: 122,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    acceptFirstMouse: true,
    ...(isMac ? { type: "panel" as const, hiddenInMissionControl: true as const } : {}),
    backgroundColor: bg,
    show: false,
    webPreferences: {
      preload: input.preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
}

export function dismissHudOccurrence(
  tracker: PreMeetingHudTracker,
  occurrenceKey: string,
): void {
  tracker.dismissedKeys.add(occurrenceKey);
}

export function markHudOccurrenceJoined(
  tracker: PreMeetingHudTracker,
  occurrenceKey: string,
): void {
  tracker.joinedKeys.add(occurrenceKey);
}

export function evaluatePreMeetingHud(
  mergedEvents: readonly MergedCalendarEvent[],
  tracker: PreMeetingHudTracker,
  nowMs: number,
  options: {
    leadMs?: number;
    locale?: string;
    timeZone?: string;
    ownEmails?: Iterable<string>;
  } = {},
): PreMeetingHudCandidate | null {
  const leadMs = options.leadMs ?? DEFAULT_PRE_MEETING_LEAD_MS;
  const effectiveTimeZone = options.timeZone ?? resolveCurrentSystemTimeZone();
  const normalizedOwn = options.ownEmails
    ? new Set(
        Array.from(options.ownEmails)
          .map((e) => (typeof e === "string" ? e.trim().toLowerCase() : ""))
          .filter(Boolean),
      )
    : undefined;
  const candidates: TrayAgendaItem[] = [];
  for (const event of mergedEvents) {
    if (
      event.isAllDay ||
      event.status === "cancelled" ||
      event.isDeclinedAll ||
      event.isMutedOnly
    ) {
      continue;
    }
    const startMs = Date.parse(event.startIso);
    if (!Number.isFinite(startMs)) continue;
    const untilMs = startMs - nowMs;
    if (untilMs <= 0 || untilMs > leadMs) continue;

    const item = toAgendaItem(event, nowMs, options.locale, effectiveTimeZone, normalizedOwn);
    if (!item || item.isAllDay) continue;
    if (tracker.dismissedKeys.has(item.occurrenceKey)) continue;
    if (tracker.joinedKeys.has(item.occurrenceKey)) continue;
    candidates.push(item);
  }

  candidates.sort((a, b) => {
    if (a.responseRank !== b.responseRank) return a.responseRank - b.responseRank;
    const aHasUrl = a.conferenceUrl !== null;
    const bHasUrl = b.conferenceUrl !== null;
    if (aHasUrl !== bHasUrl) return aHasUrl ? -1 : 1;
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    return compareStringsAsc(a.mergeKey, b.mergeKey);
  });

  const target = candidates[0];
  if (!target) return null;

  const untilMs = Math.max(1, target.startMs - nowMs);
  return {
    occurrenceKey: target.occurrenceKey,
    primaryEventId: target.primaryEventId,
    title: target.title,
    startIso: target.startIso,
    endIso: target.endIso,
    startMs: target.startMs,
    secondsUntilStart: Math.max(1, Math.ceil(untilMs / 1000)),
    minutesUntilStart: Math.max(1, Math.ceil(untilMs / 60_000)),
    timeLabel: target.timeLabel,
    primaryColorHex: target.primaryColorHex,
    primaryShortLabel: target.primaryShortLabel,
    conferenceUrl: target.conferenceUrl,
  };
}

export function getOriginCacheFilename(origin: string): string {
  const digest = createHash("sha256").update(origin).digest("hex").slice(0, 16);
  return `calendar-cache-${digest}.json`;
}

export interface OriginThemePreferenceRecord {
  version: 1;
  origin: string;
  themeId: string;
  savedAt: string;
}

export function getOriginThemeFilename(origin: string): string {
  const digest = createHash("sha256").update(origin).digest("hex").slice(0, 16);
  return `theme-pref-${digest}.json`;
}

export function serializeOriginThemePreference(
  origin: string,
  themeId: string,
  nowIso: string = new Date().toISOString(),
): OriginThemePreferenceRecord {
  return {
    version: 1,
    origin,
    themeId,
    savedAt: nowIso,
  };
}

export function parseOriginThemePreference<T extends string>(
  raw: unknown,
  expectedOrigin: string,
  isValidThemeId: (value: unknown) => value is T,
): T | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Partial<OriginThemePreferenceRecord>;
  if (record.version !== 1 || record.origin !== expectedOrigin) {
    return null;
  }
  return isValidThemeId(record.themeId) ? record.themeId : null;
}

/**
 * Pure IPC validation gate for `davecal:set-theme`.
 * Deliberately decoupled from `DesktopCalendarStore.isAuthLocked()` and `originGeneration`
 * so theme changes can never clear auth locks and auth locks never drop user theme preferences.
 */
export function evaluateDesktopSetThemeRequest<T extends string>(input: {
  isAuthorizedSender: boolean;
  rawThemeId: unknown;
  isValidThemeId: (value: unknown) => value is T;
}): { accepted: boolean; themeId: T | null } {
  if (!input.isAuthorizedSender) {
    return { accepted: false, themeId: null };
  }
  if (!input.isValidThemeId(input.rawThemeId)) {
    return { accepted: false, themeId: null };
  }
  return { accepted: true, themeId: input.rawThemeId };
}

function parseNumericCursor(cursor: string | null | undefined): bigint | null {
  if (typeof cursor !== "string") return null;
  const trimmed = cursor.trim();
  return /^\d+$/.test(trimmed) ? BigInt(trimmed) : null;
}

export class DesktopCalendarStore {
  private origin: string;
  private originGeneration = 0;
  private authLocked = false;
  private resetBootstrapPending = false;
  private preResetCursorBig: bigint | null = null;
  private backwardResetCapBig: bigint | null = null;
  private stateVersion = 0;
  private cursor: string | null = null;
  private accounts = new Map<string, AccountRecord>();
  private calendars = new Map<string, SubCalendarRecord>();
  private events = new Map<string, CalendarEventRecord>();
  private soloAccountId: string | null = null;
  private localAccountEnabledOverrides = new Map<string, boolean>();

  private rendererDocumentId: string | null = null;
  private rendererRevision = -1;
  private rendererHydrated = false;
  private rendererServerCursor: string | null = null;
  private rendererMergedEvents: MergedCalendarEvent[] | null = null;
  private rendererMergedSoloAccountId: string | null = null;
  private rendererAccounts: AccountRecord[] | null = null;
  private rendererCalendars: SubCalendarRecord[] | null = null;
  private rendererEvents: CalendarEventRecord[] | null = null;

  private cachedEffectiveMergedVersion = -1;
  private cachedEffectiveMerged: MergedCalendarEvent[] = [];
  private cachedVisibleAccountsVersion = -1;
  private cachedVisibleAccounts: AccountRecord[] = [];
  private cachedInvitedMergedVersion = -1;
  private cachedInvitedMerged: MergedCalendarEvent[] = [];

  constructor(origin: string) {
    this.origin = origin;
  }

  private invalidateDerivedCache(): void {
    this.stateVersion += 1;
  }

  getOrigin(): string {
    return this.origin;
  }

  getOriginGeneration(): number {
    return this.originGeneration;
  }

  isAuthLocked(): boolean {
    return this.authLocked;
  }

  unlockAuth(): void {
    this.authLocked = false;
  }

  recordLockedRendererRevision(documentId: string, revision: number): void {
    this.rendererDocumentId = documentId;
    this.rendererRevision = revision;
  }

  getCursor(): string | null {
    return this.cursor;
  }

  getSoloAccountId(): string | null {
    return this.soloAccountId;
  }

  getAccounts(): AccountRecord[] {
    return Array.from(this.accounts.values());
  }

  setOrigin(nextOrigin: string): void {
    if (this.origin === nextOrigin) return;
    this.origin = nextOrigin;
    this.authLocked = false;
    this.clearAll();
  }

  clearAll(): void {
    this.originGeneration += 1;
    this.resetBootstrapPending = false;
    this.preResetCursorBig = null;
    this.backwardResetCapBig = null;
    this.cursor = null;
    this.accounts.clear();
    this.calendars.clear();
    this.events.clear();
    this.soloAccountId = null;
    this.localAccountEnabledOverrides.clear();
    this.clearRendererProjection();
    this.invalidateDerivedCache();
  }

  private enterResetPendingState(previousCursorBig: bigint | null): void {
    this.originGeneration += 1;
    this.resetBootstrapPending = true;
    if (previousCursorBig !== null) {
      this.preResetCursorBig =
        this.preResetCursorBig === null || previousCursorBig > this.preResetCursorBig
          ? previousCursorBig
          : this.preResetCursorBig;
    }
    this.backwardResetCapBig = null;
    this.cursor = null;
    this.accounts.clear();
    this.calendars.clear();
    this.events.clear();
    this.localAccountEnabledOverrides.clear();
    this.invalidateStaleRendererState();
  }

  clearForAuthLock(): void {
    const shouldBumpGeneration =
      !this.authLocked ||
      this.resetBootstrapPending ||
      this.cursor !== null ||
      this.accounts.size > 0 ||
      this.calendars.size > 0 ||
      this.events.size > 0 ||
      this.rendererMergedEvents !== null ||
      this.rendererAccounts !== null ||
      this.rendererCalendars !== null ||
      this.rendererEvents !== null;
    this.authLocked = true;
    this.resetBootstrapPending = false;
    this.preResetCursorBig = null;
    this.backwardResetCapBig = null;
    if (shouldBumpGeneration) {
      this.originGeneration += 1;
    }
    this.accounts.clear();
    this.calendars.clear();
    this.events.clear();
    this.cursor = null;
    this.soloAccountId = null;
    this.localAccountEnabledOverrides.clear();
    this.clearRendererProjection();
    this.invalidateDerivedCache();
  }

  private clearRendererProjection(): void {
    this.rendererDocumentId = null;
    this.rendererRevision = -1;
    this.rendererHydrated = false;
    this.rendererServerCursor = null;
    this.rendererMergedEvents = null;
    this.rendererMergedSoloAccountId = null;
    this.rendererAccounts = null;
    this.rendererCalendars = null;
    this.rendererEvents = null;
  }

  private invalidateStaleRendererState(): void {
    this.rendererMergedEvents = null;
    this.rendererMergedSoloAccountId = null;
    this.rendererAccounts = null;
    this.rendererCalendars = null;
    this.rendererEvents = null;
    this.invalidateDerivedCache();
  }

  applyPollBootstrap(
    bootstrap: BootstrapResponse,
    options: { expectedGeneration?: number; forceReset?: boolean } = {},
  ): { applied: boolean } {
    if (
      options.expectedGeneration !== undefined &&
      options.expectedGeneration !== this.originGeneration
    ) {
      return { applied: false };
    }

    const currentBig = parseNumericCursor(this.cursor);
    const incomingBig = parseNumericCursor(bootstrap.cursor);
    if (
      !options.forceReset &&
      currentBig !== null &&
      incomingBig !== null &&
      incomingBig < currentBig
    ) {
      return { applied: false };
    }

    this.authLocked = false;
    const wasResetPending = this.resetBootstrapPending;
    this.resetBootstrapPending = false;
    if (
      wasResetPending &&
      this.preResetCursorBig !== null &&
      incomingBig !== null &&
      incomingBig < this.preResetCursorBig
    ) {
      this.backwardResetCapBig = incomingBig;
    } else {
      this.backwardResetCapBig = null;
    }
    this.preResetCursorBig = null;

    this.accounts.clear();
    for (const acc of bootstrap.accounts) {
      this.accounts.set(acc.id, acc);
    }
    this.calendars.clear();
    for (const cal of bootstrap.calendars) {
      this.calendars.set(cal.id, cal);
    }
    this.events.clear();
    for (const ev of bootstrap.events) {
      if (ev.deletedAt === null && ev.status !== "cancelled") {
        this.events.set(ev.id, ev);
      }
    }
    this.cursor = bootstrap.cursor;
    this.localAccountEnabledOverrides.clear();

    // Preserve local soloAccountId across polls unless that account no longer exists.
    this.soloAccountId = resolveEffectiveSoloAccountId(
      Array.from(this.accounts.values()),
      this.soloAccountId,
    );

    if (this.rendererServerCursor !== bootstrap.cursor) {
      this.invalidateStaleRendererState();
    } else {
      this.invalidateDerivedCache();
    }
    return { applied: true };
  }

  applyPollDeltas(
    deltas: DeltasResponse,
    options: { expectedGeneration?: number; expectedSinceCursor?: string | null } = {},
  ): { applied: boolean; resetRequired: boolean; changed: boolean } {
    if (
      options.expectedGeneration !== undefined &&
      options.expectedGeneration !== this.originGeneration
    ) {
      return { applied: false, resetRequired: false, changed: false };
    }
    if (
      options.expectedSinceCursor !== undefined &&
      options.expectedSinceCursor !== this.cursor
    ) {
      return { applied: false, resetRequired: false, changed: false };
    }

    this.authLocked = false;

    if (deltas.resetRequired) {
      const priorBig =
        parseNumericCursor(this.cursor) ?? parseNumericCursor(this.rendererServerCursor);
      this.enterResetPendingState(priorBig);
      return { applied: true, resetRequired: true, changed: true };
    }

    const currentBig = parseNumericCursor(this.cursor);
    const incomingBig = parseNumericCursor(deltas.cursor);
    if (currentBig !== null && incomingBig !== null && incomingBig < currentBig) {
      return { applied: false, resetRequired: false, changed: false };
    }

    const prevCursor = this.cursor;
    const hasEventChanges =
      deltas.events.length > 0 ||
      deltas.deletedEventIds.length > 0 ||
      deltas.accounts.length > 0 ||
      deltas.calendars.length > 0;

    if (!hasEventChanges && deltas.cursor === prevCursor) {
      return { applied: true, resetRequired: false, changed: false };
    }

    for (const acc of deltas.accounts) {
      const existing = this.accounts.get(acc.id);
      const exSeq = parseNumericCursor(existing?.changeSeq);
      const inSeq = parseNumericCursor(acc.changeSeq);
      if (!existing || exSeq === null || inSeq === null || inSeq >= exSeq) {
        this.accounts.set(acc.id, acc);
        this.localAccountEnabledOverrides.delete(acc.id);
      }
    }
    for (const cal of deltas.calendars) {
      const existing = this.calendars.get(cal.id);
      const exSeq = parseNumericCursor(existing?.changeSeq);
      const inSeq = parseNumericCursor(cal.changeSeq);
      if (!existing || exSeq === null || inSeq === null || inSeq >= exSeq) {
        this.calendars.set(cal.id, cal);
      }
    }
    for (const ev of deltas.events) {
      if (ev.deletedAt !== null || ev.status === "cancelled") {
        this.events.delete(ev.id);
      } else {
        this.events.set(ev.id, ev);
      }
    }
    for (const deletedId of deltas.deletedEventIds) {
      this.events.delete(deletedId);
    }
    this.cursor = deltas.cursor;

    // Preserve local soloAccountId across polls unless deleted.
    this.soloAccountId = resolveEffectiveSoloAccountId(
      Array.from(this.accounts.values()),
      this.soloAccountId,
    );

    if (
      hasEventChanges ||
      (this.rendererServerCursor !== null && this.rendererServerCursor !== deltas.cursor)
    ) {
      this.invalidateStaleRendererState();
    } else {
      this.invalidateDerivedCache();
    }

    return {
      applied: true,
      resetRequired: false,
      changed: hasEventChanges || deltas.cursor !== prevCursor,
    };
  }

  applyRendererSync(payload: RendererSyncPayload): { accepted: boolean } {
    if (payload.origin && payload.origin !== this.origin) {
      return { accepted: false };
    }
    if (payload.documentId !== this.rendererDocumentId) {
      this.rendererDocumentId = payload.documentId;
      this.rendererRevision = -1;
      this.rendererHydrated = false;
    }
    if (payload.revision < this.rendererRevision) {
      return { accepted: false };
    }
    this.rendererRevision = payload.revision;

    if (payload.authRequired) {
      const docId = payload.documentId;
      const rev = payload.revision;
      this.clearForAuthLock();
      this.rendererDocumentId = docId;
      this.rendererRevision = rev;
      return { accepted: true };
    }

    if (this.authLocked) {
      return { accepted: false };
    }

    if (payload.resetPending) {
      const docId = payload.documentId;
      const rev = payload.revision;
      const priorBig =
        parseNumericCursor(this.cursor) ?? parseNumericCursor(this.rendererServerCursor);
      this.enterResetPendingState(priorBig);
      this.rendererDocumentId = docId;
      this.rendererRevision = rev;
      this.rendererHydrated = false;
      this.rendererServerCursor = null;
      this.soloAccountId = payload.soloAccountId ?? this.soloAccountId;
      return { accepted: true };
    }

    const knownAccounts = payload.accounts ?? Array.from(this.accounts.values());
    if (knownAccounts.length > 0 || payload.accounts !== undefined) {
      this.soloAccountId = resolveEffectiveSoloAccountId(knownAccounts, payload.soloAccountId);
    } else {
      this.soloAccountId = payload.soloAccountId ?? null;
    }

    if (this.resetBootstrapPending) {
      this.invalidateStaleRendererState();
      return { accepted: false };
    }

    if (payload.accounts) {
      this.localAccountEnabledOverrides.clear();
      for (const acc of payload.accounts) {
        this.localAccountEnabledOverrides.set(acc.id, acc.enabled);
      }
    }

    // Do not wipe disk-cached/polled events with empty pre-hydration arrays before IDB/bootstrap settles.
    if (!payload.isHydrated) {
      this.invalidateDerivedCache();
      return { accepted: true };
    }

    const storeBig = parseNumericCursor(this.cursor);
    const payloadBig = parseNumericCursor(payload.serverCursor);
    if (this.backwardResetCapBig !== null) {
      if (payloadBig === null || payloadBig > this.backwardResetCapBig) {
        // Renderer is still holding a pre-wipe higher cursor from before a backward DB reset.
        this.invalidateStaleRendererState();
        return { accepted: false };
      }
      this.backwardResetCapBig = null;
    }
    const isStaleEventSnapshot =
      storeBig !== null && (payloadBig === null || payloadBig < storeBig);

    if (isStaleEventSnapshot) {
      // Keep the newer solo/visibility selections while discarding stale event rows from an older cursor.
      this.invalidateStaleRendererState();
      return { accepted: true };
    }

    this.rendererHydrated = true;
    this.rendererServerCursor = payload.serverCursor;

    if (payload.accounts) {
      this.rendererAccounts = payload.accounts;
    }
    if (payload.calendars) {
      this.rendererCalendars = payload.calendars;
    }
    this.rendererEvents = payload.events ?? null;
    this.rendererMergedEvents = payload.mergedEvents ?? null;
    this.rendererMergedSoloAccountId = payload.mergedEvents ? this.soloAccountId : null;
    this.invalidateDerivedCache();
    return { accepted: true };
  }

  getEffectiveMergedEvents(): MergedCalendarEvent[] {
    if (this.cachedEffectiveMergedVersion === this.stateVersion) {
      return this.cachedEffectiveMerged;
    }

    let computed: MergedCalendarEvent[];
    if (
      this.rendererHydrated &&
      this.rendererMergedEvents !== null &&
      this.rendererMergedSoloAccountId === this.soloAccountId
    ) {
      computed = this.rendererMergedEvents;
    } else {
      const baseAccounts = this.rendererAccounts ?? Array.from(this.accounts.values());
      const accounts =
        this.localAccountEnabledOverrides.size > 0
          ? baseAccounts.map((acc) => {
              const override = this.localAccountEnabledOverrides.get(acc.id);
              return override === undefined ? acc : { ...acc, enabled: override };
            })
          : baseAccounts;
      const calendars = this.rendererCalendars ?? Array.from(this.calendars.values());
      const events = this.rendererEvents ?? Array.from(this.events.values());

      computed = mergeRawEventsForDesktop({
        accounts,
        calendars,
        events,
        soloAccountId: this.soloAccountId,
      });
    }

    this.cachedEffectiveMerged = computed;
    this.cachedEffectiveMergedVersion = this.stateVersion;
    return computed;
  }

  getEffectiveVisibleAccounts(): AccountRecord[] {
    if (this.cachedVisibleAccountsVersion === this.stateVersion) {
      return this.cachedVisibleAccounts;
    }
    const baseAccounts = this.rendererAccounts ?? Array.from(this.accounts.values());
    const withOverrides =
      this.localAccountEnabledOverrides.size > 0
        ? baseAccounts.map((acc) => {
            const override = this.localAccountEnabledOverrides.get(acc.id);
            return override === undefined ? acc : { ...acc, enabled: override };
          })
        : baseAccounts;
    const effectiveSolo = resolveEffectiveSoloAccountId(withOverrides, this.soloAccountId);
    const visible = withOverrides.filter((acc) => isAccountVisible(acc, effectiveSolo));
    this.cachedVisibleAccounts = visible;
    this.cachedVisibleAccountsVersion = this.stateVersion;
    return visible;
  }

  getInvitedMergedEvents(): MergedCalendarEvent[] {
    if (this.cachedInvitedMergedVersion === this.stateVersion) {
      return this.cachedInvitedMerged;
    }
    const merged = this.getEffectiveMergedEvents();
    const visibleEmails = this.getEffectiveVisibleAccounts().map((acc) => acc.email);
    const invited = filterInvitedMergedEvents(merged, visibleEmails);
    this.cachedInvitedMerged = invited;
    this.cachedInvitedMergedVersion = this.stateVersion;
    return invited;
  }

  exportDiskSnapshot(nowIso: string = new Date().toISOString()): DiskCacheSnapshot {
    return {
      version: 1,
      origin: this.origin,
      savedAt: nowIso,
      cursor: this.cursor,
      accounts: Array.from(this.accounts.values()),
      calendars: Array.from(this.calendars.values()),
      events: Array.from(this.events.values()),
    };
  }

  importDiskSnapshot(snapshot: unknown): boolean {
    if (this.authLocked) {
      return false;
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      return false;
    }
    const snap = snapshot as Partial<DiskCacheSnapshot>;
    if (snap.version !== 1 || snap.origin !== this.origin) {
      return false;
    }
    if (!Array.isArray(snap.accounts) || !Array.isArray(snap.calendars) || !Array.isArray(snap.events)) {
      return false;
    }
    this.accounts.clear();
    for (const acc of snap.accounts) {
      this.accounts.set(acc.id, acc);
    }
    this.calendars.clear();
    for (const cal of snap.calendars) {
      this.calendars.set(cal.id, cal);
    }
    this.events.clear();
    for (const ev of snap.events) {
      if (ev.deletedAt === null && ev.status !== "cancelled") {
        this.events.set(ev.id, ev);
      }
    }
    this.cursor = typeof snap.cursor === "string" ? snap.cursor : null;
    this.soloAccountId = resolveEffectiveSoloAccountId(
      Array.from(this.accounts.values()),
      this.soloAccountId,
    );
    this.invalidateDerivedCache();
    return true;
  }
}
