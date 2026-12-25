import type { ConferenceInput } from "./conference";

export interface GoogleCalendarListItem {
  id: string;
  summary?: string;
  summaryOverride?: string;
  primary?: boolean;
  accessRole?: string;
  selected?: boolean;
  hidden?: boolean;
  deleted?: boolean;
  timeZone?: string;
}

export interface GoogleEventAttendee {
  email?: string;
  displayName?: string;
  self?: boolean;
  organizer?: boolean;
  responseStatus?: string;
}

export interface GoogleEventItem extends ConferenceInput {
  id: string;
  iCalUID?: string;
  status?: string;
  summary?: string;
  visibility?: string;
  guestsCanSeeOtherGuests?: boolean;
  htmlLink?: string;
  start?: { date?: string; dateTime?: string; timeZone?: string };
  end?: { date?: string; dateTime?: string; timeZone?: string };
  originalStartTime?: { date?: string; dateTime?: string; timeZone?: string };
  organizer?: { email?: string; displayName?: string; self?: boolean };
  attendees?: GoogleEventAttendee[];
  recurringEventId?: string;
  etag?: string;
  updated?: string;
}

export interface GoogleEventsPage {
  items: GoogleEventItem[];
  accessRole?: string;
  nextPageToken?: string;
  nextSyncToken?: string;
}

const RATE_LIMIT_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
  "backendError",
]);

const ACCESS_REVOKED_REASONS = new Set([
  "forbidden",
  "insufficientPermissions",
  "requiredAccessLevel",
  "notFound",
  "deleted",
]);

export class GoogleApiError extends Error {
  readonly status: number;
  readonly reasons: string[];

  constructor(status: number, message: string, reasons: string[] = []) {
    super(message);
    this.name = "GoogleApiError";
    this.status = status;
    this.reasons = reasons;
  }

  get isSyncTokenExpired(): boolean {
    return this.status === 410;
  }

  get isRateLimit(): boolean {
    if (this.status === 429 || this.status >= 500) {
      return true;
    }
    return (
      this.status === 403 &&
      this.reasons.some((r) => RATE_LIMIT_REASONS.has(r))
    );
  }

  get isAccessRevokedOrNotFound(): boolean {
    if (this.isRateLimit) return false;
    if (this.status === 404) return true;
    if (this.status === 403) {
      return this.reasons.some((r) => ACCESS_REVOKED_REASONS.has(r));
    }
    return false;
  }
}

async function googleGetJson<T>(
  url: string,
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<T> {
  const res = await fetchFn(url, {
    headers: { authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    const errPayload = (await res.json().catch(() => ({}))) as {
      error?: {
        code?: number;
        message?: string;
        errors?: Array<{ reason?: string; message?: string }>;
      };
    };
    const reasons = (errPayload.error?.errors ?? [])
      .map((e) => e.reason)
      .filter((r): r is string => Boolean(r));
    const msg = errPayload.error?.message ?? `Google Calendar API error (${res.status})`;
    throw new GoogleApiError(res.status, msg, reasons);
  }

  // Never swallow body-read or JSON truncation errors on 200 OK responses.
  const payload = (await res.json()) as T;
  if (!payload || typeof payload !== "object") {
    throw new Error("Malformed JSON payload from Google Calendar API");
  }
  return payload;
}

export async function listGoogleCalendars(
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<GoogleCalendarListItem[]> {
  const calendars: GoogleCalendarListItem[] = [];
  let pageToken: string | undefined;

  do {
    const url = new URL("https://www.googleapis.com/calendar/v3/users/me/calendarList");
    url.searchParams.set("showHidden", "true");
    url.searchParams.set("maxResults", "250");
    if (pageToken) {
      url.searchParams.set("pageToken", pageToken);
    }

    const page = await googleGetJson<{
      items?: GoogleCalendarListItem[];
      nextPageToken?: string;
    }>(url.toString(), accessToken, fetchFn);

    if (!Array.isArray(page.items)) {
      throw new Error("Incomplete calendarList response: missing items array");
    }
    calendars.push(...page.items);
    pageToken = page.nextPageToken;
  } while (pageToken);

  return calendars;
}

export async function listGoogleEventsPage(
  accessToken: string,
  calendarId: string,
  params:
    | {
        mode: "incremental";
        syncToken: string;
        pageToken?: string;
      }
    | {
        mode: "window";
        timeMin: string;
        timeMax: string;
        showDeleted: boolean;
        pageToken?: string;
      },
  fetchFn: typeof fetch = fetch,
): Promise<GoogleEventsPage> {
  const url = new URL(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
  );
  url.searchParams.set("singleEvents", "true");
  url.searchParams.set("maxResults", "2500");

  if (params.mode === "incremental") {
    url.searchParams.set("syncToken", params.syncToken);
    url.searchParams.set("showDeleted", "true");
  } else {
    url.searchParams.set("showDeleted", params.showDeleted ? "true" : "false");
    url.searchParams.set("timeMin", params.timeMin);
    url.searchParams.set("timeMax", params.timeMax);
  }

  if (params.pageToken) {
    url.searchParams.set("pageToken", params.pageToken);
  }

  const page = await googleGetJson<{
    items?: GoogleEventItem[];
    accessRole?: string;
    nextPageToken?: string;
    nextSyncToken?: string;
  }>(url.toString(), accessToken, fetchFn);

  return {
    items: page.items ?? [],
    accessRole: page.accessRole,
    nextPageToken: page.nextPageToken,
    nextSyncToken: page.nextSyncToken,
  };
}

export async function getGoogleEvent(
  accessToken: string,
  calendarId: string,
  eventId: string,
  fetchFn: typeof fetch = fetch,
): Promise<GoogleEventItem> {
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    calendarId,
  )}/events/${encodeURIComponent(eventId)}`;
  return googleGetJson<GoogleEventItem>(url, accessToken, fetchFn);
}
