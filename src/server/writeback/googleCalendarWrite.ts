import type { DbClient } from "../db/client";
import {
  getGoogleEvent,
  GoogleApiError,
  type GoogleEventAttendee,
  type GoogleEventItem,
} from "../google/calendar-api";
import {
  clearCachedGoogleAccessToken,
  getValidGoogleAccessToken,
} from "../google/oauth";

export interface GoogleConferencePayload {
  createRequest?: {
    requestId: string;
    conferenceSolutionKey: { type: "hangoutsMeet" };
  };
  conferenceId?: string;
  conferenceSolution?: {
    key?: { type?: string };
    name?: string;
    iconUri?: string;
  };
  entryPoints?: Array<{
    entryPointType?: string;
    uri?: string;
    label?: string;
  }>;
}

export interface GoogleEventWritePayload {
  id?: string;
  summary?: string;
  description?: string | null;
  location?: string | null;
  visibility?: "default" | "public" | "private" | "confidential" | string;
  transparency?: "opaque" | "transparent" | string;
  guestsCanInviteOthers?: boolean;
  guestsCanModify?: boolean;
  guestsCanSeeOtherGuests?: boolean;
  reminders?: { useDefault?: boolean; overrides?: Array<{ method: string; minutes: number }> };
  extendedProperties?: {
    private?: Record<string, string>;
    shared?: Record<string, string>;
  };
  start?: { date?: string | null; dateTime?: string | null; timeZone?: string | null };
  end?: { date?: string | null; dateTime?: string | null; timeZone?: string | null };
  attendees?: GoogleEventAttendee[];
  recurrence?: string[];
  conferenceData?: GoogleConferencePayload | null;
}

export interface GoogleWriteContext {
  db: DbClient;
  accountId: string;
  fetchFn?: typeof fetch;
  envelopeKey?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface GoogleEventWithRecurrence extends GoogleEventItem {
  originalStartTime?: { date?: string; dateTime?: string; timeZone?: string };
  recurrence?: string[];
  visibility?: string;
  transparency?: string;
  guestsCanInviteOthers?: boolean;
  guestsCanModify?: boolean;
  guestsCanSeeOtherGuests?: boolean;
  reminders?: { useDefault?: boolean; overrides?: Array<{ method: string; minutes: number }> };
  extendedProperties?: {
    private?: Record<string, string>;
    shared?: Record<string, string>;
  };
  conferenceData?: GoogleConferencePayload | null;
}

export interface GoogleEventsListResult {
  items: GoogleEventWithRecurrence[];
  nextPageToken?: string;
}

async function parseGoogleError(res: Response): Promise<GoogleApiError> {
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
  return new GoogleApiError(res.status, msg, reasons);
}

async function googleRequestJson<T>(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch,
): Promise<T> {
  const res = await fetchFn(url, init);
  if (!res.ok) {
    throw await parseGoogleError(res);
  }
  const payload = (await res.json()) as T;
  if (!payload || typeof payload !== "object") {
    throw new Error("Malformed JSON payload from Google Calendar API");
  }
  return payload;
}

declare global {
  var __davecalWritebackFetch: typeof fetch | undefined;
}

export function resolveWritebackFetch(override?: typeof fetch): typeof fetch {
  return override ?? globalThis.__davecalWritebackFetch ?? fetch;
}

export async function withAccountGoogleToken<T>(
  ctx: GoogleWriteContext,
  operation: (accessToken: string, fetchFn: typeof fetch) => Promise<T>,
): Promise<T> {
  const fetchFn = resolveWritebackFetch(ctx.fetchFn);
  let accessToken = await getValidGoogleAccessToken(ctx.db, ctx.accountId, {
    fetchFn,
    envelopeKey: ctx.envelopeKey,
    clientId: ctx.clientId,
    clientSecret: ctx.clientSecret,
  });

  try {
    return await operation(accessToken, fetchFn);
  } catch (err) {
    if (err instanceof GoogleApiError && err.status === 401) {
      clearCachedGoogleAccessToken(ctx.accountId);
      accessToken = await getValidGoogleAccessToken(ctx.db, ctx.accountId, {
        forceRefresh: true,
        fetchFn,
        envelopeKey: ctx.envelopeKey,
        clientId: ctx.clientId,
        clientSecret: ctx.clientSecret,
      });
      return operation(accessToken, fetchFn);
    }
    throw err;
  }
}

export async function fetchGoogleEventById(
  accessToken: string,
  calendarId: string,
  eventId: string,
  fetchFn: typeof fetch = fetch,
): Promise<GoogleEventWithRecurrence> {
  return getGoogleEvent(
    accessToken,
    calendarId,
    eventId,
    fetchFn,
  ) as Promise<GoogleEventWithRecurrence>;
}

export async function insertGoogleEvent(
  accessToken: string,
  calendarId: string,
  payload: GoogleEventWritePayload,
  options: { conferenceDataVersion?: 0 | 1; fetchFn?: typeof fetch } = {},
): Promise<GoogleEventWithRecurrence> {
  const fetchFn = options.fetchFn ?? fetch;
  const url = new URL(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
  );
  if (options.conferenceDataVersion === 1) {
    url.searchParams.set("conferenceDataVersion", "1");
  }
  return googleRequestJson<GoogleEventWithRecurrence>(
    url.toString(),
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    },
    fetchFn,
  );
}

export async function patchGoogleEvent(
  accessToken: string,
  calendarId: string,
  eventId: string,
  payload: GoogleEventWritePayload,
  options: { ifMatch?: string; conferenceDataVersion?: 0 | 1; fetchFn?: typeof fetch } = {},
): Promise<GoogleEventWithRecurrence> {
  const fetchFn = options.fetchFn ?? fetch;
  const url = new URL(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
  );
  if (options.conferenceDataVersion === 1) {
    url.searchParams.set("conferenceDataVersion", "1");
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
  };
  if (options.ifMatch) {
    headers["If-Match"] = options.ifMatch;
  }
  return googleRequestJson<GoogleEventItem>(
    url.toString(),
    {
      method: "PATCH",
      headers,
      body: JSON.stringify(payload),
    },
    fetchFn,
  );
}

export async function deleteGoogleEvent(
  accessToken: string,
  calendarId: string,
  eventId: string,
  options: { ifMatch?: string; fetchFn?: typeof fetch } = {},
): Promise<"deleted" | "already_deleted"> {
  const fetchFn = options.fetchFn ?? fetch;
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    calendarId,
  )}/events/${encodeURIComponent(eventId)}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${accessToken}`,
  };
  if (options.ifMatch) {
    headers["If-Match"] = options.ifMatch;
  }
  const res = await fetchFn(url, {
    method: "DELETE",
    headers,
  });
  if (res.status === 404 || res.status === 410) {
    return "already_deleted";
  }
  if (!res.ok) {
    throw await parseGoogleError(res);
  }
  return "deleted";
}

export async function listGoogleEventInstances(
  accessToken: string,
  calendarId: string,
  recurringEventId: string,
  params: {
    timeMin?: string;
    timeMax?: string;
    showDeleted?: boolean;
    maxResults?: number;
  } = {},
  fetchFn: typeof fetch = fetch,
): Promise<GoogleEventWithRecurrence[]> {
  const items: GoogleEventWithRecurrence[] = [];
  let pageToken: string | undefined;

  do {
    const url = new URL(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
        calendarId,
      )}/events/${encodeURIComponent(recurringEventId)}/instances`,
    );
    url.searchParams.set("maxResults", String(params.maxResults ?? 250));
    if (params.timeMin) {
      url.searchParams.set("timeMin", params.timeMin);
    }
    if (params.timeMax) {
      url.searchParams.set("timeMax", params.timeMax);
    }
    if (params.showDeleted !== undefined) {
      url.searchParams.set("showDeleted", params.showDeleted ? "true" : "false");
    }
    if (pageToken) {
      url.searchParams.set("pageToken", pageToken);
    }

    const page = await googleRequestJson<GoogleEventsListResult>(
      url.toString(),
      { headers: { authorization: `Bearer ${accessToken}` } },
      fetchFn,
    );
    items.push(...(page.items ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);

  return items;
}
