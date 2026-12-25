import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { mergeCrossAccountEvents } from "@/client/accounts/mergeEvents";
import {
  computeShowAllTransition,
  computeSoloAccountTransition,
  computeToggleAccountTransition,
  getVisibleSubCalendars,
  resolveSoloAccountId,
  sortAccountsDeterministically,
} from "@/client/accounts/visibility";
import { compareCodeUnits } from "@/client/cache/seq";
import {
  buildDateRange,
  clampNDays,
  type DateHorizonRange,
  formatDateKeyInTimeZone,
  getDefaultTimeZone,
  stepAnchorDateKey,
  zonedDayStartMs,
} from "@/client/layout/dateGrid";
import {
  addDaysToDateKey,
  addTimeZone,
  normalizeTimeZones,
  removeTimeZone,
  toggleTimeZone,
} from "@/client/slots/timezones";
import { getParticipationKey } from "@/client/workspace/participations";
import {
  buildOptimisticEditedAttendees,
  collectRecurringSeriesLockKeys,
  createClientIdempotencyKey,
  type EditAttendeeMeta,
  hasRecurringDestinationCollision,
  resolveDefaultWriteAccountId,
  resolveSingleRsvpParticipantIndex,
  shouldAdvanceHorizonOnDayRollover,
} from "@/client/workspace/workspaceHelpers";
import { parseOriginalStartMsFromGoogleInstanceId } from "@/server/writeback/recurrence";
import type {
  AccountRecord,
  AttendeeRecord,
  CalendarEventRecord,
  CalendarViewMode,
  CreateEventRequest,
  MergedAccountParticipation,
  MergedCalendarEvent,
  PatchAccountRequest,
  ResponseStatus,
  SubCalendarRecord,
  UpdateEventRequest,
} from "@/types/calendar";
import {
  type CloudAppStateAdapter,
  createDefaultCloudAppStateAdapter,
} from "../auth/cloudConnection";
import { CloudCalendarRepository } from "../engine/cloudRepository";
import { WritebackError } from "../engine/errors";
import { generateMobileUuid } from "../engine/googleTransport";
import {
  didLoseCachedEventVisibility,
  didLoseWriteAccess,
  getCalendarAccessCapabilities,
} from "../engine/permissions";
import {
  computeStandaloneSyncWindow,
  syncAllStandaloneAccounts,
} from "../engine/standaloneSync";
import {
  DEFAULT_MOBILE_NDAYS,
  DEFAULT_MOBILE_VIEW_MODE,
  isValidCalendarViewMode,
} from "../storage/localDatabase";
import {
  createStandaloneEvent,
  deleteStandaloneEvent,
  recoverPendingSplitJournals,
  rsvpStandaloneEvent,
  updateStandaloneEvent,
} from "../engine/standaloneWriteback";
import type {
  ConnectionController,
  ConnectionControllerState,
} from "../storage/connectionController";

export interface MobileTimerHandleLike {
  readonly id?: unknown;
}

export interface MobileTimerAdapter {
  setTimeout(fn: () => void, delayMs: number): MobileTimerHandleLike;
  clearTimeout(handle: MobileTimerHandleLike): void;
  setInterval(fn: () => void, intervalMs: number): MobileTimerHandleLike;
  clearInterval(handle: MobileTimerHandleLike): void;
}

function createDefaultTimerAdapter(): MobileTimerAdapter {
  return {
    setTimeout(fn, delayMs) {
      return setTimeout(fn, delayMs) as unknown as MobileTimerHandleLike;
    },
    clearTimeout(handle) {
      clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
    },
    setInterval(fn, intervalMs) {
      return setInterval(fn, intervalMs) as unknown as MobileTimerHandleLike;
    },
    clearInterval(handle) {
      clearInterval(handle as unknown as ReturnType<typeof setInterval>);
    },
  };
}

interface PendingEventPatchOverlay {
  readonly targetEventId?: string;
  readonly title?: string;
  readonly startIso?: string;
  readonly endIso?: string;
  readonly isAllDay?: boolean;
  readonly location?: string | null;
  readonly description?: string | null;
  readonly conferenceUrl?: string | null;
  readonly editedAttendees?: {
    readonly emails: readonly string[];
    readonly metaByEmail?: Readonly<Record<string, EditAttendeeMeta>>;
  };
  readonly rsvp?: {
    readonly accountEmailLower: string;
    readonly googleCalendarIdLower: string;
    readonly responseStatus: ResponseStatus;
  };
  readonly updatedAt: string;
}

type PendingMobileMutation =
  | {
      readonly opId: string;
      readonly connectionEpoch: number;
      readonly kind: "event-upsert";
      readonly isCreate: boolean;
      readonly sourceAccessRoleByCalendarId: ReadonlyMap<string, string>;
      readonly patchOverlay?: PendingEventPatchOverlay;
      readonly events: readonly CalendarEventRecord[];
      readonly deletedIds: readonly string[];
    }
  | {
      readonly opId: string;
      readonly connectionEpoch: number;
      readonly kind: "event-delete";
      readonly eventIds: readonly string[];
    }
  | {
      readonly opId: string;
      readonly connectionEpoch: number;
      readonly kind: "account-patch";
      readonly accountId: string;
      readonly patch: PatchAccountRequest;
    };

function canAutoSyncConnection(conn: ConnectionControllerState): boolean {
  if (!conn.ready || conn.activeTarget === null || conn.keychainLockedError !== null) {
    return false;
  }
  if (conn.activeTarget.mode === "cloud") {
    return (
      conn.invalidatedReason === null ||
      conn.invalidatedReason === "reset_required"
    );
  }
  return conn.invalidatedReason === null;
}

function buildCanonicalCreateAttemptSignature(
  accountId: string,
  subCalendarId: string,
  request: CreateEventRequest,
  fallbackTimeZone: string,
): string {
  const videoMode =
    request.videoCallMode ?? (request.createMeetLink ? "google_meet" : "none");
  return JSON.stringify({
    accountId,
    subCalendarId,
    title: request.title.trim(),
    startIso: request.startIso,
    endIso: request.endIso,
    isAllDay: Boolean(request.isAllDay),
    timeZone: request.timeZone ?? fallbackTimeZone,
    location: request.location?.trim() || null,
    description: request.description ?? null,
    attendeeEmails: (request.attendeeEmails ?? [])
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
      .sort(),
    videoMode,
    customConferenceUrl:
      videoMode === "custom_url" ? (request.customConferenceUrl?.trim() || null) : null,
  });
}

export interface MobileSyncReport {
  readonly ok: boolean;
  readonly syncedAccountIds: ReadonlySet<string>;
  readonly error: string | null;
}

export interface MobileCalendarStoreSnapshot {
  readonly connection: ConnectionControllerState;
  readonly accounts: readonly AccountRecord[];
  readonly calendars: readonly SubCalendarRecord[];
  readonly events: readonly CalendarEventRecord[];
  readonly mergedEvents: readonly MergedCalendarEvent[];
  readonly soloAccountId: string | null;
  readonly defaultWriteAccountId: string | null;
  readonly quickCreateWriteAccountId: string | null;
  readonly isSyncing: boolean;
  readonly pendingMutationCount: number;
  readonly inFlightEventIds: ReadonlySet<string>;
  readonly inFlightSeriesKeys: ReadonlySet<string>;
  readonly syncError: string | null;
  readonly bootError: string | null;
  readonly timeZone: string;
  readonly viewMode: CalendarViewMode;
  readonly nDays: number;
  readonly timezoneGutterOpen: boolean;
  readonly displayTimeZones: readonly string[];
  readonly isHorizonOutsideSyncWindow: boolean;
  readonly syncedWindowStartMs: number | null;
  readonly syncedWindowEndMs: number | null;
  readonly nowMs: number;
  readonly todayKey: string;
  readonly anchorDateKey: string;
  readonly activeHorizon: DateHorizonRange;
}

export interface MobileCalendarStoreOptions {
  controller: ConnectionController;
  appStateAdapter?: CloudAppStateAdapter | null;
  timerAdapter?: MobileTimerAdapter;
  nowMs?: () => number;
  resolveTimeZone?: () => string;
  generateId?: () => string;
  autoSyncOnReady?: boolean;
  hasActiveOverlay?: () => boolean;
}

function sortCalendarsDeterministically(
  calendars: Iterable<SubCalendarRecord>,
): SubCalendarRecord[] {
  return Array.from(calendars).sort((a, b) => {
    const acctCmp = compareCodeUnits(a.accountId, b.accountId);
    if (acctCmp !== 0) return acctCmp;
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    const sumCmp = compareCodeUnits(a.summary, b.summary);
    if (sumCmp !== 0) return sumCmp;
    return compareCodeUnits(a.id, b.id);
  });
}

function sortEventsDeterministically(
  events: Iterable<CalendarEventRecord>,
): CalendarEventRecord[] {
  return Array.from(events).sort((a, b) => {
    const startCmp = compareCodeUnits(a.startIso, b.startIso);
    if (startCmp !== 0) return startCmp;
    const endCmp = compareCodeUnits(a.endIso, b.endIso);
    if (endCmp !== 0) return endCmp;
    return compareCodeUnits(a.id, b.id);
  });
}

function findVerifiedSiblingEventRecords(params: {
  targetRecord: CalendarEventRecord;
  events: readonly CalendarEventRecord[];
  calendars: readonly SubCalendarRecord[];
  accounts: readonly AccountRecord[];
}): Array<{ record: CalendarEventRecord; accessRole: string }> {
  const calById = new Map(params.calendars.map((c) => [c.id, c]));
  const accById = new Map(params.accounts.map((a) => [a.id, a]));
  const targetCal = calById.get(params.targetRecord.subCalendarId);
  const targetAcc = accById.get(params.targetRecord.accountId);
  if (!targetCal) return [];

  const targetGoogleCalId = targetCal.googleCalendarId.trim().toLowerCase();
  const targetOrg = params.targetRecord.organizerEmail?.trim().toLowerCase() ?? "";
  const isSelfOrganized =
    Boolean(targetOrg) &&
    Boolean(targetAcc) &&
    targetOrg === targetAcc!.email.trim().toLowerCase();
  const cleanUid = params.targetRecord.iCalUid?.trim() ?? "";

  const siblings: Array<{ record: CalendarEventRecord; accessRole: string }> = [];
  for (const ev of params.events) {
    if (
      ev.id === params.targetRecord.id ||
      ev.deletedAt !== null ||
      ev.status === "cancelled"
    ) {
      continue;
    }
    const cal = calById.get(ev.subCalendarId);
    if (!cal || !getCalendarAccessCapabilities(cal.accessRole).canReadFreeBusy) {
      continue;
    }
    const googleCalId = cal.googleCalendarId.trim().toLowerCase();

    // 1. Exact shared secondary Google Calendar + Google Event ID mirror
    if (
      targetGoogleCalId !== "primary" &&
      googleCalId === targetGoogleCalId &&
      ev.googleEventId === params.targetRecord.googleEventId
    ) {
      siblings.push({ record: ev, accessRole: cal.accessRole });
      continue;
    }

    // 2. Verified organizer-controlled iCalUID occurrence sibling (never fuzzy same-title appointments!)
    if (
      isSelfOrganized &&
      cleanUid &&
      ev.iCalUid?.trim() === cleanUid &&
      ev.startIso === params.targetRecord.startIso
    ) {
      siblings.push({ record: ev, accessRole: cal.accessRole });
    }
  }

  return siblings;
}

export class MobileCalendarStore {
  readonly controller: ConnectionController;
  readonly cloudRepo: CloudCalendarRepository;
  private readonly appStateAdapter: CloudAppStateAdapter | null;
  private readonly timerAdapter: MobileTimerAdapter;
  private readonly nowMsFn: () => number;
  private readonly resolveTimeZoneFn: () => string;
  private readonly generateId?: () => string;
  private readonly autoSyncOnReady: boolean;
  private hasActiveOverlay?: () => boolean;

  private readonly listeners = new Set<() => void>();
  private pendingOps: PendingMobileMutation[] = [];
  private nextOpSeq = 1;
  private readonly inFlightEventIds = new Set<string>();
  private readonly inFlightSeriesKeys = new Set<string>();
  private snapshotInFlightEventIds: ReadonlySet<string> = new Set();
  private snapshotInFlightSeriesKeys: ReadonlySet<string> = new Set();

  private connection: ConnectionControllerState;
  private lastSeenConnectionEpoch: number;
  private soloAccountId: string | null = null;
  private manualWriteAccountId: string | null = null;
  private isSyncing = false;
  private syncError: string | null = null;
  private bootError: string | null = null;

  private timeZone: string;
  private viewMode: CalendarViewMode = DEFAULT_MOBILE_VIEW_MODE;
  private nDays: number = DEFAULT_MOBILE_NDAYS;
  private timezoneGutterOpen = false;
  private secondaryTimeZones: string[] = [];
  private nowMs: number;
  private todayKey: string;
  private anchorDateKey: string;
  private deferredRolloverFromAnchorKey: string | null = null;

  private dataRev = 0;
  private cachedMergedRev = -1;
  private cachedAccounts: readonly AccountRecord[] = [];
  private cachedCalendars: readonly SubCalendarRecord[] = [];
  private cachedEvents: readonly CalendarEventRecord[] = [];
  private cachedMergedEvents: readonly MergedCalendarEvent[] = [];
  private cachedHorizonKey = "";
  private cachedHorizon!: DateHorizonRange;
  private snapshot!: MobileCalendarStoreSnapshot;

  private unsubscribeController: (() => void) | null = null;
  private appStateSub: { remove(): void } | null = null;
  private clockInterval: MobileTimerHandleLike | null = null;
  private midnightTimer: MobileTimerHandleLike | null = null;
  private started = false;
  private interactiveAuthInFlight = 0;

  private activeSyncPromise: Promise<MobileSyncReport> | null = null;
  private pendingTrailingSyncOptions: {
    triggerProviderSync: boolean;
    accountId?: string;
  } | null = null;
  private autoSyncedEpoch = -1;
  private readonly unresolvedCreateIdempotencyKeys = new Map<string, string>();

  constructor(options: MobileCalendarStoreOptions) {
    this.controller = options.controller;
    this.cloudRepo = new CloudCalendarRepository({
      controller: options.controller,
    });
    this.appStateAdapter =
      options.appStateAdapter === undefined ? null : options.appStateAdapter;
    this.timerAdapter = options.timerAdapter ?? createDefaultTimerAdapter();
    this.nowMsFn = options.nowMs ?? (() => Date.now());
    this.resolveTimeZoneFn = options.resolveTimeZone ?? (() => getDefaultTimeZone());
    this.generateId = options.generateId;
    this.autoSyncOnReady = options.autoSyncOnReady ?? true;
    this.hasActiveOverlay = options.hasActiveOverlay;

    this.connection = this.controller.getState();
    this.lastSeenConnectionEpoch = this.connection.connectionEpoch;
    this.viewMode = this.connection.viewMode;
    this.nDays = this.connection.nDays;
    this.timezoneGutterOpen = this.connection.timezoneGutterOpen;
    this.secondaryTimeZones = [...this.connection.secondaryTimeZones];
    this.timeZone = this.resolveTimeZoneFn();
    this.nowMs = this.nowMsFn();
    this.todayKey = formatDateKeyInTimeZone(new Date(this.nowMs), this.timeZone);
    this.anchorDateKey = this.todayKey;

    this.recomputeSnapshot(true);
  }

  getSnapshot = (): MobileCalendarStoreSnapshot => this.snapshot;

  getNowMs = (): number => this.nowMsFn();

  refreshActiveSnapshot = (expectedEpoch?: number): Promise<unknown> =>
    this.controller.refreshActiveSnapshot(expectedEpoch);

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private recomputeSnapshot(forceDataRecompute = false): void {
    if (forceDataRecompute || this.cachedMergedRev !== this.dataRev) {
      const accountMap = new Map<string, AccountRecord>(
        this.connection.accounts.map((a) => [a.id, a]),
      );
      const calendarMap = new Map<string, SubCalendarRecord>(
        this.connection.calendars.map((c) => [c.id, c]),
      );
      const eventMap = new Map<string, CalendarEventRecord>(
        this.connection.events
          .filter((e) => e.deletedAt === null && e.status !== "cancelled")
          .map((e) => [e.id, e]),
      );

      for (const op of this.pendingOps) {
        if (op.connectionEpoch !== this.connection.connectionEpoch) {
          continue;
        }
        if (op.kind === "account-patch") {
          const prevAcc = accountMap.get(op.accountId);
          if (prevAcc) {
            accountMap.set(op.accountId, {
              ...prevAcc,
              ...(op.patch.shortLabel !== undefined ? { shortLabel: op.patch.shortLabel } : {}),
              ...(op.patch.colorHex !== undefined ? { colorHex: op.patch.colorHex } : {}),
              ...(op.patch.enabled !== undefined ? { enabled: op.patch.enabled } : {}),
            });
          }
          for (const calPatch of op.patch.calendars ?? []) {
            const prevCal = calendarMap.get(calPatch.id);
            if (prevCal && prevCal.accountId === op.accountId) {
              calendarMap.set(calPatch.id, {
                ...prevCal,
                ...(calPatch.visible !== undefined ? { visible: calPatch.visible } : {}),
                ...(calPatch.muted !== undefined ? { muted: calPatch.muted } : {}),
              });
            }
          }
        } else if (op.kind === "event-upsert") {
          for (const delId of op.deletedIds) {
            eventMap.delete(delId);
          }
          for (const ev of op.events) {
            if (ev.deletedAt !== null || ev.status === "cancelled") {
              eventMap.delete(ev.id);
              continue;
            }
            const liveCal = calendarMap.get(ev.subCalendarId);
            const liveAcc = accountMap.get(ev.accountId);
            if (!liveCal || !liveAcc) {
              continue;
            }
            const liveCaps = getCalendarAccessCapabilities(liveCal.accessRole);
            if (!liveCaps.canReadFreeBusy) {
              continue;
            }
            const priorRole = op.sourceAccessRoleByCalendarId.get(ev.subCalendarId);
            if (
              priorRole !== undefined &&
              (didLoseCachedEventVisibility(priorRole, liveCal.accessRole) ||
                didLoseWriteAccess(priorRole, liveCal.accessRole))
            ) {
              // Discard pending optimistic previews whose calendar lost visibility or write access mid-flight.
              continue;
            }
            if (op.isCreate) {
              if (!liveCaps.canWriteOrdinary) {
                continue;
              }
              eventMap.set(ev.id, ev);
              continue;
            }

            // Existing event edit/RSVP: apply overlay onto live base row only if it was not purged/deleted.
            const liveBase = eventMap.get(ev.id);
            if (!liveBase) {
              continue;
            }
            if (!op.patchOverlay) {
              eventMap.set(ev.id, ev);
              continue;
            }
            const ov = op.patchOverlay;
            const isTargetCopy = !ov.targetEventId || ev.id === ov.targetEventId;
            const redactDetails =
              !liveCaps.canReadOrdinaryDetails ||
              (!isTargetCopy &&
                (!liveCaps.canReadPrivateDetails || liveBase.title === "(No title)"));

            let nextAttendees = liveBase.attendees;
            if (!redactDetails) {
              if (ov.rsvp) {
                const targetIdx = resolveSingleRsvpParticipantIndex(
                  liveBase.attendees,
                  ov.rsvp.accountEmailLower,
                  ov.rsvp.googleCalendarIdLower,
                );
                if (targetIdx !== -1) {
                  nextAttendees = liveBase.attendees.map((att, idx) =>
                    idx === targetIdx
                      ? { ...att, responseStatus: ov.rsvp!.responseStatus }
                      : att,
                  );
                }
              } else if (ov.editedAttendees && isTargetCopy) {
                nextAttendees = buildOptimisticEditedAttendees(
                  liveBase,
                  ov.editedAttendees.emails,
                  ov.editedAttendees.metaByEmail,
                );
              }
            }

            eventMap.set(ev.id, {
              ...liveBase,
              title: redactDetails
                ? liveBase.title
                : ov.title !== undefined
                  ? ov.title
                  : liveBase.title,
              startIso: ov.startIso ?? liveBase.startIso,
              endIso: ov.endIso ?? liveBase.endIso,
              isAllDay: ov.isAllDay !== undefined ? ov.isAllDay : liveBase.isAllDay,
              location: redactDetails
                ? liveBase.location
                : ov.location !== undefined
                  ? ov.location
                  : liveBase.location,
              description: redactDetails
                ? liveBase.description
                : ov.description !== undefined
                  ? ov.description
                  : liveBase.description,
              conferenceUrl: redactDetails
                ? liveBase.conferenceUrl
                : ov.conferenceUrl !== undefined
                  ? ov.conferenceUrl
                  : liveBase.conferenceUrl,
              selfResponseStatus: ov.rsvp
                ? ov.rsvp.responseStatus
                : liveBase.selfResponseStatus,
              attendees: nextAttendees,
              updatedAt: ov.updatedAt,
            });
          }
        } else if (op.kind === "event-delete") {
          for (const id of op.eventIds) {
            eventMap.delete(id);
          }
        }
      }

      const orderedAccounts = sortAccountsDeterministically(accountMap.values());
      const orderedCalendars = sortCalendarsDeterministically(calendarMap.values());
      const readableCalendars = orderedCalendars.filter(
        (c) => getCalendarAccessCapabilities(c.accessRole).canReadFreeBusy,
      );
      const orderedEvents = sortEventsDeterministically(eventMap.values());
      const effectiveSolo = resolveSoloAccountId(orderedAccounts, this.soloAccountId);
      this.soloAccountId = effectiveSolo;

      const merged = mergeCrossAccountEvents({
        accounts: orderedAccounts,
        calendars: readableCalendars,
        events: orderedEvents,
        soloAccountId: effectiveSolo,
      });

      this.cachedAccounts = orderedAccounts;
      this.cachedCalendars = orderedCalendars;
      this.cachedEvents = orderedEvents;
      this.cachedMergedEvents = merged;
      this.cachedMergedRev = this.dataRev;
    }

    const horizonKey = `${this.viewMode}::${this.nDays}::${this.anchorDateKey}::${this.todayKey}::${this.timeZone}`;
    if (horizonKey !== this.cachedHorizonKey) {
      this.cachedHorizon = buildDateRange({
        mode: this.viewMode,
        nDays: this.nDays,
        anchorDate: this.anchorDateKey,
        timeZone: this.timeZone,
        todayKey: this.todayKey,
      });
      this.cachedHorizonKey = horizonKey;
    }

    const defaultWriteAccountId = this.computeDefaultWritableAccountId(
      this.cachedAccounts,
      this.cachedCalendars,
      this.soloAccountId,
    );
    // When Solo mode is active, Quick Create must write strictly to the Soloed account
    // (or disable creation if the Soloed account is read-only or disabled) rather than
    // silently writing an appointment into a different hidden account.
    const quickCreateWriteAccountId =
      this.soloAccountId !== null
        ? defaultWriteAccountId === this.soloAccountId
          ? this.soloAccountId
          : null
        : defaultWriteAccountId;

    const displayTimeZones = normalizeTimeZones(
      [this.timeZone, ...this.secondaryTimeZones],
      this.timeZone,
    );

    let syncedWindowStartMs: number | null = null;
    let syncedWindowEndMs: number | null = null;
    let isHorizonOutsideSyncWindow = false;
    if (this.connection.activeTarget?.mode === "standalone") {
      const visibleReadableCals = getVisibleSubCalendars(
        this.cachedAccounts,
        this.cachedCalendars,
        this.soloAccountId,
      ).filter((c) => getCalendarAccessCapabilities(c.accessRole).canReadFreeBusy);

      if (visibleReadableCals.length > 0) {
        const cursorByCalId = new Map(
          this.connection.syncCursors.map((cur) => [cur.subCalendarId, cur]),
        );
        let maxMinMs = -Infinity;
        let minMaxMs = Infinity;
        let allHaveBounds = true;

        for (const cal of visibleReadableCals) {
          const cur = cursorByCalId.get(cal.id);
          const minMs = cur?.windowMin ? Date.parse(cur.windowMin) : Number.NaN;
          const maxMs = cur?.windowMax ? Date.parse(cur.windowMax) : Number.NaN;
          if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs <= minMs) {
            allHaveBounds = false;
            break;
          }
          maxMinMs = Math.max(maxMinMs, minMs);
          minMaxMs = Math.min(minMaxMs, maxMs);
        }

        if (allHaveBounds && minMaxMs > maxMinMs) {
          syncedWindowStartMs = maxMinMs;
          syncedWindowEndMs = minMaxMs;
          isHorizonOutsideSyncWindow =
            this.cachedHorizon.rangeStartMs < maxMinMs ||
            this.cachedHorizon.rangeEndMs > minMaxMs;
        } else {
          syncedWindowStartMs = 0;
          syncedWindowEndMs = 0;
          isHorizonOutsideSyncWindow = true;
        }
      } else {
        const win = computeStandaloneSyncWindow(new Date(this.nowMs));
        syncedWindowStartMs = win.windowMinMs;
        syncedWindowEndMs = win.windowMaxMs;
        isHorizonOutsideSyncWindow =
          this.cachedHorizon.rangeStartMs < win.windowMinMs ||
          this.cachedHorizon.rangeEndMs > win.windowMaxMs;
      }
    } else if (this.connection.activeTarget?.mode === "cloud") {
      const visibleReadableCals = getVisibleSubCalendars(
        this.cachedAccounts,
        this.cachedCalendars,
        this.soloAccountId,
      ).filter((c) => getCalendarAccessCapabilities(c.accessRole).canReadFreeBusy);

      if (
        this.connection.cloudCursor !== null &&
        this.connection.invalidatedReason === null &&
        visibleReadableCals.length > 0
      ) {
        const acctById = new Map(this.cachedAccounts.map((a) => [a.id, a]));
        const requiredAccountIds = new Set(
          visibleReadableCals.map((c) => c.accountId),
        );
        let maxMinMs = -Infinity;
        let minMaxMs = Infinity;
        let allAccountsVerified = true;

        for (const acctId of requiredAccountIds) {
          const acct = acctById.get(acctId);
          const acctSyncedMs = acct?.lastSyncedAt
            ? Date.parse(acct.lastSyncedAt)
            : Number.NaN;
          if (
            !acct ||
            Boolean(acct.syncError) ||
            !Number.isFinite(acctSyncedMs)
          ) {
            allAccountsVerified = false;
            break;
          }
          maxMinMs = Math.max(maxMinMs, acctSyncedMs - 89 * 86_400_000);
          minMaxMs = Math.min(minMaxMs, acctSyncedMs + 399 * 86_400_000);
        }

        if (allAccountsVerified && minMaxMs > maxMinMs) {
          syncedWindowStartMs = maxMinMs;
          syncedWindowEndMs = minMaxMs;
          isHorizonOutsideSyncWindow =
            this.cachedHorizon.rangeStartMs < maxMinMs ||
            this.cachedHorizon.rangeEndMs > minMaxMs;
        } else {
          syncedWindowStartMs = 0;
          syncedWindowEndMs = 0;
          isHorizonOutsideSyncWindow = true;
        }
      } else {
        syncedWindowStartMs = 0;
        syncedWindowEndMs = 0;
        isHorizonOutsideSyncWindow = true;
      }
    }

    this.snapshot = {
      connection: this.connection,
      accounts: this.cachedAccounts,
      calendars: this.cachedCalendars,
      events: this.cachedEvents,
      mergedEvents: this.cachedMergedEvents,
      soloAccountId: this.soloAccountId,
      defaultWriteAccountId,
      quickCreateWriteAccountId,
      isSyncing: this.isSyncing,
      pendingMutationCount: this.pendingOps.length,
      inFlightEventIds: this.snapshotInFlightEventIds,
      inFlightSeriesKeys: this.snapshotInFlightSeriesKeys,
      syncError: this.syncError,
      bootError: this.bootError,
      timeZone: this.timeZone,
      viewMode: this.viewMode,
      nDays: this.nDays,
      timezoneGutterOpen: this.timezoneGutterOpen,
      displayTimeZones,
      isHorizonOutsideSyncWindow,
      syncedWindowStartMs,
      syncedWindowEndMs,
      nowMs: this.nowMs,
      todayKey: this.todayKey,
      anchorDateKey: this.anchorDateKey,
      activeHorizon: this.cachedHorizon,
    };
  }

  private computeDefaultWritableAccountId(
    accounts: readonly AccountRecord[],
    calendars: readonly SubCalendarRecord[],
    soloAccountId: string | null,
  ): string | null {
    const writableAccountIds = new Set<string>();
    for (const cal of calendars) {
      if (getCalendarAccessCapabilities(cal.accessRole).canWriteOrdinary) {
        writableAccountIds.add(cal.accountId);
      }
    }
    if (writableAccountIds.size === 0) {
      return null;
    }
    const enabledWritable = accounts.filter(
      (a) => a.enabled && writableAccountIds.has(a.id),
    );
    if (enabledWritable.length === 0) {
      return null;
    }
    const effectiveSoloWritable =
      soloAccountId && enabledWritable.some((a) => a.id === soloAccountId)
        ? soloAccountId
        : null;
    return resolveDefaultWriteAccountId({
      soloAccountId: effectiveSoloWritable,
      manualAccountId: this.manualWriteAccountId,
      visibleAccounts: enabledWritable,
      orderedAccounts: enabledWritable,
    });
  }

  private publish(dataChanged = false): void {
    if (dataChanged) {
      this.dataRev += 1;
    }
    this.recomputeSnapshot(dataChanged);
    this.notify();
  }

  private handleControllerStateUpdate(nextConn: ConnectionControllerState): void {
    const epochChanged = nextConn.connectionEpoch !== this.lastSeenConnectionEpoch;
    const invalidated = nextConn.invalidatedReason !== null || nextConn.activeTarget === null;

    this.connection = nextConn;
    this.viewMode = nextConn.viewMode;
    this.nDays = nextConn.nDays;
    this.timezoneGutterOpen = nextConn.timezoneGutterOpen;
    this.secondaryTimeZones = [...nextConn.secondaryTimeZones];
    if (epochChanged) {
      this.lastSeenConnectionEpoch = nextConn.connectionEpoch;
      this.soloAccountId = null;
      this.manualWriteAccountId = null;
      this.syncError = null;
      this.pendingOps = [];
      this.inFlightEventIds.clear();
      this.inFlightSeriesKeys.clear();
      this.snapshotInFlightEventIds = new Set();
      this.snapshotInFlightSeriesKeys = new Set();
      this.unresolvedCreateIdempotencyKeys.clear();
    } else if (invalidated && this.pendingOps.length > 0) {
      this.pendingOps = [];
      this.inFlightEventIds.clear();
      this.inFlightSeriesKeys.clear();
      this.snapshotInFlightEventIds = new Set();
      this.snapshotInFlightSeriesKeys = new Set();
      this.unresolvedCreateIdempotencyKeys.clear();
    } else if (invalidated) {
      this.unresolvedCreateIdempotencyKeys.clear();
    }

    this.publish(true);

    if (
      this.autoSyncOnReady &&
      canAutoSyncConnection(nextConn) &&
      nextConn.activeTarget !== null &&
      this.autoSyncedEpoch !== nextConn.connectionEpoch
    ) {
      this.autoSyncedEpoch = nextConn.connectionEpoch;
      void this.syncNow({
        triggerProviderSync: nextConn.activeTarget.mode === "standalone",
      }).catch(() => {});
    }
  }

  private scheduleNextMidnightRollover(): void {
    if (this.midnightTimer !== null) {
      this.timerAdapter.clearTimeout(this.midnightTimer);
      this.midnightTimer = null;
    }
    if (!this.started) {
      return;
    }
    const nextDateKey = addDaysToDateKey(this.todayKey, 1);
    const nextMidnightMs = zonedDayStartMs(nextDateKey, this.timeZone);
    const delayMs = Math.max(250, nextMidnightMs - this.nowMs + 50);
    this.midnightTimer = this.timerAdapter.setTimeout(() => {
      this.midnightTimer = null;
      this.evaluateClockAndMidnightRollover();
    }, delayMs);
  }

  evaluateClockAndMidnightRollover(options?: { refreshTimeZone?: boolean }): boolean {
    const nextTz = options?.refreshTimeZone ? this.resolveTimeZoneFn() : this.timeZone;
    const nextNowMs = this.nowMsFn();
    const nextTodayKey = formatDateKeyInTimeZone(new Date(nextNowMs), nextTz);
    const prevTodayKey = this.todayKey;
    const tzChanged = nextTz !== this.timeZone;
    const dayRolled = nextTodayKey !== prevTodayKey;

    this.timeZone = nextTz;
    this.nowMs = nextNowMs;
    const overlayOpen = Boolean(this.hasActiveOverlay?.());

    if (dayRolled) {
      const wouldAdvance =
        this.anchorDateKey === prevTodayKey ||
        shouldAdvanceHorizonOnDayRollover({
          prevTodayKey,
          nextTodayKey,
          activeRange: this.cachedHorizon,
          hasActiveOverlay: false,
        });
      this.todayKey = nextTodayKey;
      if (wouldAdvance) {
        if (!overlayOpen) {
          this.anchorDateKey = nextTodayKey;
          this.deferredRolloverFromAnchorKey = null;
        } else if (this.deferredRolloverFromAnchorKey === null) {
          this.deferredRolloverFromAnchorKey = this.anchorDateKey;
        }
      }
    } else if (!overlayOpen && this.deferredRolloverFromAnchorKey !== null) {
      if (this.anchorDateKey === this.deferredRolloverFromAnchorKey) {
        this.anchorDateKey = this.todayKey;
      }
      this.deferredRolloverFromAnchorKey = null;
    }

    if (dayRolled || tzChanged) {
      this.scheduleNextMidnightRollover();
    } else if (this.started && this.midnightTimer === null) {
      this.scheduleNextMidnightRollover();
    }

    this.publish(false);
    return dayRolled;
  }

  async start(): Promise<void> {
    if (!this.started) {
      this.started = true;
      this.unsubscribeController = this.controller.subscribe((next) => {
        this.handleControllerStateUpdate(next);
      });

      const appState = this.appStateAdapter;
      if (appState) {
        this.appStateSub = appState.addEventListener("change", (nextState: string) => {
          if (nextState === "active") {
            this.handleAppForeground();
          }
        });
      }

      this.clockInterval = this.timerAdapter.setInterval(() => {
        this.evaluateClockAndMidnightRollover();
      }, 30_000);
      this.scheduleNextMidnightRollover();
    }

    if (!this.controller.getState().ready) {
      try {
        await this.controller.initialize();
      } catch (err) {
        this.bootError =
          err instanceof Error ? err.message : "Failed initializing local database.";
        this.publish(false);
      }
    } else {
      this.handleControllerStateUpdate(this.controller.getState());
    }
  }

  handleAppForeground(): void {
    this.evaluateClockAndMidnightRollover({ refreshTimeZone: true });
    if (
      this.interactiveAuthInFlight === 0 &&
      canAutoSyncConnection(this.connection) &&
      this.connection.activeTarget !== null
    ) {
      void this.syncNow({
        triggerProviderSync: this.connection.activeTarget.mode === "standalone",
      }).catch(() => {});
    }
  }

  stop(): void {
    this.started = false;
    this.unsubscribeController?.();
    this.unsubscribeController = null;
    this.appStateSub?.remove();
    this.appStateSub = null;
    if (this.clockInterval !== null) {
      this.timerAdapter.clearInterval(this.clockInterval);
      this.clockInterval = null;
    }
    if (this.midnightTimer !== null) {
      this.timerAdapter.clearTimeout(this.midnightTimer);
      this.midnightTimer = null;
    }
  }

  setSoloAccountId(accountId: string | null): void {
    this.soloAccountId = resolveSoloAccountId(this.cachedAccounts, accountId);
    this.publish(true);
  }

  toggleSoloAccount(accountId: string): void {
    this.soloAccountId = computeSoloAccountTransition(
      this.cachedAccounts,
      this.soloAccountId,
      accountId,
    );
    this.publish(true);
  }

  async toggleAccountVisibility(accountId: string): Promise<void> {
    const plan = computeToggleAccountTransition(
      this.cachedAccounts,
      this.soloAccountId,
      accountId,
    );
    const soloChanged = this.soloAccountId !== plan.nextSoloAccountId;
    this.soloAccountId = plan.nextSoloAccountId;
    if (soloChanged || plan.patches.length === 0) {
      this.publish(true);
    }
    if (plan.patches.length > 0) {
      await Promise.all(
        plan.patches.map((directive) =>
          this.patchAccount(directive.accountId, directive.patch),
        ),
      );
    }
  }

  async showAllAccounts(): Promise<void> {
    const plan = computeShowAllTransition(this.cachedAccounts);
    const soloChanged = this.soloAccountId !== plan.nextSoloAccountId;
    this.soloAccountId = plan.nextSoloAccountId;
    if (soloChanged || plan.patches.length === 0) {
      this.publish(true);
    }
    if (plan.patches.length > 0) {
      await Promise.allSettled(
        plan.patches.map((directive) =>
          this.patchAccount(directive.accountId, directive.patch),
        ),
      );
    }
  }

  setManualWriteAccountId(accountId: string | null): void {
    this.manualWriteAccountId = accountId;
    this.publish(false);
  }

  setViewMode(mode: CalendarViewMode, nextNDays?: number): Promise<void> {
    const safeMode = isValidCalendarViewMode(mode) ? mode : DEFAULT_MOBILE_VIEW_MODE;
    const safeNDays =
      nextNDays !== undefined ? clampNDays(nextNDays) : this.nDays;
    this.viewMode = safeMode;
    this.nDays = safeNDays;
    this.publish(false);
    return this.controller
      .setViewModePreferences({ viewMode: safeMode, nDays: safeNDays })
      .catch((err) => {
        this.syncError =
          err instanceof Error ? err.message : "Failed saving view preference.";
        this.publish(false);
      });
  }

  setNDays(nextNDays: number): Promise<void> {
    return this.setViewMode("nday", nextNDays);
  }

  stepHorizon(direction: -1 | 1): void {
    this.deferredRolloverFromAnchorKey = null;
    this.anchorDateKey = stepAnchorDateKey(
      this.anchorDateKey,
      this.viewMode,
      direction,
      this.nDays,
    );
    this.publish(false);
  }

  setTimezoneGutterOpen(open: boolean): Promise<void> {
    let nextSecondaries = [...this.secondaryTimeZones];
    if (open) {
      const normalized = normalizeTimeZones(
        [this.timeZone, ...nextSecondaries],
        this.timeZone,
      );
      if (normalized.length <= 1) {
        const fallbackSecondary =
          this.timeZone === "America/New_York"
            ? "America/Los_Angeles"
            : "America/New_York";
        nextSecondaries = [fallbackSecondary];
      } else {
        nextSecondaries = normalized.slice(1);
      }
    }
    this.timezoneGutterOpen = open;
    this.secondaryTimeZones = nextSecondaries;
    this.publish(false);
    return this.controller
      .setTimezonePreferences({
        timezoneGutterOpen: open,
        secondaryTimeZones: nextSecondaries,
        primaryTimeZone: this.timeZone,
      })
      .catch((err) => {
        this.syncError =
          err instanceof Error ? err.message : "Failed saving timezone preference.";
        this.publish(false);
      });
  }

  toggleTimezoneGutter(): Promise<void> {
    return this.setTimezoneGutterOpen(!this.timezoneGutterOpen);
  }

  private commitDisplayTimeZones(nextZones: readonly string[]): Promise<void> {
    const normalized = normalizeTimeZones(nextZones, this.timeZone);
    const secondaries = normalized.filter((tz) => tz !== this.timeZone).slice(0, 4);
    this.secondaryTimeZones = secondaries;
    this.publish(false);
    return this.controller
      .setTimezonePreferences({
        timezoneGutterOpen: this.timezoneGutterOpen,
        secondaryTimeZones: secondaries,
        primaryTimeZone: this.timeZone,
      })
      .catch((err) => {
        this.syncError =
          err instanceof Error ? err.message : "Failed saving timezone preference.";
        this.publish(false);
      });
  }

  addDisplayTimeZone(timeZoneToAdd: string): Promise<void> {
    const current = normalizeTimeZones(
      [this.timeZone, ...this.secondaryTimeZones],
      this.timeZone,
    );
    return this.commitDisplayTimeZones(addTimeZone(current, timeZoneToAdd));
  }

  removeDisplayTimeZone(timeZoneToRemove: string): Promise<void> {
    const current = normalizeTimeZones(
      [this.timeZone, ...this.secondaryTimeZones],
      this.timeZone,
    );
    return this.commitDisplayTimeZones(removeTimeZone(current, timeZoneToRemove));
  }

  toggleDisplayTimeZone(timeZoneToToggle: string): Promise<void> {
    const current = normalizeTimeZones(
      [this.timeZone, ...this.secondaryTimeZones],
      this.timeZone,
    );
    return this.commitDisplayTimeZones(toggleTimeZone(current, timeZoneToToggle));
  }

  setHasActiveOverlay(fn: (() => boolean) | undefined): void {
    this.hasActiveOverlay = fn;
    this.flushDeferredMidnightRollover();
  }

  flushDeferredMidnightRollover(): void {
    if (Boolean(this.hasActiveOverlay?.())) {
      return;
    }
    if (this.deferredRolloverFromAnchorKey !== null) {
      const shouldJump = this.anchorDateKey === this.deferredRolloverFromAnchorKey;
      this.deferredRolloverFromAnchorKey = null;
      if (shouldJump && this.anchorDateKey !== this.todayKey) {
        this.anchorDateKey = this.todayKey;
        this.publish(false);
      }
    }
  }

  setAnchorDateKey(dateKey: string): void {
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateKey.trim())) {
      this.deferredRolloverFromAnchorKey = null;
      this.anchorDateKey = dateKey.trim();
      this.publish(false);
    }
  }

  jumpToToday(): void {
    this.deferredRolloverFromAnchorKey = null;
    this.evaluateClockAndMidnightRollover();
    this.anchorDateKey = this.todayKey;
    this.publish(false);
  }

  async runInteractiveAuth<T>(task: () => Promise<T>): Promise<T> {
    this.interactiveAuthInFlight += 1;
    try {
      const res = await task();
      if (this.controller.getState().activeTarget?.mode === "standalone") {
        void this.syncNow({ triggerProviderSync: true }).catch(() => {});
      }
      return res;
    } finally {
      this.interactiveAuthInFlight = Math.max(0, this.interactiveAuthInFlight - 1);
    }
  }

  async syncNowWithReport(options?: {
    triggerProviderSync?: boolean;
    accountId?: string;
  }): Promise<MobileSyncReport> {
    const triggerProviderSync = options?.triggerProviderSync ?? true;
    if (this.activeSyncPromise) {
      const existing = this.pendingTrailingSyncOptions;
      this.pendingTrailingSyncOptions = {
        triggerProviderSync: Boolean(
          existing?.triggerProviderSync || triggerProviderSync,
        ),
        accountId:
          existing && existing.accountId !== options?.accountId
            ? undefined
            : options?.accountId,
      };
      return this.activeSyncPromise;
    }

    const runLoop = (async (): Promise<MobileSyncReport> => {
      let currentOpts: { triggerProviderSync: boolean; accountId?: string } | null = {
        triggerProviderSync,
        accountId: options?.accountId,
      };
      const accumulatedSynced = new Set<string>();
      let trackedEpoch = this.connection.connectionEpoch;
      let lastError: string | null = null;
      let hadValidScope = false;

      while (currentOpts !== null) {
        const stepOpts = currentOpts;
        this.pendingTrailingSyncOptions = null;
        const pass = await this.executeSingleSyncPass(stepOpts);
        if (pass.epoch !== trackedEpoch) {
          accumulatedSynced.clear();
          trackedEpoch = pass.epoch;
        }
        if (pass.hadScope) {
          hadValidScope = true;
        }
        for (const failedId of pass.failedIds) {
          accumulatedSynced.delete(failedId);
        }
        for (const okId of pass.syncedIds) {
          accumulatedSynced.add(okId);
        }
        lastError = pass.error;
        currentOpts = this.pendingTrailingSyncOptions;
      }

      const activeOk =
        hadValidScope &&
        lastError === null &&
        this.connection.activeTarget !== null &&
        this.connection.invalidatedReason === null;

      return {
        ok: activeOk,
        syncedAccountIds: activeOk ? accumulatedSynced : new Set<string>(),
        error: lastError,
      };
    })().finally(() => {
      this.activeSyncPromise = null;
    });

    this.activeSyncPromise = runLoop;
    return runLoop;
  }

  async syncNow(options?: {
    triggerProviderSync?: boolean;
    accountId?: string;
  }): Promise<void> {
    await this.syncNowWithReport(options);
  }

  private async executeSingleSyncPass(options: {
    triggerProviderSync: boolean;
    accountId?: string;
  }): Promise<{
    hadScope: boolean;
    epoch: number;
    syncedIds: string[];
    failedIds: string[];
    error: string | null;
  }> {
    const scope = this.controller.getActiveScope();
    if (!scope) {
      return {
        hadScope: false,
        epoch: this.connection.connectionEpoch,
        syncedIds: [],
        failedIds: [],
        error: "No active calendar connection.",
      };
    }

    this.isSyncing = true;
    this.syncError = null;
    this.publish(false);

    const syncedIds: string[] = [];
    const failedIds: string[] = [];
    let passError: string | null = null;

    try {
      if (scope.target.mode === "standalone") {
        const getAccessToken = (
          acctId: string,
          tokOpts?: { forceRefresh?: boolean; rejectedAccessToken?: string },
        ) => this.controller.getValidStandaloneAccessToken(acctId, tokOpts);

        const standaloneResults = await syncAllStandaloneAccounts({
          db: scope.db,
          getAccessToken,
          accountId: options.accountId,
          now: new Date(this.nowMsFn()),
          fetchImpl: this.controller.getFetchImpl(),
          generateId: this.generateId,
          waitForInFlight: true,
          onAfterCalendarReconcile: async (acctId) => {
            await recoverPendingSplitJournals(
              {
                db: scope.db,
                getAccessToken,
                fetchImpl: this.controller.getFetchImpl(),
                generateId: this.generateId,
                now: new Date(this.nowMsFn()),
              },
              acctId,
            );
          },
        });
        if (scope.isCurrentConnection()) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          for (const item of standaloneResults) {
            if (item.status === "synced") {
              syncedIds.push(item.accountId);
            } else {
              failedIds.push(item.accountId);
            }
          }
        }
      } else {
        const cloudRes = await this.cloudRepo.syncNow({
          triggerServerSync: options.triggerProviderSync,
          accountId: options.accountId,
        });
        if (scope.isCurrentConnection() && cloudRes.serverSync) {
          for (const item of cloudRes.serverSync.results) {
            if (item.status === "synced") {
              syncedIds.push(item.accountId);
            } else {
              failedIds.push(item.accountId);
            }
          }
        }
      }
    } catch (err) {
      passError = err instanceof Error ? err.message : "Calendar sync failed.";
      if (options.accountId) {
        failedIds.push(options.accountId);
      }
      if (scope.isCurrentConnection()) {
        this.syncError = passError;
      }
    } finally {
      if (scope.isCurrentConnection()) {
        this.isSyncing = false;
        this.publish(false);
      } else if (this.isSyncing) {
        this.isSyncing = false;
        this.publish(false);
      }
    }

    return {
      hadScope: scope.isCurrentConnection(),
      epoch: scope.connectionEpoch,
      syncedIds,
      failedIds,
      error: passError,
    };
  }

  private addPendingOp(op: PendingMobileMutation): () => void {
    this.pendingOps = [...this.pendingOps, op];
    this.publish(true);
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      const filtered = this.pendingOps.filter((item) => item.opId !== op.opId);
      if (filtered.length !== this.pendingOps.length) {
        this.pendingOps = filtered;
        this.publish(true);
      }
    };
  }

  private acquireUiEventLocks(records: readonly CalendarEventRecord[]): () => void {
    const eventIds = records.map((r) => r.id);
    const seriesKeys = collectRecurringSeriesLockKeys(records);

    for (const id of eventIds) {
      if (this.inFlightEventIds.has(id)) {
        throw new WritebackError(
          409,
          "EVENT_IN_FLIGHT",
          "Please wait for the current event update to finish.",
        );
      }
    }
    for (const key of seriesKeys) {
      if (this.inFlightSeriesKeys.has(key)) {
        throw new WritebackError(
          409,
          "SERIES_IN_FLIGHT",
          "Another change for this recurring series is still saving.",
        );
      }
    }

    for (const id of eventIds) this.inFlightEventIds.add(id);
    for (const key of seriesKeys) this.inFlightSeriesKeys.add(key);
    this.snapshotInFlightEventIds = new Set(this.inFlightEventIds);
    this.snapshotInFlightSeriesKeys = new Set(this.inFlightSeriesKeys);
    this.publish(false);

    return () => {
      for (const id of eventIds) this.inFlightEventIds.delete(id);
      for (const key of seriesKeys) this.inFlightSeriesKeys.delete(key);
      this.snapshotInFlightEventIds = new Set(this.inFlightEventIds);
      this.snapshotInFlightSeriesKeys = new Set(this.inFlightSeriesKeys);
      this.publish(false);
    };
  }

  resolveWritableTarget(
    target: MergedCalendarEvent | string,
    options?: { explicitParticipationKey?: string | null },
  ): { record: CalendarEventRecord; calendar: SubCalendarRecord; account: AccountRecord } {
    const accountById = new Map(this.cachedAccounts.map((a) => [a.id, a]));
    const calendarById = new Map(this.cachedCalendars.map((c) => [c.id, c]));
    const eventById = new Map(this.cachedEvents.map((e) => [e.id, e]));

    if (typeof target === "string") {
      const rec = eventById.get(target);
      if (!rec) {
        throw new WritebackError(404, "EVENT_NOT_FOUND", "Event is no longer in local cache.");
      }
      if (rec.id.startsWith("optimistic-")) {
        throw new WritebackError(409, "EVENT_IN_FLIGHT", "Event is still saving.");
      }
      const acc = accountById.get(rec.accountId);
      const cal = calendarById.get(rec.subCalendarId);
      if (!acc || !acc.enabled) {
        throw new WritebackError(403, "ACCOUNT_DISABLED", "Owning calendar account is disabled.");
      }
      if (!cal || !getCalendarAccessCapabilities(cal.accessRole).canWriteOrdinary) {
        throw new WritebackError(403, "CALENDAR_READ_ONLY", "This calendar event is read-only.");
      }
      return { record: rec, calendar: cal, account: acc };
    }

    const isWritablePart = (p: MergedAccountParticipation): boolean => {
      const acc = accountById.get(p.accountId);
      if (!acc || !acc.enabled) return false;
      const cal = calendarById.get(p.subCalendarId);
      const role = cal ? cal.accessRole : p.accessRole;
      return getCalendarAccessCapabilities(role).canWriteOrdinary;
    };

    let chosen: MergedAccountParticipation | undefined;
    if (options?.explicitParticipationKey) {
      const pinned = target.participations.find(
        (p) => getParticipationKey(p) === options.explicitParticipationKey,
      );
      if (!pinned) {
        throw new WritebackError(
          404,
          "EVENT_NOT_FOUND",
          "Selected calendar copy is no longer available.",
        );
      }
      if (!isWritablePart(pinned)) {
        throw new WritebackError(403, "CALENDAR_READ_ONLY", "Selected calendar copy is read-only.");
      }
      chosen = pinned;
    } else {
      const writable = target.participations.filter(isWritablePart);
      if (writable.length === 0) {
        throw new WritebackError(403, "CALENDAR_READ_ONLY", "This calendar event is read-only.");
      }
      const orgLower = target.organizerEmail?.trim().toLowerCase() ?? "";
      const orgMatches = orgLower
        ? writable.filter((p) => p.email.trim().toLowerCase() === orgLower)
        : [];
      chosen =
        orgMatches.find((p) => p.eventId === target.primaryEventId) ??
        orgMatches[0] ??
        writable.find((p) => p.eventId === target.primaryEventId) ??
        writable[0];
    }

    if (chosen.eventId.startsWith("optimistic-")) {
      throw new WritebackError(409, "EVENT_IN_FLIGHT", "Event is still saving.");
    }
    const record = eventById.get(chosen.eventId);
    const account = accountById.get(chosen.accountId);
    const calendar = calendarById.get(chosen.subCalendarId);
    if (!record || !account || !calendar) {
      throw new WritebackError(404, "EVENT_NOT_FOUND", "Selected calendar copy is missing.");
    }
    return { record, calendar, account };
  }

  resolveRsvpTarget(
    target: MergedCalendarEvent | string,
    options?: { accountId?: string; explicitParticipationKey?: string | null },
  ): { record: CalendarEventRecord; account: AccountRecord; calendar: SubCalendarRecord } {
    const accountById = new Map(this.cachedAccounts.map((a) => [a.id, a]));
    const calendarById = new Map(this.cachedCalendars.map((c) => [c.id, c]));
    const eventById = new Map(this.cachedEvents.map((e) => [e.id, e]));

    if (typeof target === "string") {
      const resolved = this.resolveWritableTarget(target);
      if (options?.accountId && resolved.account.id !== options.accountId) {
        throw new WritebackError(400, "ACCOUNT_MISMATCH", "Event belongs to a different account.");
      }
      if (
        resolveSingleRsvpParticipantIndex(
          resolved.record.attendees,
          resolved.account.email,
          resolved.calendar.googleCalendarId,
        ) === -1
      ) {
        throw new WritebackError(
          400,
          "NOT_AN_ATTENDEE",
          "Cannot RSVP because this calendar account is not a participant on the event.",
        );
      }
      return {
        record: resolved.record,
        account: resolved.account,
        calendar: resolved.calendar,
      };
    }

    const candidates = target.participations.filter((p) => {
      if (
        options?.explicitParticipationKey &&
        getParticipationKey(p) !== options.explicitParticipationKey
      ) {
        return false;
      }
      if (options?.accountId && p.accountId !== options.accountId) {
        return false;
      }
      if (p.eventId.startsWith("optimistic-")) {
        return false;
      }
      const acc = accountById.get(p.accountId);
      const cal = calendarById.get(p.subCalendarId);
      if (!acc || !acc.enabled || !cal) return false;
      if (!getCalendarAccessCapabilities(cal.accessRole).canWriteOrdinary) return false;
      const rec = eventById.get(p.eventId);
      if (!rec || rec.id.startsWith("optimistic-")) return false;
      return (
        resolveSingleRsvpParticipantIndex(
          rec.attendees,
          acc.email,
          cal.googleCalendarId,
        ) !== -1
      );
    });

    if (options?.explicitParticipationKey && candidates.length === 0) {
      throw new WritebackError(
        403,
        "NOT_AN_ATTENDEE",
        "Selected calendar copy cannot RSVP to this event.",
      );
    }

    const chosen =
      candidates.find((p) => p.eventId === target.primaryEventId) ?? candidates[0];
    if (!chosen) {
      throw new WritebackError(
        400,
        "NOT_AN_ATTENDEE",
        "No enabled writable attendee participation found for RSVP.",
      );
    }

    const record = eventById.get(chosen.eventId);
    const account = accountById.get(chosen.accountId);
    const calendar = calendarById.get(chosen.subCalendarId);
    if (!record || !account || !calendar) {
      throw new WritebackError(404, "EVENT_NOT_FOUND", "Target event copy is no longer cached.");
    }
    return { record, account, calendar };
  }

  async createEvent(
    request: CreateEventRequest,
    options?: {
      idempotencyKey?: string;
      previousRequestFingerprint?: string | null;
    },
  ): Promise<CalendarEventRecord> {
    const scope = this.controller.getActiveScope();
    if (!scope) {
      throw new Error("No active calendar connection.");
    }

    if (this.soloAccountId !== null && request.accountId !== this.soloAccountId) {
      throw new WritebackError(
        403,
        "SOLO_ACCOUNT_MISMATCH",
        "Cannot create an event on a hidden account while Solo mode is active.",
      );
    }

    const account = this.cachedAccounts.find((a) => a.id === request.accountId);
    if (!account || !account.enabled) {
      throw new WritebackError(
        403,
        "ACCOUNT_DISABLED",
        "Select an enabled calendar account before creating an event.",
      );
    }

    const targetCalendar = request.subCalendarId
      ? this.cachedCalendars.find(
          (c) => c.id === request.subCalendarId && c.accountId === request.accountId,
        )
      : (this.cachedCalendars.find(
          (c) =>
            c.accountId === request.accountId &&
            c.primary &&
            getCalendarAccessCapabilities(c.accessRole).canWriteOrdinary,
        ) ??
        this.cachedCalendars.find(
          (c) =>
            c.accountId === request.accountId &&
            getCalendarAccessCapabilities(c.accessRole).canWriteOrdinary,
        ));

    if (
      !targetCalendar ||
      !getCalendarAccessCapabilities(targetCalendar.accessRole).canWriteOrdinary
    ) {
      throw new WritebackError(
        403,
        "CALENDAR_READ_ONLY",
        "No writable calendar is available on the selected account.",
      );
    }

    const opId = `op-${this.nextOpSeq++}`;
    const explicitKey = options?.idempotencyKey?.trim() || null;
    const createAttemptSignature = buildCanonicalCreateAttemptSignature(
      account.id,
      targetCalendar.id,
      request,
      targetCalendar.timeZone,
    );
    const idempotencyKey =
      explicitKey ??
      this.unresolvedCreateIdempotencyKeys.get(createAttemptSignature) ??
      createClientIdempotencyKey();
    if (!explicitKey) {
      this.unresolvedCreateIdempotencyKeys.set(createAttemptSignature, idempotencyKey);
    }
    const nowIso = new Date(this.nowMsFn()).toISOString();
    const optimisticId = `optimistic-${generateMobileUuid(this.generateId)}`;
    const optimisticAttendees: AttendeeRecord[] = (request.attendeeEmails ?? []).map((email) => ({
      email: email.trim().toLowerCase(),
      responseStatus: "needsAction",
    }));

    const optimisticRecord: CalendarEventRecord = {
      id: optimisticId,
      accountId: account.id,
      subCalendarId: targetCalendar.id,
      googleEventId: optimisticId,
      iCalUid: null,
      status: "confirmed",
      title: request.title.trim() || "(No title)",
      description: request.description ?? null,
      location: request.location?.trim() || null,
      htmlLink: null,
      conferenceUrl:
        request.videoCallMode === "custom_url" ? (request.customConferenceUrl ?? null) : null,
      startIso: request.startIso,
      endIso: request.endIso,
      isAllDay: Boolean(request.isAllDay),
      timeZone: request.timeZone ?? targetCalendar.timeZone,
      organizerEmail: account.email,
      selfResponseStatus: "accepted",
      attendees: optimisticAttendees,
      recurringEventId: null,
      etag: null,
      deletedAt: null,
      changeSeq: "0",
      updatedAt: nowIso,
    };

    const removeOptimistic = this.addPendingOp({
      opId,
      connectionEpoch: scope.connectionEpoch,
      kind: "event-upsert",
      isCreate: true,
      sourceAccessRoleByCalendarId: new Map([[targetCalendar.id, targetCalendar.accessRole]]),
      events: [optimisticRecord],
      deletedIds: [],
    });

    try {
      this.syncError = null;
      let created: CalendarEventRecord;
      if (scope.target.mode === "standalone") {
        const res = await createStandaloneEvent(
          {
            db: scope.db,
            getAccessToken: (acctId, tokOpts) =>
              this.controller.getValidStandaloneAccessToken(acctId, tokOpts),
            fetchImpl: this.controller.getFetchImpl(),
            generateId: this.generateId,
            now: new Date(this.nowMsFn()),
          },
          { ...request, subCalendarId: targetCalendar.id },
          {
            idempotencyKey,
            previousRequestFingerprint: options?.previousRequestFingerprint ?? null,
          },
        );
        created = res.event;
        if (scope.isCurrentConnection()) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
        }
      } else {
        const res = await this.cloudRepo.createEvent(
          { ...request, subCalendarId: targetCalendar.id },
          {
            idempotencyKey,
          },
        );
        created = res.event;
      }
      if (!explicitKey) {
        this.unresolvedCreateIdempotencyKeys.delete(createAttemptSignature);
      }
      removeOptimistic();
      return created;
    } catch (err) {
      if (
        !explicitKey &&
        err instanceof WritebackError &&
        (err.status === 400 || err.status === 403 || err.status === 404)
      ) {
        this.unresolvedCreateIdempotencyKeys.delete(createAttemptSignature);
      }
      removeOptimistic();
      if (scope.isCurrentConnection()) {
        this.syncError = err instanceof Error ? err.message : "Failed creating event.";
        this.publish(false);
      }
      throw err;
    }
  }

  async updateEvent(
    target: MergedCalendarEvent | string,
    patch: UpdateEventRequest,
    options?: {
      explicitParticipationKey?: string | null;
      idempotencyKey?: string;
      expectedEtag?: string | null;
      expectedChangeSeq?: string | null;
      attendeeMetaByEmail?: Readonly<Record<string, EditAttendeeMeta>>;
    },
  ): Promise<{
    event: CalendarEventRecord | null;
    updatedEvents: CalendarEventRecord[];
    deletedEventIds: string[];
  }> {
    const scope = this.controller.getActiveScope();
    if (!scope) {
      throw new Error("No active calendar connection.");
    }

    const { record } = this.resolveWritableTarget(target, {
      explicitParticipationKey: options?.explicitParticipationKey,
    });
    if (
      (options?.expectedEtag !== undefined && record.etag !== options.expectedEtag) ||
      (options?.expectedChangeSeq !== undefined &&
        record.changeSeq !== options.expectedChangeSeq)
    ) {
      throw new WritebackError(
        409,
        "STALE_EDIT_BASE",
        "This event was updated in the background. Reload latest details before saving.",
        { currentEvent: record },
      );
    }

    const siblings =
      patch.scope === "following"
        ? []
        : findVerifiedSiblingEventRecords({
            targetRecord: record,
            events: this.cachedEvents,
            calendars: this.cachedCalendars,
            accounts: this.cachedAccounts,
          });
    const affectedRecords = [record, ...siblings.map((s) => s.record)];

    if (
      record.recurringEventId &&
      (patch.startIso !== undefined ||
        patch.endIso !== undefined ||
        patch.isAllDay !== undefined)
    ) {
      const collides = hasRecurringDestinationCollision({
        movingRecords: affectedRecords,
        nextStartIso: patch.startIso ?? record.startIso,
        nextIsAllDay: patch.isAllDay ?? record.isAllDay,
        events: this.cachedEvents,
        scope: patch.scope ?? "single",
        calendars: this.cachedCalendars,
      });
      if (collides) {
        throw new WritebackError(
          409,
          "RECURRING_COLLISION",
          "Another occurrence of this recurring series already exists on that date.",
        );
      }
    }

    const releaseLocks = this.acquireUiEventLocks(affectedRecords);

    const opId = `op-${this.nextOpSeq++}`;
    const idempotencyKey = options?.idempotencyKey?.trim() || createClientIdempotencyKey();
    const nowIso = new Date(this.nowMsFn()).toISOString();

    const targetCalendar = this.cachedCalendars.find((c) => c.id === record.subCalendarId);
    const sourceRoleMap = new Map<string, string>();
    if (targetCalendar) {
      sourceRoleMap.set(targetCalendar.id, targetCalendar.accessRole);
    }
    for (const s of siblings) {
      sourceRoleMap.set(s.record.subCalendarId, s.accessRole);
    }

    const patchOverlay: PendingEventPatchOverlay = {
      targetEventId: record.id,
      ...(patch.title !== undefined ? { title: patch.title.trim() } : {}),
      ...(patch.startIso !== undefined ? { startIso: patch.startIso } : {}),
      ...(patch.endIso !== undefined ? { endIso: patch.endIso } : {}),
      ...(patch.isAllDay !== undefined ? { isAllDay: patch.isAllDay } : {}),
      ...(patch.location !== undefined ? { location: patch.location.trim() || null } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.videoCallMode === "none"
        ? { conferenceUrl: null }
        : patch.videoCallMode === "custom_url"
          ? { conferenceUrl: patch.customConferenceUrl?.trim() || null }
          : {}),
      ...(patch.attendeeEmails !== undefined
        ? {
            editedAttendees: {
              emails: patch.attendeeEmails,
              metaByEmail: options?.attendeeMetaByEmail,
            },
          }
        : {}),
      updatedAt: nowIso,
    };

    const removeOptimistic = this.addPendingOp({
      opId,
      connectionEpoch: scope.connectionEpoch,
      kind: "event-upsert",
      isCreate: false,
      sourceAccessRoleByCalendarId: sourceRoleMap,
      patchOverlay,
      events: affectedRecords,
      deletedIds: [],
    });

    try {
      this.syncError = null;
      let result: {
        event: CalendarEventRecord | null;
        updatedEvents: CalendarEventRecord[];
        deletedEventIds: string[];
      };

      if (scope.target.mode === "standalone") {
        const res = await updateStandaloneEvent(
          {
            db: scope.db,
            getAccessToken: (acctId, tokOpts) =>
              this.controller.getValidStandaloneAccessToken(acctId, tokOpts),
            fetchImpl: this.controller.getFetchImpl(),
            generateId: this.generateId,
            now: new Date(this.nowMsFn()),
          },
          record.id,
          patch,
          {
            expectedEtag: record.etag,
            idempotencyKey,
          },
        );
        result = res;
        if (scope.isCurrentConnection()) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
        }
      } else {
        result = await this.cloudRepo.updateEvent(record.id, patch, {
          expectedEtag: record.etag,
          idempotencyKey,
        });
      }

      removeOptimistic();
      return result;
    } catch (err) {
      removeOptimistic();
      if (scope.isCurrentConnection()) {
        if (scope.target.mode === "standalone") {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch).catch(() => {});
        }
        this.syncError = err instanceof Error ? err.message : "Failed updating event.";
        this.publish(false);
      }
      throw err;
    } finally {
      releaseLocks();
    }
  }

  async moveEvent(
    target: MergedCalendarEvent | string,
    nextStartIso: string,
    nextEndIso: string,
    options?: {
      explicitParticipationKey?: string | null;
      scope?: "single" | "following";
      idempotencyKey?: string;
    },
  ): Promise<{
    event: CalendarEventRecord | null;
    updatedEvents: CalendarEventRecord[];
    deletedEventIds: string[];
  }> {
    const { record } = this.resolveWritableTarget(target, {
      explicitParticipationKey: options?.explicitParticipationKey,
    });
    if (record.isAllDay) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nextStartIso) || !/^\d{4}-\d{2}-\d{2}$/.test(nextEndIso)) {
        throw new WritebackError(
          400,
          "INVALID_ALL_DAY_MOVE",
          "All-day events must move to YYYY-MM-DD calendar date bounds.",
        );
      }
    } else {
      const sMs = Date.parse(nextStartIso);
      const eMs = Date.parse(nextEndIso);
      if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || eMs <= sMs) {
        throw new WritebackError(
          400,
          "INVALID_TIME_RANGE",
          "Moved timed event endIso must be strictly after startIso.",
        );
      }
    }

    return this.updateEvent(
      record.id,
      {
        startIso: nextStartIso,
        endIso: nextEndIso,
        ...(record.recurringEventId ? { scope: options?.scope ?? "single" } : {}),
      },
      options,
    );
  }

  async moveTimedEventByMinutes(
    target: MergedCalendarEvent | string,
    deltaMinutes: number,
    options?: { explicitParticipationKey?: string | null },
  ): Promise<CalendarEventRecord | null> {
    const { record } = this.resolveWritableTarget(target, options);
    if (record.isAllDay) {
      throw new WritebackError(
        400,
        "INVALID_ALL_DAY_MOVE",
        "All-day events cannot be shifted by minutes.",
      );
    }
    const startMs = Date.parse(record.startIso);
    const endMs = Date.parse(record.endIso);
    const durationMs = Math.max(60_000, endMs - startMs);
    const nextStartMs = startMs + deltaMinutes * 60_000;
    const nextStartIso = new Date(nextStartMs).toISOString();
    const nextEndIso = new Date(nextStartMs + durationMs).toISOString();
    const res = await this.moveEvent(record.id, nextStartIso, nextEndIso, options);
    return res.event;
  }

  async deleteEvent(
    target: MergedCalendarEvent | string,
    options?: {
      scope?: "single" | "following";
      explicitParticipationKey?: string | null;
      expectedEtag?: string | null;
      expectedChangeSeq?: string | null;
    },
  ): Promise<{ deletedEventIds: string[]; changeSeq: string }> {
    const scope = this.controller.getActiveScope();
    if (!scope) {
      throw new Error("No active calendar connection.");
    }

    const deleteScope = options?.scope ?? "single";
    const { record, calendar } = this.resolveWritableTarget(target, {
      explicitParticipationKey: options?.explicitParticipationKey,
    });
    if (
      (options?.expectedEtag !== undefined && record.etag !== options.expectedEtag) ||
      (options?.expectedChangeSeq !== undefined &&
        record.changeSeq !== options.expectedChangeSeq)
    ) {
      throw new WritebackError(
        409,
        "STALE_EDIT_BASE",
        "This event was updated in the background. Refresh details before deleting.",
        { currentEvent: record },
      );
    }

    const affectedRecords: CalendarEventRecord[] = [record];
    if (deleteScope === "following" && record.recurringEventId) {
      const targetOrigMs = parseOriginalStartMsFromGoogleInstanceId(
        record.googleEventId,
        calendar.timeZone,
      );
      if (targetOrigMs !== null) {
        for (const ev of this.cachedEvents) {
          if (
            ev.id !== record.id &&
            ev.subCalendarId === record.subCalendarId &&
            ev.recurringEventId === record.recurringEventId
          ) {
            const evOrigMs = parseOriginalStartMsFromGoogleInstanceId(
              ev.googleEventId,
              calendar.timeZone,
            );
            if (evOrigMs !== null && evOrigMs >= targetOrigMs) {
              affectedRecords.push(ev);
            }
          }
        }
      }
    } else {
      const siblings = findVerifiedSiblingEventRecords({
        targetRecord: record,
        events: this.cachedEvents,
        calendars: this.cachedCalendars,
        accounts: this.cachedAccounts,
      });
      affectedRecords.push(...siblings.map((s) => s.record));
    }

    const releaseLocks = this.acquireUiEventLocks(affectedRecords);
    const opId = `op-${this.nextOpSeq++}`;
    const removeOptimistic = this.addPendingOp({
      opId,
      connectionEpoch: scope.connectionEpoch,
      kind: "event-delete",
      eventIds: affectedRecords.map((r) => r.id),
    });

    try {
      this.syncError = null;
      let res: { deletedEventIds: string[]; changeSeq: string };
      if (scope.target.mode === "standalone") {
        res = await deleteStandaloneEvent(
          {
            db: scope.db,
            getAccessToken: (acctId, tokOpts) =>
              this.controller.getValidStandaloneAccessToken(acctId, tokOpts),
            fetchImpl: this.controller.getFetchImpl(),
            generateId: this.generateId,
            now: new Date(this.nowMsFn()),
          },
          record.id,
          {
            expectedEtag: record.etag,
            scope: deleteScope,
          },
        );
        if (scope.isCurrentConnection()) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
        }
      } else {
        res = await this.cloudRepo.deleteEvent(record.id, {
          expectedEtag: record.etag,
          scope: deleteScope,
        });
      }

      removeOptimistic();
      return res;
    } catch (err) {
      removeOptimistic();
      if (scope.isCurrentConnection()) {
        if (scope.target.mode === "standalone") {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch).catch(() => {});
        }
        this.syncError = err instanceof Error ? err.message : "Failed deleting event.";
        this.publish(false);
      }
      throw err;
    } finally {
      releaseLocks();
    }
  }

  async rsvpEvent(
    target: MergedCalendarEvent | string,
    responseStatus: "accepted" | "declined" | "tentative",
    options?: {
      accountId?: string;
      explicitParticipationKey?: string | null;
    },
  ): Promise<CalendarEventRecord> {
    const scope = this.controller.getActiveScope();
    if (!scope) {
      throw new Error("No active calendar connection.");
    }

    const { record, account, calendar } = this.resolveRsvpTarget(target, options);
    const releaseLocks = this.acquireUiEventLocks([record]);
    const opId = `op-${this.nextOpSeq++}`;
    const lowerEmail = account.email.trim().toLowerCase();
    const lowerGoogleCalId = calendar.googleCalendarId.trim().toLowerCase();
    const nowIso = new Date(this.nowMsFn()).toISOString();

    const removeOptimistic = this.addPendingOp({
      opId,
      connectionEpoch: scope.connectionEpoch,
      kind: "event-upsert",
      isCreate: false,
      sourceAccessRoleByCalendarId: new Map([[calendar.id, calendar.accessRole]]),
      patchOverlay: {
        targetEventId: record.id,
        rsvp: {
          accountEmailLower: lowerEmail,
          googleCalendarIdLower: lowerGoogleCalId,
          responseStatus,
        },
        updatedAt: nowIso,
      },
      events: [record],
      deletedIds: [],
    });

    try {
      this.syncError = null;
      let saved: CalendarEventRecord;
      if (scope.target.mode === "standalone") {
        const res = await rsvpStandaloneEvent(
          {
            db: scope.db,
            getAccessToken: (acctId, tokOpts) =>
              this.controller.getValidStandaloneAccessToken(acctId, tokOpts),
            fetchImpl: this.controller.getFetchImpl(),
            generateId: this.generateId,
            now: new Date(this.nowMsFn()),
          },
          record.id,
          { accountId: account.id, responseStatus },
          { expectedEtag: record.etag },
        );
        saved = res.event;
        if (scope.isCurrentConnection()) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
        }
      } else {
        const res = await this.cloudRepo.rsvpEvent(
          record.id,
          { accountId: account.id, responseStatus },
          { expectedEtag: record.etag },
        );
        saved = res.event;
      }

      removeOptimistic();
      return saved;
    } catch (err) {
      removeOptimistic();
      if (scope.isCurrentConnection()) {
        if (scope.target.mode === "standalone") {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch).catch(() => {});
        }
        this.syncError = err instanceof Error ? err.message : "Failed updating RSVP.";
        this.publish(false);
      }
      throw err;
    } finally {
      releaseLocks();
    }
  }

  async patchAccount(accountId: string, patch: PatchAccountRequest): Promise<void> {
    const scope = this.controller.getActiveScope();
    if (!scope) {
      throw new Error("No active calendar connection.");
    }

    const opId = `op-${this.nextOpSeq++}`;
    const removeOptimistic = this.addPendingOp({
      opId,
      connectionEpoch: scope.connectionEpoch,
      kind: "account-patch",
      accountId,
      patch,
    });

    try {
      this.syncError = null;
      if (scope.target.mode === "standalone") {
        const updated = await scope.db.patchStandaloneAccount(accountId, patch);
        if (!updated) {
          throw new Error("Account not found.");
        }
        if (scope.isCurrentConnection()) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
        }
      } else {
        await this.cloudRepo.patchAccount(accountId, patch);
      }
      removeOptimistic();
    } catch (err) {
      removeOptimistic();
      if (scope.isCurrentConnection()) {
        this.syncError = err instanceof Error ? err.message : "Failed updating account.";
        this.publish(false);
      }
      throw err;
    }
  }
}

export function useMobileCalendarStore(controller: ConnectionController): {
  state: MobileCalendarStoreSnapshot;
  store: MobileCalendarStore;
} {
  const storeRef = useRef<MobileCalendarStore | null>(null);
  if (!storeRef.current || storeRef.current.controller !== controller) {
    storeRef.current = new MobileCalendarStore({
      controller,
      appStateAdapter: createDefaultCloudAppStateAdapter(),
    });
  }
  const store = storeRef.current;

  useEffect(() => {
    void store.start();
    return () => {
      store.stop();
    };
  }, [store]);

  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return useMemo(() => ({ state, store }), [state, store]);
}
