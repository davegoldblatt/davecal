export const ACCOUNT_COLOR_PALETTE = [
  "#2563EB", // Bold Blue
  "#059669", // Emerald
  "#D97706", // Amber
  "#7C3AED", // Violet
  "#E11D48", // Rose
  "#0891B2", // Cyan
  "#EA580C", // Deep Orange
  "#4F46E5", // Indigo
] as const;

export type CalendarViewMode = "day" | "nday" | "week" | "month";

export type ResponseStatus = "accepted" | "declined" | "tentative" | "needsAction";

export type EventStatus = "confirmed" | "tentative" | "cancelled";

export type VideoCallMode = "none" | "google_meet" | "custom_url";

export type CalendarProvider = "google" | "microsoft";

export interface AccountRecord {
  id: string;
  provider?: CalendarProvider;
  email: string;
  displayName: string;
  shortLabel: string;
  colorHex: string;
  enabled: boolean;
  lastSyncedAt: string | null;
  syncError: string | null;
  changeSeq: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubCalendarRecord {
  id: string;
  accountId: string;
  googleCalendarId: string;
  summary: string;
  primary: boolean;
  accessRole: string;
  visible: boolean;
  muted: boolean;
  timeZone: string;
  changeSeq: string;
  updatedAt: string;
}

export interface AttendeeRecord {
  email: string;
  displayName?: string | null;
  self?: boolean;
  organizer?: boolean;
  responseStatus: ResponseStatus;
}

export interface CalendarEventRecord {
  id: string;
  accountId: string;
  subCalendarId: string;
  googleEventId: string;
  iCalUid: string | null;
  status: EventStatus;
  title: string;
  description: string | null;
  location: string | null;
  htmlLink: string | null;
  conferenceUrl: string | null;
  startIso: string;
  endIso: string;
  isAllDay: boolean;
  timeZone: string | null;
  organizerEmail: string | null;
  selfResponseStatus: ResponseStatus | null;
  attendees: AttendeeRecord[];
  recurringEventId: string | null;
  etag: string | null;
  deletedAt: string | null;
  changeSeq: string;
  updatedAt: string;
}

export interface MergedAccountParticipation {
  accountId: string;
  subCalendarId: string;
  eventId: string;
  googleEventId: string;
  email: string;
  shortLabel: string;
  colorHex: string;
  selfResponseStatus: ResponseStatus | null;
  isMutedCalendar: boolean;
  accessRole: string;
}

export interface MergedCalendarEvent {
  mergeKey: string;
  iCalUid: string | null;
  primaryEventId: string;
  primaryAccountId: string;
  primaryColorHex: string;
  primaryShortLabel: string;
  title: string;
  description: string | null;
  location: string | null;
  htmlLink: string | null;
  conferenceUrl: string | null;
  startIso: string;
  endIso: string;
  isAllDay: boolean;
  timeZone: string | null;
  status: EventStatus;
  organizerEmail: string | null;
  attendees: AttendeeRecord[];
  recurringEventId: string | null;
  isDeclinedAll: boolean;
  isTentativeOnly: boolean;
  isMutedOnly: boolean;
  participations: MergedAccountParticipation[];
  updatedAt: string;
}

export interface BootstrapResponse {
  accounts: AccountRecord[];
  calendars: SubCalendarRecord[];
  events: CalendarEventRecord[];
  cursor: string;
  serverTimeIso: string;
}

export interface DeltasResponse {
  accounts: AccountRecord[];
  calendars: SubCalendarRecord[];
  events: CalendarEventRecord[];
  deletedEventIds: string[];
  cursor: string;
  resetRequired: boolean;
  serverTimeIso: string;
}

export interface PatchAccountRequest {
  shortLabel?: string;
  colorHex?: string;
  enabled?: boolean;
  calendars?: Array<{
    id: string;
    visible?: boolean;
    muted?: boolean;
  }>;
}

export interface CreateEventRequest {
  accountId: string;
  subCalendarId?: string;
  title: string;
  startIso: string;
  endIso: string;
  isAllDay?: boolean;
  timeZone?: string;
  location?: string;
  description?: string;
  attendeeEmails?: string[];
  createMeetLink?: boolean;
  videoCallMode?: VideoCallMode;
  customConferenceUrl?: string;
}

export interface UpdateEventRequest {
  title?: string;
  startIso?: string;
  endIso?: string;
  isAllDay?: boolean;
  location?: string;
  description?: string;
  attendeeEmails?: string[];
  videoCallMode?: VideoCallMode;
  customConferenceUrl?: string;
  scope?: "single" | "following";
}

export interface RsvpEventRequest {
  accountId: string;
  responseStatus: "accepted" | "declined" | "tentative";
}

export interface TimeSlotRange {
  startIso: string;
  endIso: string;
}
