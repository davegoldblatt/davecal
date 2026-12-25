import type {
  AccountRecord,
  AttendeeRecord,
  ResponseStatus,
  SubCalendarRecord,
  VideoCallMode,
} from "@/types/calendar";
import { getCalendarAccessCapabilities } from "../engine/permissions";

export interface MobileQuickCreateGhostDraft {
  title: string;
  startIso: string;
  endIso: string;
  isAllDay: boolean;
  timeZone: string;
  accountId: string;
  subCalendarId: string | null;
  colorHex: string;
  shortLabel: string;
  location: string | null;
  attendeeEmails: string[];
  videoCallMode: VideoCallMode;
  conferenceUrl: string | null;
}

export interface MobileWritableTargetOption {
  account: AccountRecord;
  writableCalendars: SubCalendarRecord[];
  defaultCalendar: SubCalendarRecord;
}

export type MobileRsvpChoice = "accepted" | "tentative" | "declined";

export function buildMobileWritableTargetOptions(params: {
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  soloAccountId: string | null;
}): MobileWritableTargetOption[] {
  const { accounts, calendars, soloAccountId } = params;
  return accounts
    .filter((acc) => acc.enabled && (soloAccountId === null || acc.id === soloAccountId))
    .map((account) => {
      const writableCalendars = calendars
        .filter(
          (cal) =>
            cal.accountId === account.id &&
            getCalendarAccessCapabilities(cal.accessRole).canWriteOrdinary,
        )
        .sort((a, b) => {
          if (a.primary !== b.primary) return a.primary ? -1 : 1;
          if (a.visible !== b.visible) return a.visible ? -1 : 1;
          if (a.summary !== b.summary) return a.summary < b.summary ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
      const defaultCalendar =
        writableCalendars.find((c) => c.primary && c.visible) ??
        writableCalendars.find((c) => c.primary) ??
        writableCalendars.find((c) => c.visible) ??
        writableCalendars[0];
      return defaultCalendar
        ? { account, writableCalendars, defaultCalendar }
        : null;
    })
    .filter((item): item is MobileWritableTargetOption => item !== null);
}

export function extractInlineAttendeeToken(text: string): {
  query: string;
  startIdx: number;
  endIdx: number;
} | null {
  const match = /(?:^|\s)(?:with\s+)?([A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]*)?)$/i.exec(
    text,
  );
  if (!match) return null;
  const token = match[1];
  const full = match[0];
  const hasWithPrefix = /\bwith\s+/i.test(full);
  if (!token.includes("@") && !(hasWithPrefix && token.length >= 2)) {
    return null;
  }
  const startIdx = text.length - token.length;
  return { query: token, startIdx, endIdx: text.length };
}

export function formatRsvpStatusLabel(status: ResponseStatus | null): {
  label: string;
  color: string;
} {
  switch (status) {
    case "accepted":
      return { label: "Yes", color: "#34D399" };
    case "tentative":
      return { label: "Maybe", color: "#FBBF24" };
    case "declined":
      return { label: "No", color: "#FB7185" };
    default:
      return { label: "Pending", color: "#94A3B8" };
  }
}

export function getAttendeeGlyph(status: ResponseStatus): {
  symbol: string;
  color: string;
} {
  switch (status) {
    case "accepted":
      return { symbol: "✓", color: "#34D399" };
    case "tentative":
      return { symbol: "?", color: "#FBBF24" };
    case "declined":
      return { symbol: "✗", color: "#FB7185" };
    default:
      return { symbol: "·", color: "#94A3B8" };
  }
}

export function computeAttendeeRsvpBreakdown(
  attendees: readonly AttendeeRecord[],
): {
  accepted: number;
  tentative: number;
  declined: number;
  needsAction: number;
} {
  let accepted = 0;
  let tentative = 0;
  let declined = 0;
  let needsAction = 0;
  for (const att of attendees) {
    switch (att.responseStatus) {
      case "accepted":
        accepted += 1;
        break;
      case "tentative":
        tentative += 1;
        break;
      case "declined":
        declined += 1;
        break;
      default:
        needsAction += 1;
        break;
    }
  }
  return { accepted, tentative, declined, needsAction };
}
