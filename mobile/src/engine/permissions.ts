import type { GoogleEventAttendee, GoogleEventItem } from "@/server/google/calendar-api";

export interface CalendarAccessCapabilities {
  readonly canReadFreeBusy: boolean;
  readonly canReadOrdinaryDetails: boolean;
  readonly canReadPrivateDetails: boolean;
  readonly canWriteOrdinary: boolean;
}

const NO_CAPABILITIES: CalendarAccessCapabilities = Object.freeze({
  canReadFreeBusy: false,
  canReadOrdinaryDetails: false,
  canReadPrivateDetails: false,
  canWriteOrdinary: false,
});

const FREE_BUSY_CAPABILITIES: CalendarAccessCapabilities = Object.freeze({
  canReadFreeBusy: true,
  canReadOrdinaryDetails: false,
  canReadPrivateDetails: false,
  canWriteOrdinary: false,
});

const READER_CAPABILITIES: CalendarAccessCapabilities = Object.freeze({
  canReadFreeBusy: true,
  canReadOrdinaryDetails: true,
  canReadPrivateDetails: false,
  canWriteOrdinary: false,
});

const WRITER_NO_PRIVATE_CAPABILITIES: CalendarAccessCapabilities = Object.freeze({
  canReadFreeBusy: true,
  canReadOrdinaryDetails: true,
  canReadPrivateDetails: false,
  canWriteOrdinary: true,
});

const FULL_WRITER_CAPABILITIES: CalendarAccessCapabilities = Object.freeze({
  canReadFreeBusy: true,
  canReadOrdinaryDetails: true,
  canReadPrivateDetails: true,
  canWriteOrdinary: true,
});

/**
 * Resolves explicit read/write capabilities for a Google Calendar v3 `accessRole`.
 * Unrecognized or `"none"` roles fail closed (`NO_CAPABILITIES`).
 */
export function getCalendarAccessCapabilities(
  accessRole: string | null | undefined,
): CalendarAccessCapabilities {
  switch (accessRole) {
    case "owner":
    case "writer":
      return FULL_WRITER_CAPABILITIES;
    case "writerWithoutPrivateAccess":
      return WRITER_NO_PRIVATE_CAPABILITIES;
    case "reader":
      return READER_CAPABILITIES;
    case "freeBusyReader":
      return FREE_BUSY_CAPABILITIES;
    default:
      return NO_CAPABILITIES;
  }
}

/**
 * Returns `true` whenever a role transition loses visibility to any event class
 * that could have been stored under `prevRole`:
 * - `owner`/`writer` -> `writerWithoutPrivateAccess`/`reader`/`freeBusyReader`/`none`
 * - `writerWithoutPrivateAccess`/`reader` -> `freeBusyReader`/`none`
 * - `freeBusyReader` -> `none`/unknown
 */
export function didLoseCachedEventVisibility(
  prevRole: string | null | undefined,
  nextRole: string | null | undefined,
): boolean {
  const prev = getCalendarAccessCapabilities(prevRole);
  const next = getCalendarAccessCapabilities(nextRole);
  if (prev.canReadPrivateDetails && !next.canReadPrivateDetails) {
    return true;
  }
  if (prev.canReadOrdinaryDetails && !next.canReadOrdinaryDetails) {
    return true;
  }
  if (prev.canReadFreeBusy && !next.canReadFreeBusy) {
    return true;
  }
  return false;
}

/**
 * Returns `true` when detail visibility increased (e.g. `freeBusyReader -> reader`
 * or `reader -> writer`), requiring a syncToken reset so unchanged events hydrate
 * their newly accessible fields.
 */
export function didGainCachedEventVisibility(
  prevRole: string | null | undefined,
  nextRole: string | null | undefined,
): boolean {
  const prev = getCalendarAccessCapabilities(prevRole);
  const next = getCalendarAccessCapabilities(nextRole);
  if (!prev.canReadFreeBusy && next.canReadFreeBusy) {
    return true;
  }
  if (!prev.canReadOrdinaryDetails && next.canReadOrdinaryDetails) {
    return true;
  }
  if (!prev.canReadPrivateDetails && next.canReadPrivateDetails) {
    return true;
  }
  return false;
}

export function didLoseWriteAccess(
  prevRole: string | null | undefined,
  nextRole: string | null | undefined,
): boolean {
  const prev = getCalendarAccessCapabilities(prevRole);
  const next = getCalendarAccessCapabilities(nextRole);
  return prev.canWriteOrdinary && !next.canWriteOrdinary;
}

export function isPrivateOrConfidentialVisibility(
  visibility: string | null | undefined,
): boolean {
  const norm = visibility?.trim().toLowerCase();
  return norm === "private" || norm === "confidential";
}

export interface ProjectGoogleEventOptions {
  /** Strip `self` flags when projecting onto a secondary/mirror calendar copy. */
  stripSelf?: boolean;
  /** True when projecting an organizer/calendar item onto a different account's copy. */
  isCrossAccountMirror?: boolean;
  /** Destination account email used when filtering hidden guest lists (`guestsCanSeeOtherGuests === false`). */
  destinationAccountEmail?: string;
}

/**
 * Projects a raw Google Event resource through `accessRole` capabilities, stripping
 * private fields on `freeBusyReader`, `reader`, or `writerWithoutPrivateAccess` when
 * prohibited, and protecting hidden guest lists across cross-account mirror copies.
 */
export function projectGoogleEventForRole(
  item: GoogleEventItem,
  accessRole: string | null | undefined,
  options: ProjectGoogleEventOptions = {},
): GoogleEventItem | null {
  const caps = getCalendarAccessCapabilities(accessRole);
  if (!caps.canReadFreeBusy) {
    return null;
  }

  const mustRedactDetails =
    !caps.canReadOrdinaryDetails ||
    (!caps.canReadPrivateDetails && isPrivateOrConfidentialVisibility(item.visibility));

  if (mustRedactDetails) {
    return {
      id: item.id,
      iCalUID: item.iCalUID,
      status: item.status,
      summary: "(No title)",
      visibility: item.visibility,
      start: item.start,
      end: item.end,
      originalStartTime: item.originalStartTime,
      recurringEventId: item.recurringEventId,
      etag: item.etag,
      updated: item.updated,
    };
  }

  let nextAttendees: GoogleEventAttendee[] | undefined = item.attendees;
  if (nextAttendees) {
    if (options.isCrossAccountMirror && item.guestsCanSeeOtherGuests === false) {
      const destLower = options.destinationAccountEmail?.trim().toLowerCase() ?? "";
      const orgLower = item.organizer?.email?.trim().toLowerCase() ?? "";
      nextAttendees = nextAttendees.filter((att) => {
        const emailLower = att.email?.trim().toLowerCase() ?? "";
        if (!emailLower) return false;
        return Boolean(att.organizer) || emailLower === orgLower || emailLower === destLower;
      });
    }
    if (options.stripSelf) {
      nextAttendees = nextAttendees.map(({ self: _self, ...rest }) => rest);
    }
  }

  if (!options.isCrossAccountMirror && nextAttendees === item.attendees) {
    return item;
  }

  return {
    ...item,
    ...(nextAttendees !== undefined ? { attendees: nextAttendees } : {}),
    ...(options.isCrossAccountMirror && item.extendedProperties?.private
      ? {
          extendedProperties: item.extendedProperties.shared
            ? { shared: item.extendedProperties.shared }
            : undefined,
        }
      : {}),
  };
}
