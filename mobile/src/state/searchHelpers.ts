import { mergeCrossAccountEvents } from "@/client/accounts/mergeEvents";
import { resolveEventDateKey } from "@/client/keyboard/dates";
import {
  buildEventSearchIndex,
  type EventSearchIndex,
  type EventSearchResult,
  searchEvents,
} from "@/client/keyboard/search";
import { getParticipationKey } from "@/client/workspace/participations";
import type {
  AccountRecord,
  CalendarEventRecord,
  MergedAccountParticipation,
  MergedCalendarEvent,
  PatchAccountRequest,
  SubCalendarRecord,
} from "@/types/calendar";
import { getCalendarAccessCapabilities } from "../engine/permissions";

export { buildEventSearchIndex, searchEvents, type EventSearchIndex, type EventSearchResult };

export interface MobileSearchCorpus {
  readonly events: readonly MergedCalendarEvent[];
  readonly hiddenMergeKeys: ReadonlySet<string>;
}

/**
 * Filter calendars strictly to those with at least `freeBusyReader` read permission
 * so `accessRole: "none"` or unknown roles can never leak into search or grid merges.
 */
export function filterReadableSubCalendars(
  calendars: readonly SubCalendarRecord[],
): SubCalendarRecord[] {
  return calendars.filter(
    (c) => getCalendarAccessCapabilities(c.accessRole).canReadFreeBusy,
  );
}

function hasHiddenParticipation(
  visibleEvent: MergedCalendarEvent,
  fullEvent: MergedCalendarEvent,
): boolean {
  if (visibleEvent.title !== fullEvent.title) {
    return true;
  }
  const visibleKeys = new Set(
    visibleEvent.participations.map((p) => getParticipationKey(p)),
  );
  return fullEvent.participations.some(
    (p) => !visibleKeys.has(getParticipationKey(p)),
  );
}

export function buildMobileSearchCorpus(params: {
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  events: readonly CalendarEventRecord[];
  visibleMergedEvents: readonly MergedCalendarEvent[];
  includeHidden: boolean;
}): MobileSearchCorpus {
  if (!params.includeHidden) {
    return {
      events: params.visibleMergedEvents,
      hiddenMergeKeys: new Set<string>(),
    };
  }

  const readableCalendars = filterReadableSubCalendars(params.calendars).map(
    (cal) => (cal.visible ? cal : { ...cal, visible: true }),
  );
  const allEnabledAccounts = params.accounts.map((acct) =>
    acct.enabled ? acct : { ...acct, enabled: true },
  );

  const allMerged = mergeCrossAccountEvents({
    accounts: allEnabledAccounts,
    calendars: readableCalendars,
    events: params.events,
    soloAccountId: null,
  });

  const visibleByKey = new Map<string, MergedCalendarEvent>(
    params.visibleMergedEvents.map((e) => [e.mergeKey, e]),
  );
  const hiddenMergeKeys = new Set<string>();

  for (const evt of allMerged) {
    const vis = visibleByKey.get(evt.mergeKey);
    if (!vis || hasHiddenParticipation(vis, evt)) {
      hiddenMergeKeys.add(evt.mergeKey);
    }
  }

  return {
    events: allMerged,
    hiddenMergeKeys,
  };
}

function participationMatchesQueryTokens(
  part: MergedAccountParticipation,
  cal: SubCalendarRecord | undefined,
  acct: AccountRecord | undefined,
  queryTokens: readonly string[],
): boolean {
  if (queryTokens.length === 0) return false;
  const haystack = [
    part.email,
    part.shortLabel,
    acct?.displayName ?? "",
    cal?.summary ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return queryTokens.some((tok) => haystack.includes(tok));
}

function pickRevealParticipation(params: {
  hitEvent: MergedCalendarEvent;
  visibleEvent: MergedCalendarEvent | null;
  calendarsById: ReadonlyMap<string, SubCalendarRecord>;
  accountsById: ReadonlyMap<string, AccountRecord>;
  query?: string;
}): MergedAccountParticipation | null {
  const { hitEvent, visibleEvent, calendarsById, accountsById } = params;
  const readable = hitEvent.participations.filter((p) => {
    const cal = calendarsById.get(p.subCalendarId);
    const role = cal ? cal.accessRole : p.accessRole;
    return getCalendarAccessCapabilities(role).canReadFreeBusy;
  });
  if (readable.length === 0) {
    return null;
  }

  const visibleKeys = new Set(
    (visibleEvent?.participations ?? []).map((p) => getParticipationKey(p)),
  );
  const hiddenReadable = readable.filter(
    (p) => !visibleKeys.has(getParticipationKey(p)),
  );
  const queryTokens = (params.query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  if (hiddenReadable.length > 0 && queryTokens.length > 0) {
    const queryMatchedHidden = hiddenReadable.find((p) =>
      participationMatchesQueryTokens(
        p,
        calendarsById.get(p.subCalendarId),
        accountsById.get(p.accountId),
        queryTokens,
      ),
    );
    const queryMatchedVisible = readable.some(
      (p) =>
        visibleKeys.has(getParticipationKey(p)) &&
        participationMatchesQueryTokens(
          p,
          calendarsById.get(p.subCalendarId),
          accountsById.get(p.accountId),
          queryTokens,
        ),
    );
    if (queryMatchedHidden && !queryMatchedVisible) {
      return queryMatchedHidden;
    }
  }

  const candidatePool = hiddenReadable.length > 0 ? hiddenReadable : readable;
  const primary = candidatePool.find((p) => p.eventId === hitEvent.primaryEventId);
  if (primary) {
    return primary;
  }

  const detailed = candidatePool.find((p) => {
    const cal = calendarsById.get(p.subCalendarId);
    const role = cal ? cal.accessRole : p.accessRole;
    return getCalendarAccessCapabilities(role).canReadOrdinaryDetails;
  });
  return detailed ?? candidatePool[0] ?? readable[0];
}

export interface SearchRevealStoreLike {
  getSnapshot(): {
    readonly connection: { readonly connectionEpoch: number };
    readonly accounts: readonly AccountRecord[];
    readonly calendars: readonly SubCalendarRecord[];
    readonly mergedEvents: readonly MergedCalendarEvent[];
    readonly soloAccountId: string | null;
    readonly timeZone: string;
  };
  setSoloAccountId(accountId: string | null): void;
  setAnchorDateKey(dateKey: string): void;
  patchAccount(accountId: string, patch: PatchAccountRequest): Promise<void>;
}

export interface RevealSearchHitOutcome {
  readonly ok: boolean;
  readonly mergeKey: string;
  readonly jumpDateKey: string;
  readonly revealToken: string;
  readonly pinnedParticipationKey: string | null;
  readonly isExplicitPin: boolean;
  readonly error?: string;
}

let nextRevealTokenSeq = 1;

/**
 * Reveals a hidden account and/or sub-calendar if needed, jumps to the event's date,
 * and ensures a late persistence error rolls back Detail selection ONLY if this reveal
 * still owns the active selection in the same connectionEpoch.
 */
export function revealAndSelectSearchHit(params: {
  hitEvent: MergedCalendarEvent;
  query?: string;
  store: SearchRevealStoreLike;
  onSelectRevealed: (selection: {
    mergeKey: string;
    pinnedParticipationKey: string | null;
    isExplicitPin: boolean;
    revealToken: string;
  }) => void;
  onRollbackFailedReveal: (params: {
    revealToken: string;
    connectionEpoch: number;
    mergeKey: string;
    errorMessage: string;
  }) => void;
}): RevealSearchHitOutcome {
  const { hitEvent, store } = params;
  const initialSnap = store.getSnapshot();
  const capturedEpoch = initialSnap.connection.connectionEpoch;
  const revealToken = `reveal-${nextRevealTokenSeq++}`;
  const jumpDateKey = resolveEventDateKey(hitEvent, initialSnap.timeZone);

  const initialCalMap = new Map(initialSnap.calendars.map((c) => [c.id, c]));
  const initialAcctMap = new Map(initialSnap.accounts.map((a) => [a.id, a]));
  const initialVisible =
    initialSnap.mergedEvents.find((e) => e.mergeKey === hitEvent.mergeKey) ?? null;

  const needsSpecificHiddenCopy = (vis: MergedCalendarEvent | null): boolean => {
    if (!vis) return true;
    if (vis.title !== hitEvent.title) return true;
    if (
      !vis.participations.some((p) => p.eventId === hitEvent.primaryEventId)
    ) {
      return true;
    }
    const desired = pickRevealParticipation({
      hitEvent,
      visibleEvent: vis,
      calendarsById: initialCalMap,
      accountsById: initialAcctMap,
      query: params.query,
    });
    if (!desired) return false;
    const visKeys = new Set(vis.participations.map((p) => getParticipationKey(p)));
    if (!visKeys.has(getParticipationKey(desired))) {
      const queryTokens = (params.query ?? "")
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      if (
        participationMatchesQueryTokens(
          desired,
          initialCalMap.get(desired.subCalendarId),
          initialAcctMap.get(desired.accountId),
          queryTokens,
        )
      ) {
        return true;
      }
    }
    return false;
  };

  let visibleMatch = needsSpecificHiddenCopy(initialVisible)
    ? null
    : initialVisible;

  // 1. If Solo mode is hiding the target (or hiding the matched/richer copy), exit Solo first
  // and immediately re-read the store snapshot (Solo may have been displaying a disabled account).
  if (!visibleMatch && initialSnap.soloAccountId !== null) {
    store.setSoloAccountId(null);
    const afterSoloVis =
      store
        .getSnapshot()
        .mergedEvents.find((e) => e.mergeKey === hitEvent.mergeKey) ?? null;
    visibleMatch = needsSpecificHiddenCopy(afterSoloVis) ? null : afterSoloVis;
  }

  let pinnedParticipationKey: string | null = null;
  let isExplicitPin = false;

  // 2. If still hidden (disabled account and/or hidden sub-calendar), apply minimal optimistic patch.
  if (!visibleMatch) {
    const postSoloSnap = store.getSnapshot();
    const calMap = new Map(postSoloSnap.calendars.map((c) => [c.id, c]));
    const acctMap = new Map(postSoloSnap.accounts.map((a) => [a.id, a]));
    const currentVis =
      postSoloSnap.mergedEvents.find((e) => e.mergeKey === hitEvent.mergeKey) ??
      null;
    const chosen = pickRevealParticipation({
      hitEvent,
      visibleEvent: currentVis,
      calendarsById: calMap,
      accountsById: acctMap,
      query: params.query,
    });

    if (!chosen) {
      return {
        ok: false,
        mergeKey: hitEvent.mergeKey,
        jumpDateKey,
        revealToken,
        pinnedParticipationKey: null,
        isExplicitPin: false,
        error: "Event belongs to a calendar without read access.",
      };
    }

    const acct = acctMap.get(chosen.accountId);
    const cal = calMap.get(chosen.subCalendarId);
    if (!acct || !cal) {
      return {
        ok: false,
        mergeKey: hitEvent.mergeKey,
        jumpDateKey,
        revealToken,
        pinnedParticipationKey: null,
        isExplicitPin: false,
        error: "Owning account or calendar is no longer cached.",
      };
    }

    const chosenKey = getParticipationKey(chosen);
    const patch: PatchAccountRequest = {
      ...(!acct.enabled ? { enabled: true } : {}),
      ...(!cal.visible ? { calendars: [{ id: cal.id, visible: true }] } : {}),
    };

    if (patch.enabled !== undefined || patch.calendars !== undefined) {
      const patchPromise = store.patchAccount(acct.id, patch);
      void patchPromise.catch((err) => {
        const latest = store.getSnapshot();
        if (latest.connection.connectionEpoch !== capturedEpoch) {
          return;
        }
        const liveMerged = latest.mergedEvents.find(
          (e) => e.mergeKey === hitEvent.mergeKey,
        );
        const chosenStillVisible = Boolean(
          liveMerged?.participations.some(
            (p) => getParticipationKey(p) === chosenKey,
          ),
        );
        if (!chosenStillVisible) {
          params.onRollbackFailedReveal({
            revealToken,
            connectionEpoch: capturedEpoch,
            mergeKey: hitEvent.mergeKey,
            errorMessage:
              err instanceof Error
                ? err.message
                : "Failed revealing hidden account.",
          });
        }
      });
    }

    pinnedParticipationKey = chosenKey;
    isExplicitPin = true;
    visibleMatch =
      store
        .getSnapshot()
        .mergedEvents.find(
          (e) =>
            e.mergeKey === hitEvent.mergeKey &&
            e.participations.some((p) => getParticipationKey(p) === chosenKey),
        ) ?? null;
  }

  if (!visibleMatch) {
    return {
      ok: false,
      mergeKey: hitEvent.mergeKey,
      jumpDateKey,
      revealToken,
      pinnedParticipationKey: null,
      isExplicitPin: false,
      error: "Unable to reveal selected event.",
    };
  }

  store.setAnchorDateKey(jumpDateKey);
  params.onSelectRevealed({
    mergeKey: hitEvent.mergeKey,
    pinnedParticipationKey,
    isExplicitPin,
    revealToken,
  });

  return {
    ok: true,
    mergeKey: hitEvent.mergeKey,
    jumpDateKey,
    revealToken,
    pinnedParticipationKey,
    isExplicitPin,
  };
}
