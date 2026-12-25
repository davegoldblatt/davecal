import type {
  MergedAccountParticipation,
  MergedCalendarEvent,
} from "../../types/calendar";

/**
 * Generates a unique composite key identifying a single sub-calendar participation copy.
 * Keying only by accountId would collide when one account holds two calendar copies of an event.
 */
export function getParticipationKey(p: MergedAccountParticipation): string {
  return `${p.accountId}::${p.subCalendarId}::${p.eventId}`;
}

/**
 * Returns true when a Google Calendar accessRole can write or respond on that participation copy.
 */
export function isWritableParticipationRole(accessRole: string): boolean {
  const normalized = accessRole.trim().toLowerCase();
  return (
    normalized === "owner" ||
    normalized === "writer" ||
    normalized === "writerwithoutprivateaccess"
  );
}

/**
 * Resolves the default participation target for popover actions, preferring a writable copy
 * so merged events where the primary copy is read-only remain immediately actionable.
 */
export function resolveDefaultParticipation(
  event: MergedCalendarEvent,
): MergedAccountParticipation | null {
  const list = event.participations;
  if (list.length === 0) return null;

  const primaryWritable = list.find(
    (p) => p.eventId === event.primaryEventId && isWritableParticipationRole(p.accessRole),
  );
  if (primaryWritable) return primaryWritable;

  const anyWritable = list.find((p) => isWritableParticipationRole(p.accessRole));
  if (anyWritable) return anyWritable;

  const primary = list.find((p) => p.eventId === event.primaryEventId);
  return primary ?? list[0];
}

/**
 * Resolves the active participation matching `selectedKey`.
 * When `selectedKey` is null/undefined, picks `resolveDefaultParticipation`.
 * When `selectedKey` was explicitly chosen but disappeared on refresh, returns null (fail-closed)
 * so mutations never redirect to a different calendar copy.
 */
export function resolveActiveParticipation(
  event: MergedCalendarEvent,
  selectedKey: string | null | undefined,
): MergedAccountParticipation | null {
  if (selectedKey !== null && selectedKey !== undefined) {
    return event.participations.find((p) => getParticipationKey(p) === selectedKey) ?? null;
  }
  return resolveDefaultParticipation(event);
}
