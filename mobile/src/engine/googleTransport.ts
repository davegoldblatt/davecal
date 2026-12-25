import type * as ExpoCrypto from "expo-crypto";
import type { GoogleEventItem } from "@/server/google/calendar-api";
import { extractConferenceUrl } from "@/server/google/conference";
import { normalizeGoogleEventTiming } from "@/server/google/timezone";
import type {
  AttendeeRecord,
  CalendarEventRecord,
  EventStatus,
  ResponseStatus,
} from "@/types/calendar";
import type { GoogleFetchLike } from "../auth/googlePkceOAuth";

export const DEFAULT_GOOGLE_HTTP_TIMEOUT_MS = 15_000;

function resolveUnderlyingGoogleFetch(override?: GoogleFetchLike): GoogleFetchLike {
  if (override) {
    return override;
  }
  if (typeof (globalThis as { __DEV__?: unknown }).__DEV__ === "boolean") {
    try {
      const expoFetch = require("expo/fetch") as { fetch?: GoogleFetchLike };
      if (typeof expoFetch.fetch === "function") {
        return expoFetch.fetch;
      }
    } catch {
      // Fall back to ambient fetch.
    }
  }
  return (input: string, init?: RequestInit) => fetch(input, init);
}

/**
 * Adapts a mobile `GoogleFetchLike` into the portable `typeof fetch` contract with
 * an active `AbortController` deadline covering both response headers and body parsing.
 */
export function createMobileGoogleFetch(
  override?: GoogleFetchLike,
  timeoutMs = DEFAULT_GOOGLE_HTTP_TIMEOUT_MS,
): typeof fetch {
  const baseFetch = resolveUnderlyingGoogleFetch(override);
  const adapted = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : String((input as { url?: unknown }).url ?? input);

    const controller = new AbortController();
    const callerSignal = init?.signal;
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort();
      } else {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await baseFetch(urlStr, {
        ...init,
        signal: controller.signal,
      });

      // Buffer body while timeout timer remains active so a stalled stream still aborts cleanly.
      const bodyText = await response.text();
      const isNullBodyStatus =
        response.status === 204 || response.status === 205 || response.status === 304;
      return new Response(isNullBodyStatus ? null : bodyText, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  };
  return adapted as typeof fetch;
}

/**
 * Generates a RFC 4122 v4 UUID across both Node 22 test environments and Expo SDK 58 / Hermes
 * without requiring DOM or `@types/node` ambient declarations.
 */
export function generateMobileUuid(override?: () => string): string {
  if (override) {
    return override();
  }
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    return webCrypto.randomUUID();
  }
  const mod = require("expo-crypto") as typeof ExpoCrypto;
  return mod.randomUUID();
}

export function normalizeResponseStatus(raw: string | undefined): ResponseStatus {
  if (raw === "accepted" || raw === "declined" || raw === "tentative" || raw === "needsAction") {
    return raw;
  }
  return "needsAction";
}

export function normalizeEventStatus(raw: string | undefined): EventStatus {
  if (raw === "cancelled" || raw === "tentative" || raw === "confirmed") {
    return raw;
  }
  return "confirmed";
}

export function normalizeAttendeesForAccount(
  item: GoogleEventItem,
  accountEmail: string,
  options?: { preserveSourceSelf?: boolean },
): { attendees: AttendeeRecord[]; selfResponseStatus: ResponseStatus | null } {
  const lowerAccountEmail = accountEmail.trim().toLowerCase();
  const preserveSourceSelf = options?.preserveSourceSelf ?? true;
  const rawList = item.attendees ?? [];
  const hasExplicitSelf = preserveSourceSelf && rawList.some((att) => Boolean(att.self));

  let selfResponseStatus: ResponseStatus | null = null;
  const attendees: AttendeeRecord[] = [];

  for (const att of rawList) {
    if (!att.email) continue;
    const responseStatus = normalizeResponseStatus(att.responseStatus);
    const isSelf = hasExplicitSelf
      ? Boolean(att.self)
      : (preserveSourceSelf && Boolean(att.self)) ||
        att.email.trim().toLowerCase() === lowerAccountEmail;
    if (isSelf) {
      selfResponseStatus = responseStatus;
    }
    attendees.push({
      email: att.email,
      displayName: att.displayName ?? null,
      self: isSelf || undefined,
      organizer: att.organizer || undefined,
      responseStatus,
    });
  }

  return { attendees, selfResponseStatus };
}

export interface NormalizedMobileEventDraft {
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
  windowStartAt: string | null;
  windowEndAt: string | null;
  timeZone: string | null;
  organizerEmail: string | null;
  selfResponseStatus: ResponseStatus | null;
  attendees: AttendeeRecord[];
  recurringEventId: string | null;
  etag: string | null;
}

export function normalizeGoogleItemToMobileDraft(params: {
  accountId: string;
  accountEmail: string;
  subCalendarId: string;
  calendarTimeZone: string;
  item: GoogleEventItem;
  generateId?: () => string;
  preserveSourceSelf?: boolean;
}): NormalizedMobileEventDraft {
  const timing = normalizeGoogleEventTiming(
    params.item.start,
    params.item.end,
    params.calendarTimeZone,
  );
  const { attendees, selfResponseStatus } = normalizeAttendeesForAccount(
    params.item,
    params.accountEmail,
    { preserveSourceSelf: params.preserveSourceSelf ?? true },
  );
  const status = normalizeEventStatus(params.item.status);
  const conferenceUrl = extractConferenceUrl(params.item);

  return {
    id: generateMobileUuid(params.generateId),
    accountId: params.accountId,
    subCalendarId: params.subCalendarId,
    googleEventId: params.item.id,
    iCalUid: params.item.iCalUID ?? null,
    status,
    title: params.item.summary?.trim() || "(No title)",
    description: params.item.description ?? null,
    location: params.item.location ?? null,
    htmlLink: params.item.htmlLink ?? null,
    conferenceUrl,
    startIso: timing.startIso,
    endIso: timing.endIso,
    isAllDay: timing.isAllDay,
    windowStartAt: timing.windowStartAt,
    windowEndAt: timing.windowEndAt,
    timeZone: timing.timeZone,
    organizerEmail: params.item.organizer?.email ?? null,
    selfResponseStatus,
    attendees,
    recurringEventId: params.item.recurringEventId ?? null,
    etag: params.item.etag ?? null,
  };
}

export function toCalendarEventRecord(
  draft: NormalizedMobileEventDraft,
  meta: { id?: string; changeSeq: string; updatedAt: string; deletedAt?: string | null },
): CalendarEventRecord {
  return {
    id: meta.id ?? draft.id,
    accountId: draft.accountId,
    subCalendarId: draft.subCalendarId,
    googleEventId: draft.googleEventId,
    iCalUid: draft.iCalUid,
    status: draft.status,
    title: draft.title,
    description: draft.description,
    location: draft.location,
    htmlLink: draft.htmlLink,
    conferenceUrl: draft.conferenceUrl,
    startIso: draft.startIso,
    endIso: draft.endIso,
    isAllDay: draft.isAllDay,
    timeZone: draft.timeZone,
    organizerEmail: draft.organizerEmail,
    selfResponseStatus: draft.selfResponseStatus,
    attendees: draft.attendees,
    recurringEventId: draft.recurringEventId,
    etag: draft.etag,
    deletedAt: meta.deletedAt ?? null,
    changeSeq: meta.changeSeq,
    updatedAt: meta.updatedAt,
  };
}
