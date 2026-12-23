import type {
  AccountRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  PatchAccountRequest,
  SubCalendarRecord,
} from "../../types/calendar";
import { sortAccountsDeterministically } from "../accounts/visibility";
import {
  createIdbPersistence,
  type CachePersistence,
} from "./idbCache";

export interface CalendarCacheSnapshot {
  accounts: AccountRecord[];
  calendars: SubCalendarRecord[];
  events: CalendarEventRecord[];
  cursor: string | null;
  isHydrating: boolean;
  isHydrated: boolean;
  isSyncing: boolean;
  isResetting: boolean;
  hasCachedData: boolean;
  authRequired: boolean;
  lastSyncedAt: string | null;
  syncError: string | null;
}

export interface OptimisticMutationHandle<TCommit = void> {
  opId: string;
  rollback: () => void;
  commit: (serverValue?: TCommit) => void;
}

export type AccountPatchServerResult =
  | AccountRecord
  | { account: AccountRecord; calendars?: SubCalendarRecord[] };

export type CalendarCacheFetcher = typeof fetch;

export interface CreateCalendarCacheStoreOptions {
  persistence?: CachePersistence | null;
  fetcher?: CalendarCacheFetcher;
}

type PendingMutation =
  | {
      opId: string;
      startedAtVersion: number;
      kind: "event-upsert";
      event: CalendarEventRecord;
      replacesEventId?: string;
    }
  | {
      opId: string;
      startedAtVersion: number;
      kind: "event-delete";
      eventId: string;
      baselineChangeSeq: string | null;
    }
  | {
      opId: string;
      startedAtVersion: number;
      kind: "account-patch";
      accountId: string;
      patch: PatchAccountRequest;
    };

interface EventTombstone {
  version: number;
  cursor: string | null;
  hasAuthoritativeSeq: boolean;
}

function maxCursor(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return compareChangeSeq(a, b) >= 0 ? a : b;
}

const SERVER_SNAPSHOT: CalendarCacheSnapshot = Object.freeze({
  accounts: [],
  calendars: [],
  events: [],
  cursor: null,
  isHydrating: false,
  isHydrated: false,
  isSyncing: false,
  isResetting: false,
  hasCachedData: false,
  authRequired: false,
  lastSyncedAt: null,
  syncError: null,
});

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function compareChangeSeq(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const ba = BigInt(a);
    const bb = BigInt(b);
    if (ba < bb) return -1;
    if (ba > bb) return 1;
    return 0;
  }
  return compareCodeUnits(a, b);
}

function sortCalendars(calendars: Iterable<SubCalendarRecord>): SubCalendarRecord[] {
  return Array.from(calendars).sort((a, b) => {
    const accountCmp = compareCodeUnits(a.accountId, b.accountId);
    if (accountCmp !== 0) return accountCmp;
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    const summaryCmp = compareCodeUnits(a.summary, b.summary);
    if (summaryCmp !== 0) return summaryCmp;
    return compareCodeUnits(a.id, b.id);
  });
}

function compareEventOrder(a: CalendarEventRecord, b: CalendarEventRecord): number {
  const startCmp = compareCodeUnits(a.startIso, b.startIso);
  if (startCmp !== 0) return startCmp;
  const endCmp = compareCodeUnits(a.endIso, b.endIso);
  if (endCmp !== 0) return endCmp;
  return compareCodeUnits(a.id, b.id);
}

function sortEvents(events: Iterable<CalendarEventRecord>): CalendarEventRecord[] {
  return Array.from(events).sort(compareEventOrder);
}

function findSortedEventInsertionIndex(
  sorted: readonly CalendarEventRecord[],
  target: CalendarEventRecord,
): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareEventOrder(sorted[mid], target) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function findExactSortedEventIndex(
  sorted: readonly CalendarEventRecord[],
  target: CalendarEventRecord,
): number {
  const idx = findSortedEventInsertionIndex(sorted, target);
  if (idx < sorted.length && sorted[idx].id === target.id) {
    return idx;
  }
  // Fallback linear check only if object fields mutated unexpectedly.
  return sorted.findIndex((item) => item.id === target.id);
}

function isAccountRecord(value: unknown): value is AccountRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    "email" in value &&
    typeof (value as AccountRecord).id === "string" &&
    typeof (value as AccountRecord).email === "string"
  );
}

function applyAccountPatchToRecord(
  account: AccountRecord,
  patch: PatchAccountRequest,
): AccountRecord {
  return {
    ...account,
    ...(patch.shortLabel !== undefined ? { shortLabel: patch.shortLabel } : {}),
    ...(patch.colorHex !== undefined ? { colorHex: patch.colorHex } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
  };
}

function applyCalendarPatchToRecord(
  calendar: SubCalendarRecord,
  patch: { visible?: boolean; muted?: boolean },
): SubCalendarRecord {
  return {
    ...calendar,
    ...(patch.visible !== undefined ? { visible: patch.visible } : {}),
    ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
  };
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof body?.error === "string" && body.error.length > 0) {
      return body.error;
    }
    if (typeof body?.message === "string" && body.message.length > 0) {
      return body.message;
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return `Request failed (${response.status})`;
}

export class CalendarCacheStore {
  private readonly persistence: CachePersistence | null;
  private readonly fetcher: CalendarCacheFetcher;

  private confirmedAccounts = new Map<string, AccountRecord>();
  private confirmedCalendars = new Map<string, SubCalendarRecord>();
  private confirmedEvents = new Map<string, CalendarEventRecord>();
  private confirmedSortedEvents: CalendarEventRecord[] | null = null;
  private eventTombstones = new Map<string, EventTombstone>();
  private pendingOps: PendingMutation[] = [];

  private accountsRev = 0;
  private calendarsRev = 0;
  private eventsRev = 0;
  private cachedAccountsRev = -1;
  private cachedCalendarsRev = -1;
  private cachedEventsRev = -1;
  private cachedAccountsArray: AccountRecord[] = [];
  private cachedCalendarsArray: SubCalendarRecord[] = [];
  private cachedEventsArray: CalendarEventRecord[] = [];

  private cursor: string | null = null;
  private isHydrating = false;
  private isHydrated = false;
  private isSyncing = false;
  private isResetting = false;
  private hasCachedData = false;
  private authRequired = false;
  private lastSyncedAt: string | null = null;
  private syncError: string | null = null;

  private confirmedVersion = 0;
  private syncGeneration = 0;
  private resetEpoch = 0;
  private verifiedAccountSyncSeq = new Map<string, number>();
  private nextOpSeq = 1;
  private initPromise: Promise<void> | null = null;
  private syncChain: Promise<unknown> = Promise.resolve();
  private queuedPullDeltasPromise: Promise<DeltasResponse | null> | null = null;

  private batchDepth = 0;
  private batchSnapshotDirty = false;
  private batchedPersistence: {
    accounts: Map<string, AccountRecord>;
    calendars: Map<string, SubCalendarRecord>;
    upsertEvents: Map<string, CalendarEventRecord>;
    deleteEventIds: Set<string>;
  } | null = null;

  private listeners = new Set<() => void>();
  private snapshot: CalendarCacheSnapshot = SERVER_SNAPSHOT;

  constructor(options: CreateCalendarCacheStoreOptions = {}) {
    this.persistence =
      options.persistence === undefined ? createIdbPersistence() : options.persistence;
    this.persistence?.setRecoveryProvider?.(() => this.getConfirmedBootstrapSnapshot());
    this.fetcher =
      options.fetcher ??
      ((...args: Parameters<CalendarCacheFetcher>) => globalThis.fetch(...args));
    this.recomputeSnapshot();
  }

  private getConfirmedBootstrapSnapshot(): BootstrapResponse | null {
    if (this.cursor === null) {
      return null;
    }
    return {
      accounts: Array.from(this.confirmedAccounts.values()),
      calendars: Array.from(this.confirmedCalendars.values()),
      events: Array.from(this.confirmedEvents.values()),
      cursor: this.cursor,
      serverTimeIso: this.lastSyncedAt ?? new Date().toISOString(),
    };
  }

  getServerSnapshot = (): CalendarCacheSnapshot => SERVER_SNAPSHOT;

  getSnapshot = (): CalendarCacheSnapshot => this.snapshot;

  getSyncGeneration = (): number => this.syncGeneration;

  getResetEpoch = (): number => this.resetEpoch;

  getVerifiedAccountSyncSeq = (accountId: string): number =>
    this.verifiedAccountSyncSeq.get(accountId) ?? 0;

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

  private getConfirmedSortedEvents(): CalendarEventRecord[] {
    if (this.confirmedSortedEvents === null) {
      this.confirmedSortedEvents = sortEvents(this.confirmedEvents.values());
    }
    return this.confirmedSortedEvents;
  }

  private putConfirmedEvent(event: CalendarEventRecord): void {
    const prev = this.confirmedEvents.get(event.id);
    this.confirmedEvents.set(event.id, event);
    this.eventsRev += 1;
    if (this.confirmedSortedEvents !== null) {
      const next = this.confirmedSortedEvents.slice();
      if (prev) {
        const prevIdx = findExactSortedEventIndex(next, prev);
        if (prevIdx !== -1) {
          next.splice(prevIdx, 1);
        }
      }
      const insertIdx = findSortedEventInsertionIndex(next, event);
      next.splice(insertIdx, 0, event);
      this.confirmedSortedEvents = next;
    }
  }

  private deleteConfirmedEvent(eventId: string): boolean {
    const prev = this.confirmedEvents.get(eventId);
    if (!prev) {
      return false;
    }
    this.confirmedEvents.delete(eventId);
    this.eventsRev += 1;
    if (this.confirmedSortedEvents !== null) {
      const prevIdx = findExactSortedEventIndex(this.confirmedSortedEvents, prev);
      if (prevIdx !== -1) {
        const next = this.confirmedSortedEvents.slice();
        next.splice(prevIdx, 1);
        this.confirmedSortedEvents = next;
      } else {
        this.confirmedSortedEvents = null;
      }
    }
    return true;
  }

  private recomputeSnapshot(): void {
    let nextAccounts = this.cachedAccountsArray;
    if (this.accountsRev !== this.cachedAccountsRev) {
      const hasAccountOps = this.pendingOps.some((op) => op.kind === "account-patch");
      if (!hasAccountOps) {
        nextAccounts = sortAccountsDeterministically(this.confirmedAccounts.values());
      } else {
        const accounts = new Map(this.confirmedAccounts);
        for (const op of this.pendingOps) {
          if (op.kind === "account-patch") {
            const existingAccount = accounts.get(op.accountId);
            if (existingAccount) {
              accounts.set(op.accountId, applyAccountPatchToRecord(existingAccount, op.patch));
            }
          }
        }
        nextAccounts = sortAccountsDeterministically(accounts.values());
      }
      this.cachedAccountsArray = nextAccounts;
      this.cachedAccountsRev = this.accountsRev;
    }

    let nextCalendars = this.cachedCalendarsArray;
    if (this.calendarsRev !== this.cachedCalendarsRev) {
      const hasCalOps = this.pendingOps.some(
        (op) => op.kind === "account-patch" && Boolean(op.patch.calendars?.length),
      );
      if (!hasCalOps) {
        nextCalendars = sortCalendars(this.confirmedCalendars.values());
      } else {
        const calendars = new Map(this.confirmedCalendars);
        for (const op of this.pendingOps) {
          if (op.kind === "account-patch" && op.patch.calendars) {
            for (const calPatch of op.patch.calendars) {
              const existingCalendar = calendars.get(calPatch.id);
              if (existingCalendar && existingCalendar.accountId === op.accountId) {
                calendars.set(calPatch.id, applyCalendarPatchToRecord(existingCalendar, calPatch));
              }
            }
          }
        }
        nextCalendars = sortCalendars(calendars.values());
      }
      this.cachedCalendarsArray = nextCalendars;
      this.cachedCalendarsRev = this.calendarsRev;
    }

    let nextEvents = this.cachedEventsArray;
    if (this.eventsRev !== this.cachedEventsRev) {
      const eventOps = this.pendingOps.filter(
        (op): op is Extract<PendingMutation, { kind: "event-upsert" | "event-delete" }> =>
          op.kind === "event-upsert" || op.kind === "event-delete",
      );
      const baseSorted = this.getConfirmedSortedEvents();
      if (eventOps.length === 0) {
        nextEvents = baseSorted;
      } else if (eventOps.length <= 32) {
        const working = baseSorted.slice();
        const overlayById = new Map<string, CalendarEventRecord | null>();
        const removeFromWorking = (id: string) => {
          const current = overlayById.has(id)
            ? overlayById.get(id) ?? undefined
            : this.confirmedEvents.get(id);
          if (!current) return;
          const idx = findExactSortedEventIndex(working, current);
          if (idx !== -1) {
            working.splice(idx, 1);
          }
          overlayById.set(id, null);
        };
        for (const op of eventOps) {
          if (op.kind === "event-upsert") {
            if (op.replacesEventId && op.replacesEventId !== op.event.id) {
              removeFromWorking(op.replacesEventId);
            }
            removeFromWorking(op.event.id);
            if (op.event.deletedAt === null) {
              const insertIdx = findSortedEventInsertionIndex(working, op.event);
              working.splice(insertIdx, 0, op.event);
              overlayById.set(op.event.id, op.event);
            }
          } else {
            removeFromWorking(op.eventId);
          }
        }
        nextEvents = working;
      } else {
        const events = new Map(this.confirmedEvents);
        for (const op of eventOps) {
          if (op.kind === "event-upsert") {
            if (op.replacesEventId && op.replacesEventId !== op.event.id) {
              events.delete(op.replacesEventId);
            }
            if (op.event.deletedAt !== null) {
              events.delete(op.event.id);
            } else {
              events.set(op.event.id, op.event);
            }
          } else {
            events.delete(op.eventId);
          }
        }
        nextEvents = sortEvents(events.values());
      }
      this.cachedEventsArray = nextEvents;
      this.cachedEventsRev = this.eventsRev;
    }

    this.snapshot = {
      accounts: nextAccounts,
      calendars: nextCalendars,
      events: nextEvents,
      cursor: this.cursor,
      isHydrating: this.isHydrating,
      isHydrated: this.isHydrated,
      isSyncing: this.isSyncing,
      isResetting: this.isResetting,
      hasCachedData: this.hasCachedData,
      authRequired: this.authRequired,
      lastSyncedAt: this.lastSyncedAt,
      syncError: this.syncError,
    };
  }

  private commitSnapshotChange(): void {
    if (this.batchDepth > 0) {
      this.batchSnapshotDirty = true;
      return;
    }
    this.recomputeSnapshot();
    this.notify();
  }

  private queuePersistenceCommit(changes: {
    accounts?: AccountRecord[];
    calendars?: SubCalendarRecord[];
    upsertEvents?: CalendarEventRecord[];
    deleteEventIds?: string[];
  }): void {
    if (this.batchDepth > 0) {
      if (!this.batchedPersistence) {
        this.batchedPersistence = {
          accounts: new Map(),
          calendars: new Map(),
          upsertEvents: new Map(),
          deleteEventIds: new Set(),
        };
      }
      for (const acc of changes.accounts ?? []) {
        this.batchedPersistence.accounts.set(acc.id, acc);
      }
      for (const cal of changes.calendars ?? []) {
        this.batchedPersistence.calendars.set(cal.id, cal);
      }
      for (const delId of changes.deleteEventIds ?? []) {
        this.batchedPersistence.upsertEvents.delete(delId);
        this.batchedPersistence.deleteEventIds.add(delId);
      }
      for (const ev of changes.upsertEvents ?? []) {
        if (ev.deletedAt !== null) {
          this.batchedPersistence.upsertEvents.delete(ev.id);
          this.batchedPersistence.deleteEventIds.add(ev.id);
        } else {
          this.batchedPersistence.deleteEventIds.delete(ev.id);
          this.batchedPersistence.upsertEvents.set(ev.id, ev);
        }
      }
      return;
    }
    void this.persistence?.commitRecords(changes);
  }

  batchMutations<T>(fn: () => T): T {
    this.batchDepth += 1;
    try {
      return fn();
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0) {
        const pendingPersist = this.batchedPersistence;
        this.batchedPersistence = null;
        if (this.batchSnapshotDirty) {
          this.batchSnapshotDirty = false;
          this.recomputeSnapshot();
          this.notify();
        }
        if (pendingPersist) {
          void this.persistence?.commitRecords({
            accounts: Array.from(pendingPersist.accounts.values()),
            calendars: Array.from(pendingPersist.calendars.values()),
            upsertEvents: Array.from(pendingPersist.upsertEvents.values()),
            deleteEventIds: Array.from(pendingPersist.deleteEventIds),
          });
        }
      }
    }
  }

  private recordTombstoneMonotonic(
    eventId: string,
    version: number,
    deleteSeq: string | null,
    hasAuthoritativeSeq: boolean,
  ): void {
    const existing = this.eventTombstones.get(eventId);
    if (hasAuthoritativeSeq && deleteSeq) {
      const nextCursor =
        existing?.hasAuthoritativeSeq && existing.cursor
          ? maxCursor(existing.cursor, deleteSeq)
          : deleteSeq;
      this.eventTombstones.set(eventId, {
        version,
        cursor: nextCursor,
        hasAuthoritativeSeq: true,
      });
      return;
    }
    if (existing?.hasAuthoritativeSeq) {
      return;
    }
    this.eventTombstones.set(eventId, {
      version,
      cursor: maxCursor(existing?.cursor, deleteSeq),
      hasAuthoritativeSeq: false,
    });
  }

  applyConfirmedServerChanges(params: {
    expectedGeneration?: number;
    expectedResetEpoch?: number;
    upsertEvents?: readonly CalendarEventRecord[];
    deletedEventIds?: readonly string[];
    deletedChangeSeq?: string | null;
  }): void {
    if (
      params.expectedGeneration !== undefined &&
      params.expectedGeneration !== this.syncGeneration
    ) {
      return;
    }
    if (
      params.expectedResetEpoch !== undefined &&
      params.expectedResetEpoch !== this.resetEpoch
    ) {
      return;
    }
    const persistedUpserts: CalendarEventRecord[] = [];
    const persistedDeletes: string[] = [];
    const hasAuthoritativeDeleteSeq =
      typeof params.deletedChangeSeq === "string" && params.deletedChangeSeq.length > 0;

    for (const deletedId of params.deletedEventIds ?? []) {
      if (!deletedId) continue;
      const existing = this.confirmedEvents.get(deletedId);
      if (hasAuthoritativeDeleteSeq) {
        if (existing && compareChangeSeq(params.deletedChangeSeq!, existing.changeSeq) < 0) {
          continue;
        }
      } else if (
        existing &&
        this.cursor !== null &&
        compareChangeSeq(existing.changeSeq, this.cursor) > 0
      ) {
        continue;
      }
      this.confirmedVersion += 1;
      this.deleteConfirmedEvent(deletedId);
      this.recordTombstoneMonotonic(
        deletedId,
        this.confirmedVersion,
        hasAuthoritativeDeleteSeq ? params.deletedChangeSeq! : this.cursor,
        hasAuthoritativeDeleteSeq,
      );
      persistedDeletes.push(deletedId);
    }

    for (const event of params.upsertEvents ?? []) {
      if (event.deletedAt !== null || event.status === "cancelled") {
        const existing = this.confirmedEvents.get(event.id);
        const hasAuthSeq = Boolean(event.changeSeq);
        if (hasAuthSeq && existing && compareChangeSeq(event.changeSeq, existing.changeSeq) < 0) {
          continue;
        }
        this.confirmedVersion += 1;
        this.deleteConfirmedEvent(event.id);
        this.recordTombstoneMonotonic(
          event.id,
          this.confirmedVersion,
          hasAuthSeq ? event.changeSeq : this.cursor,
          hasAuthSeq,
        );
        persistedDeletes.push(event.id);
        continue;
      }
      const existing = this.confirmedEvents.get(event.id);
      const tombstone = this.eventTombstones.get(event.id);
      const newerThanExisting =
        !existing || compareChangeSeq(event.changeSeq, existing.changeSeq) >= 0;
      const newerThanTombstone =
        !tombstone ||
        !tombstone.hasAuthoritativeSeq ||
        tombstone.cursor === null ||
        compareChangeSeq(event.changeSeq, tombstone.cursor) > 0;
      if (newerThanExisting && newerThanTombstone) {
        this.confirmedVersion += 1;
        this.eventTombstones.delete(event.id);
        this.putConfirmedEvent(event);
        persistedUpserts.push(event);
      }
    }

    if (persistedUpserts.length > 0 || persistedDeletes.length > 0) {
      this.commitSnapshotChange();
      this.queuePersistenceCommit({
        upsertEvents: persistedUpserts,
        deleteEventIds: persistedDeletes,
      });
    }
  }

  private enqueueSync<T>(task: () => Promise<T>): Promise<T> {
    const run = this.syncChain.then(task, task);
    this.syncChain = run.catch(() => {});
    return run;
  }

  private resetAllCollectionsInMemory(): void {
    this.confirmedAccounts.clear();
    this.confirmedCalendars.clear();
    this.confirmedEvents.clear();
    this.confirmedSortedEvents = null;
    this.eventTombstones.clear();
    this.verifiedAccountSyncSeq.clear();
    this.pendingOps = [];
    this.accountsRev += 1;
    this.calendarsRev += 1;
    this.eventsRev += 1;
  }

  private withdrawStaleSnapshotForReset(): void {
    this.resetEpoch += 1;
    this.confirmedVersion += 1;
    this.resetAllCollectionsInMemory();
    this.cursor = null;
    this.hasCachedData = false;
    this.isHydrating = false;
    this.isResetting = true;
    this.isSyncing = true;
    this.commitSnapshotChange();
    void this.persistence?.clear();
  }

  private handleAuthFailure(): void {
    this.syncGeneration += 1;
    this.resetEpoch += 1;
    this.confirmedVersion += 1;
    this.queuedPullDeltasPromise = null;
    this.resetAllCollectionsInMemory();
    this.cursor = null;
    this.hasCachedData = false;
    this.isHydrating = false;
    this.isHydrated = true;
    this.isSyncing = false;
    this.isResetting = false;
    this.authRequired = true;
    this.lastSyncedAt = null;
    this.syncError = "Authentication required";
    this.commitSnapshotChange();
    void this.persistence?.clear();
  }

  async clearCache(options?: {
    authRequired?: boolean;
    syncError?: string | null;
  }): Promise<void> {
    this.syncGeneration += 1;
    this.resetEpoch += 1;
    this.confirmedVersion += 1;
    this.initPromise = null;
    this.queuedPullDeltasPromise = null;
    this.resetAllCollectionsInMemory();
    this.cursor = null;
    this.hasCachedData = false;
    this.isHydrating = false;
    this.isSyncing = false;
    this.isResetting = false;
    this.authRequired = options?.authRequired ?? false;
    this.lastSyncedAt = null;
    this.syncError = options?.syncError ?? null;
    this.commitSnapshotChange();
    await this.persistence?.clear();
  }

  init(): Promise<void> {
    if (this.initPromise) {
      return this.initPromise;
    }
    const run = this.runInit().finally(() => {
      if (this.initPromise === run) {
        this.initPromise = null;
      }
    });
    this.initPromise = run;
    return run;
  }

  private async runInit(): Promise<void> {
    if (this.isHydrated) {
      if (this.cursor === null) {
        await this.bootstrap();
      } else {
        await this.pullDeltas();
      }
      return;
    }

    const startGeneration = this.syncGeneration;
    this.isHydrating = true;
    this.commitSnapshotChange();

    const cached = await this.persistence?.loadSnapshot();
    if (this.syncGeneration !== startGeneration) {
      return;
    }

    if (cached && cached.cursor !== null) {
      this.confirmedVersion += 1;
      this.confirmedAccounts = new Map(cached.accounts.map((a) => [a.id, a]));
      this.confirmedCalendars = new Map(cached.calendars.map((c) => [c.id, c]));
      this.confirmedEvents = new Map(
        cached.events.filter((e) => e.deletedAt === null).map((e) => [e.id, e]),
      );
      this.confirmedSortedEvents = null;
      this.accountsRev += 1;
      this.calendarsRev += 1;
      this.eventsRev += 1;
      this.eventTombstones.clear();
      this.cursor = cached.cursor;
      this.lastSyncedAt = cached.lastSyncedAt;
      this.hasCachedData = true;
      this.authRequired = false;
      this.isHydrating = false;
      this.isHydrated = true;
      this.commitSnapshotChange();
      void this.pullDeltas();
      return;
    }

    this.isHydrating = false;
    this.commitSnapshotChange();
    await this.bootstrap();
  }

  applyBootstrapResponse(
    response: BootstrapResponse,
    options?: { allowCursorReset?: boolean },
  ): void {
    const movedCursorBackward =
      this.cursor !== null && compareChangeSeq(response.cursor, this.cursor) < 0;
    if (movedCursorBackward && options?.allowCursorReset) {
      // Authoritative cursor reset to a lower sequence: discard old tombstones and pending ops
      // from the superseded sequence so lower-numbered future deltas are never rejected.
      this.resetEpoch += 1;
      this.eventTombstones.clear();
      this.pendingOps = [];
    }

    this.confirmedVersion += 1;
    const version = this.confirmedVersion;
    const incomingLiveEvents = response.events.filter((e) => e.deletedAt === null);
    const incomingLiveIds = new Set(incomingLiveEvents.map((e) => e.id));

    const nextTombstones = new Map<string, EventTombstone>();
    if (!movedCursorBackward) {
      for (const [id, existingTombstone] of this.eventTombstones.entries()) {
        if (!incomingLiveIds.has(id)) {
          nextTombstones.set(id, {
            version,
            cursor: maxCursor(existingTombstone.cursor, response.cursor),
            hasAuthoritativeSeq: existingTombstone.hasAuthoritativeSeq,
          });
        }
      }
      for (const prevId of this.confirmedEvents.keys()) {
        if (!incomingLiveIds.has(prevId)) {
          nextTombstones.set(prevId, {
            version,
            cursor: response.cursor,
            hasAuthoritativeSeq: true,
          });
        }
      }
      for (const op of this.pendingOps) {
        if (op.kind === "event-upsert" && !incomingLiveIds.has(op.event.id)) {
          nextTombstones.set(op.event.id, {
            version,
            cursor: response.cursor,
            hasAuthoritativeSeq: true,
          });
        } else if (op.kind === "event-delete" && !incomingLiveIds.has(op.eventId)) {
          nextTombstones.set(op.eventId, {
            version,
            cursor: response.cursor,
            hasAuthoritativeSeq: true,
          });
        }
      }
    }
    for (const event of response.events) {
      if (event.deletedAt !== null) {
        nextTombstones.set(event.id, {
          version,
          cursor: maxCursor(event.changeSeq, response.cursor),
          hasAuthoritativeSeq: true,
        });
      }
    }

    this.confirmedAccounts = new Map(response.accounts.map((a) => [a.id, a]));
    this.confirmedCalendars = new Map(response.calendars.map((c) => [c.id, c]));
    this.confirmedEvents = new Map(incomingLiveEvents.map((e) => [e.id, e]));
    this.confirmedSortedEvents = null;
    this.accountsRev += 1;
    this.calendarsRev += 1;
    this.eventsRev += 1;
    this.eventTombstones = nextTombstones;
    this.cursor = response.cursor;
    this.lastSyncedAt = response.serverTimeIso;
    this.hasCachedData = true;
    this.authRequired = false;
    this.isHydrating = false;
    this.isHydrated = true;
    this.isResetting = false;
    this.syncError = null;
    this.commitSnapshotChange();
    void this.persistence?.replaceSnapshot(response, response.serverTimeIso);
  }

  applyDeltasResponse(response: DeltasResponse): { resetRequired: boolean } {
    if (response.resetRequired) {
      return { resetRequired: true };
    }

    const previousCursor = this.cursor;
    this.confirmedVersion += 1;
    const version = this.confirmedVersion;
    const changedAccounts: AccountRecord[] = [];
    const changedCalendars: SubCalendarRecord[] = [];
    const upsertEvents: CalendarEventRecord[] = [];
    const deleteEventIds: string[] = [];
    const deleteEventIdSet = new Set<string>();

    for (const account of response.accounts) {
      const existing = this.confirmedAccounts.get(account.id);
      if (!existing || compareChangeSeq(account.changeSeq, existing.changeSeq) >= 0) {
        this.confirmedAccounts.set(account.id, account);
        changedAccounts.push(account);
      }
    }
    if (changedAccounts.length > 0) {
      this.accountsRev += 1;
    }

    for (const calendar of response.calendars) {
      const existing = this.confirmedCalendars.get(calendar.id);
      if (!existing || compareChangeSeq(calendar.changeSeq, existing.changeSeq) >= 0) {
        this.confirmedCalendars.set(calendar.id, calendar);
        changedCalendars.push(calendar);
      }
    }
    if (changedCalendars.length > 0) {
      this.calendarsRev += 1;
    }

    const deletedSet = new Set(response.deletedEventIds);
    const totalIncomingEventChanges = response.events.length + deletedSet.size;
    const useBulkEventReset = totalIncomingEventChanges > 32;

    for (const event of response.events) {
      if (event.deletedAt !== null || deletedSet.has(event.id)) {
        const delSeq = event.changeSeq || response.cursor;
        const existing = this.confirmedEvents.get(event.id);
        if (existing && delSeq && compareChangeSeq(delSeq, existing.changeSeq) < 0) {
          continue;
        }
        if (useBulkEventReset) {
          this.confirmedEvents.delete(event.id);
        } else {
          this.deleteConfirmedEvent(event.id);
        }
        this.recordTombstoneMonotonic(event.id, version, delSeq, true);
        if (!deleteEventIdSet.has(event.id)) {
          deleteEventIdSet.add(event.id);
          deleteEventIds.push(event.id);
        }
      } else {
        const existing = this.confirmedEvents.get(event.id);
        const tombstone = this.eventTombstones.get(event.id);
        const newerThanExisting =
          !existing || compareChangeSeq(event.changeSeq, existing.changeSeq) >= 0;
        const newerThanTombstone =
          !tombstone ||
          tombstone.cursor === null ||
          compareChangeSeq(event.changeSeq, tombstone.cursor) > 0;
        if (newerThanExisting && newerThanTombstone) {
          this.eventTombstones.delete(event.id);
          if (useBulkEventReset) {
            this.confirmedEvents.set(event.id, event);
          } else {
            this.putConfirmedEvent(event);
          }
          upsertEvents.push(event);
        }
      }
    }

    for (const deletedId of deletedSet) {
      const existing = this.confirmedEvents.get(deletedId);
      if (existing && response.cursor && compareChangeSeq(response.cursor, existing.changeSeq) < 0) {
        continue;
      }
      if (useBulkEventReset) {
        this.confirmedEvents.delete(deletedId);
      } else {
        this.deleteConfirmedEvent(deletedId);
      }
      this.recordTombstoneMonotonic(deletedId, version, response.cursor, true);
      if (!deleteEventIdSet.has(deletedId)) {
        deleteEventIdSet.add(deletedId);
        deleteEventIds.push(deletedId);
      }
    }

    if (useBulkEventReset && (upsertEvents.length > 0 || deleteEventIds.length > 0)) {
      this.confirmedSortedEvents = null;
      this.eventsRev += 1;
    }

    if (
      this.cursor === null ||
      compareChangeSeq(response.cursor, this.cursor) >= 0
    ) {
      this.cursor = response.cursor;
    }
    this.lastSyncedAt = response.serverTimeIso;
    this.hasCachedData = true;
    this.authRequired = false;
    this.isHydrated = true;
    this.syncError = null;
    this.commitSnapshotChange();

    const hasRecordOrCursorChange =
      changedAccounts.length > 0 ||
      changedCalendars.length > 0 ||
      upsertEvents.length > 0 ||
      deleteEventIds.length > 0 ||
      this.cursor !== previousCursor;

    if (hasRecordOrCursorChange || this.persistence?.hasPendingWriteFailure?.()) {
      void this.persistence?.applyDelta(
        {
          accounts: changedAccounts,
          calendars: changedCalendars,
          events: upsertEvents,
          deletedEventIds: deleteEventIds,
          cursor: this.cursor,
          resetRequired: false,
          serverTimeIso: response.serverTimeIso,
        },
        response.serverTimeIso,
      );
    }
    return { resetRequired: false };
  }

  bootstrap(): Promise<BootstrapResponse | null> {
    return this.enqueueSync(() => this.runBootstrap());
  }

  private async runBootstrap(options?: {
    isResetRecovery?: boolean;
    retriedAfterMutation?: boolean;
  }): Promise<BootstrapResponse | null> {
    const startGeneration = this.syncGeneration;
    const startVersion = this.confirmedVersion;
    this.isSyncing = true;
    this.syncError = null;
    this.commitSnapshotChange();

    try {
      const res = await this.fetcher("/api/bootstrap", {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json" },
      });

      if (this.syncGeneration !== startGeneration) {
        return null;
      }

      if (res.status === 401 || res.status === 403) {
        this.handleAuthFailure();
        return null;
      }

      if (!res.ok) {
        this.syncError = await readErrorMessage(res);
        this.isHydrated = true;
        return null;
      }

      const data = (await res.json()) as BootstrapResponse;
      if (this.syncGeneration !== startGeneration) {
        return null;
      }
      if (this.confirmedVersion !== startVersion) {
        if (options?.isResetRecovery && !options.retriedAfterMutation) {
          return await this.runBootstrap({
            isResetRecovery: true,
            retriedAfterMutation: true,
          });
        }
        return null;
      }
      if (
        !options?.isResetRecovery &&
        this.cursor !== null &&
        compareChangeSeq(data.cursor, this.cursor) < 0
      ) {
        return null;
      }

      this.applyBootstrapResponse(data, {
        allowCursorReset: Boolean(options?.isResetRecovery),
      });
      return data;
    } catch (error) {
      if (this.syncGeneration === startGeneration) {
        this.isHydrated = true;
        this.syncError =
          error instanceof Error ? error.message : "Failed to load calendar bootstrap";
      }
      return null;
    } finally {
      if (this.syncGeneration === startGeneration) {
        this.isSyncing = false;
        this.commitSnapshotChange();
      }
    }
  }

  pullDeltas(): Promise<DeltasResponse | null> {
    if (this.queuedPullDeltasPromise) {
      return this.queuedPullDeltasPromise;
    }
    let queued!: Promise<DeltasResponse | null>;
    queued = this.enqueueSync(() => {
      if (this.queuedPullDeltasPromise === queued) {
        this.queuedPullDeltasPromise = null;
      }
      return this.runPullDeltas();
    });
    this.queuedPullDeltasPromise = queued;
    return queued;
  }

  private async runPullDeltas(): Promise<DeltasResponse | null> {
    if (this.cursor === null) {
      await this.runBootstrap();
      return null;
    }

    const startGeneration = this.syncGeneration;
    const startCursor = this.cursor;
    this.isSyncing = true;
    this.syncError = null;
    this.commitSnapshotChange();

    try {
      const res = await this.fetcher(
        `/api/deltas?since=${encodeURIComponent(startCursor)}`,
        {
          method: "GET",
          credentials: "include",
          headers: { Accept: "application/json" },
        },
      );

      if (this.syncGeneration !== startGeneration || this.cursor !== startCursor) {
        return null;
      }

      if (res.status === 401 || res.status === 403) {
        this.handleAuthFailure();
        return null;
      }

      if (!res.ok) {
        this.syncError = await readErrorMessage(res);
        return null;
      }

      const data = (await res.json()) as DeltasResponse;
      if (this.syncGeneration !== startGeneration || this.cursor !== startCursor) {
        return null;
      }

      if (data.resetRequired) {
        this.withdrawStaleSnapshotForReset();
        await this.runBootstrap({ isResetRecovery: true });
        return data;
      }

      this.applyDeltasResponse(data);
      return data;
    } catch (error) {
      if (this.syncGeneration === startGeneration) {
        this.syncError =
          error instanceof Error ? error.message : "Failed to sync calendar deltas";
      }
      return null;
    } finally {
      if (this.syncGeneration === startGeneration) {
        this.isSyncing = false;
        this.commitSnapshotChange();
      }
    }
  }

  syncNow(
    triggerServerSync = false,
    options?: { accountId?: string },
  ): Promise<void> {
    return this.enqueueSync(async () => {
      await this.executeServerSyncAndPullDeltas(triggerServerSync, options?.accountId);
    });
  }

  /**
   * Triggers an authoritative provider sync for `accountId` initiated at call time
   * followed by a cache delta refresh, returning `true` only when the server confirmed
   * `status === "synced"` for `accountId` AND the paired delta refresh succeeded.
   */
  reconcileAccount(accountId: string): Promise<boolean> {
    return this.enqueueSync(async () => {
      const baselineSeq = this.getVerifiedAccountSyncSeq(accountId);
      await this.executeServerSyncAndPullDeltas(true, accountId);
      return this.getVerifiedAccountSyncSeq(accountId) > baselineSeq;
    });
  }

  private async executeServerSyncAndPullDeltas(
    triggerServerSync: boolean,
    targetAccountId?: string,
  ): Promise<void> {
    const startGeneration = this.syncGeneration;
    let confirmedSyncedAccountIds: string[] = [];

    if (triggerServerSync) {
      this.isSyncing = true;
      this.syncError = null;
      this.commitSnapshotChange();

      try {
        const headers: Record<string, string> = { Accept: "application/json" };
        let body: string | undefined;
        if (targetAccountId) {
          headers["Content-Type"] = "application/json";
          body = JSON.stringify({ accountId: targetAccountId });
        }

        const res = await this.fetcher("/api/sync", {
          method: "POST",
          credentials: "include",
          headers,
          ...(body ? { body } : {}),
        });

        if (this.syncGeneration !== startGeneration) {
          return;
        }
        if (res.status === 401 || res.status === 403) {
          this.handleAuthFailure();
          return;
        }
        if (!res.ok) {
          this.syncError = await readErrorMessage(res);
          this.isSyncing = false;
          this.commitSnapshotChange();
          return;
        }

        const syncPayload = (await res.json().catch(() => null)) as {
          ok?: boolean;
          results?: Array<{ accountId?: unknown; status?: unknown }>;
        } | null;

        if (Array.isArray(syncPayload?.results)) {
          for (const entry of syncPayload.results) {
            if (
              typeof entry?.accountId === "string" &&
              entry.accountId.length > 0 &&
              entry.status === "synced"
            ) {
              confirmedSyncedAccountIds.push(entry.accountId);
            }
          }
        }
      } catch (error) {
        if (this.syncGeneration === startGeneration) {
          this.syncError =
            error instanceof Error ? error.message : "Sync request failed";
          this.isSyncing = false;
          this.commitSnapshotChange();
        }
        return;
      }
    }

    const deltas = await this.runPullDeltas();
    if (
      triggerServerSync &&
      confirmedSyncedAccountIds.length > 0 &&
      deltas !== null &&
      this.syncGeneration === startGeneration &&
      this.syncError === null &&
      !this.isResetting &&
      !this.authRequired
    ) {
      for (const accId of confirmedSyncedAccountIds) {
        this.verifiedAccountSyncSeq.set(
          accId,
          (this.verifiedAccountSyncSeq.get(accId) ?? 0) + 1,
        );
      }
      this.commitSnapshotChange();
    }
  }

  private removePendingOp(opId: string): PendingMutation | undefined {
    const index = this.pendingOps.findIndex((op) => op.opId === opId);
    if (index === -1) {
      return undefined;
    }
    const [removed] = this.pendingOps.splice(index, 1);
    if (removed.kind === "account-patch") {
      this.accountsRev += 1;
      if (removed.patch.calendars?.length) {
        this.calendarsRev += 1;
      }
    } else {
      this.eventsRev += 1;
    }
    return removed;
  }

  private retargetPendingEventOps(
    fromEventId: string,
    toEventId: string,
    toChangeSeq?: string,
  ): void {
    if (fromEventId === toEventId) return;
    let mutated = false;
    for (const op of this.pendingOps) {
      if (op.kind === "event-upsert" && op.event.id === fromEventId) {
        op.event = {
          ...op.event,
          id: toEventId,
          ...(toChangeSeq &&
          compareChangeSeq(toChangeSeq, op.event.changeSeq) > 0
            ? { changeSeq: toChangeSeq }
            : {}),
        };
        mutated = true;
      } else if (op.kind === "event-delete" && op.eventId === fromEventId) {
        op.eventId = toEventId;
        if (toChangeSeq) {
          op.baselineChangeSeq = toChangeSeq;
        }
        mutated = true;
      }
    }
    if (mutated) {
      this.eventsRev += 1;
    }
  }

  applyOptimisticEventUpsert(
    event: CalendarEventRecord,
    options?: { replacesEventId?: string },
  ): OptimisticMutationHandle<CalendarEventRecord> {
    const opId = `op-${this.nextOpSeq++}`;
    const startedAtVersion = this.confirmedVersion;
    const generationAtStart = this.syncGeneration;
    const resetEpochAtStart = this.resetEpoch;

    this.pendingOps.push({
      opId,
      startedAtVersion,
      kind: "event-upsert",
      event,
      replacesEventId: options?.replacesEventId,
    });
    this.eventsRev += 1;
    this.commitSnapshotChange();

    let settled = false;

    return {
      opId,
      rollback: () => {
        if (
          settled ||
          this.syncGeneration !== generationAtStart ||
          this.resetEpoch !== resetEpochAtStart
        ) {
          return;
        }
        settled = true;
        if (this.removePendingOp(opId)) {
          this.commitSnapshotChange();
        }
      },
      commit: (canonicalEvent?: CalendarEventRecord) => {
        if (
          settled ||
          this.syncGeneration !== generationAtStart ||
          this.resetEpoch !== resetEpochAtStart
        ) {
          return;
        }
        settled = true;
        const removed = this.removePendingOp(opId);
        const currentEvent =
          removed?.kind === "event-upsert" ? removed.event : event;
        const currentReplacesId =
          removed?.kind === "event-upsert"
            ? removed.replacesEventId
            : options?.replacesEventId;

        const target = canonicalEvent ?? currentEvent;
        const deleteIds: string[] = [];

        if (currentReplacesId && currentReplacesId !== target.id) {
          this.deleteConfirmedEvent(currentReplacesId);
          deleteIds.push(currentReplacesId);
          this.retargetPendingEventOps(currentReplacesId, target.id, target.changeSeq);
        }
        if (currentEvent.id !== target.id) {
          this.deleteConfirmedEvent(currentEvent.id);
          deleteIds.push(currentEvent.id);
          this.retargetPendingEventOps(currentEvent.id, target.id, target.changeSeq);
        }

        const tombstone = this.eventTombstones.get(target.id);
        const blockedByTombstone =
          tombstone !== undefined &&
          (!tombstone.hasAuthoritativeSeq
            ? tombstone.version > startedAtVersion
            : canonicalEvent
              ? tombstone.cursor !== null
                ? compareChangeSeq(tombstone.cursor, canonicalEvent.changeSeq) >= 0
                : tombstone.version > startedAtVersion
              : tombstone.version > startedAtVersion);

        const upsertEvents: CalendarEventRecord[] = [];
        if (!blockedByTombstone) {
          if (target.deletedAt !== null) {
            this.confirmedVersion += 1;
            this.deleteConfirmedEvent(target.id);
            this.eventTombstones.set(target.id, {
              version: this.confirmedVersion,
              cursor: target.changeSeq || this.cursor,
              hasAuthoritativeSeq: Boolean(target.changeSeq || this.cursor),
            });
            deleteIds.push(target.id);
          } else {
            const existing = this.confirmedEvents.get(target.id);
            if (
              !existing ||
              compareChangeSeq(target.changeSeq, existing.changeSeq) >= 0
            ) {
              this.confirmedVersion += 1;
              this.eventTombstones.delete(target.id);
              this.putConfirmedEvent(target);
              upsertEvents.push(target);
            }
          }
        }

        this.commitSnapshotChange();
        this.queuePersistenceCommit({
          upsertEvents,
          deleteEventIds: deleteIds,
        });
      },
    };
  }

  applyOptimisticEventDelete(eventId: string): OptimisticMutationHandle<string | void> {
    const opId = `op-${this.nextOpSeq++}`;
    const startedAtVersion = this.confirmedVersion;
    const generationAtStart = this.syncGeneration;
    const resetEpochAtStart = this.resetEpoch;
    const baselineChangeSeqAtStart = this.confirmedEvents.get(eventId)?.changeSeq ?? null;

    this.pendingOps.push({
      opId,
      startedAtVersion,
      kind: "event-delete",
      eventId,
      baselineChangeSeq: baselineChangeSeqAtStart,
    });
    this.eventsRev += 1;
    this.commitSnapshotChange();

    let settled = false;

    return {
      opId,
      rollback: () => {
        if (
          settled ||
          this.syncGeneration !== generationAtStart ||
          this.resetEpoch !== resetEpochAtStart
        ) {
          return;
        }
        settled = true;
        if (this.removePendingOp(opId)) {
          this.commitSnapshotChange();
        }
      },
      commit: (deleteChangeSeq?: string | void) => {
        if (
          settled ||
          this.syncGeneration !== generationAtStart ||
          this.resetEpoch !== resetEpochAtStart
        ) {
          return;
        }
        settled = true;
        const removed = this.removePendingOp(opId);
        const targetEventId =
          removed?.kind === "event-delete" ? removed.eventId : eventId;
        const baselineSeq =
          removed?.kind === "event-delete"
            ? removed.baselineChangeSeq
            : baselineChangeSeqAtStart;
        const hasAuthoritativeSeq =
          typeof deleteChangeSeq === "string" && deleteChangeSeq.length > 0;
        const existing = this.confirmedEvents.get(targetEventId);
        if (hasAuthoritativeSeq) {
          if (existing && compareChangeSeq(deleteChangeSeq, existing.changeSeq) < 0) {
            this.commitSnapshotChange();
            return;
          }
        } else if (
          existing &&
          baselineSeq !== null &&
          compareChangeSeq(existing.changeSeq, baselineSeq) > 0
        ) {
          this.commitSnapshotChange();
          return;
        }
        this.confirmedVersion += 1;
        this.deleteConfirmedEvent(targetEventId);
        this.recordTombstoneMonotonic(
          targetEventId,
          this.confirmedVersion,
          hasAuthoritativeSeq ? deleteChangeSeq : this.cursor,
          hasAuthoritativeSeq,
        );
        this.commitSnapshotChange();
        this.queuePersistenceCommit({ deleteEventIds: [targetEventId] });
      },
    };
  }

  applyOptimisticAccountPatch(
    accountId: string,
    patch: PatchAccountRequest,
  ): OptimisticMutationHandle<AccountPatchServerResult> {
    const opId = `op-${this.nextOpSeq++}`;
    const startedAtVersion = this.confirmedVersion;
    const generationAtStart = this.syncGeneration;
    const resetEpochAtStart = this.resetEpoch;

    this.pendingOps.push({
      opId,
      startedAtVersion,
      kind: "account-patch",
      accountId,
      patch,
    });
    this.accountsRev += 1;
    if (patch.calendars?.length) {
      this.calendarsRev += 1;
    }
    this.commitSnapshotChange();

    let settled = false;

    return {
      opId,
      rollback: () => {
        if (
          settled ||
          this.syncGeneration !== generationAtStart ||
          this.resetEpoch !== resetEpochAtStart
        ) {
          return;
        }
        settled = true;
        if (this.removePendingOp(opId)) {
          this.commitSnapshotChange();
        }
      },
      commit: (serverResult?: AccountPatchServerResult) => {
        if (
          settled ||
          this.syncGeneration !== generationAtStart ||
          this.resetEpoch !== resetEpochAtStart
        ) {
          return;
        }
        settled = true;
        this.removePendingOp(opId);

        const changedAccounts: AccountRecord[] = [];
        const changedCalendars: SubCalendarRecord[] = [];

        if (serverResult) {
          if (isAccountRecord(serverResult)) {
            const existing = this.confirmedAccounts.get(serverResult.id);
            if (
              !existing ||
              compareChangeSeq(serverResult.changeSeq, existing.changeSeq) >= 0
            ) {
              this.confirmedAccounts.set(serverResult.id, serverResult);
              changedAccounts.push(serverResult);
            }
          } else {
            if (isAccountRecord(serverResult.account)) {
              const existing = this.confirmedAccounts.get(serverResult.account.id);
              if (
                !existing ||
                compareChangeSeq(serverResult.account.changeSeq, existing.changeSeq) >= 0
              ) {
                this.confirmedAccounts.set(serverResult.account.id, serverResult.account);
                changedAccounts.push(serverResult.account);
              }
            }
            for (const cal of serverResult.calendars ?? []) {
              const existingCal = this.confirmedCalendars.get(cal.id);
              if (
                !existingCal ||
                compareChangeSeq(cal.changeSeq, existingCal.changeSeq) >= 0
              ) {
                this.confirmedCalendars.set(cal.id, cal);
                changedCalendars.push(cal);
              }
            }
          }
        } else {
          const existingAccount = this.confirmedAccounts.get(accountId);
          if (existingAccount) {
            const updated = applyAccountPatchToRecord(existingAccount, patch);
            this.confirmedAccounts.set(accountId, updated);
            changedAccounts.push(updated);
          }
          for (const calPatch of patch.calendars ?? []) {
            const existingCal = this.confirmedCalendars.get(calPatch.id);
            if (existingCal && existingCal.accountId === accountId) {
              const updatedCal = applyCalendarPatchToRecord(existingCal, calPatch);
              this.confirmedCalendars.set(calPatch.id, updatedCal);
              changedCalendars.push(updatedCal);
            }
          }
        }

        if (changedAccounts.length > 0) {
          this.accountsRev += 1;
        }
        if (changedCalendars.length > 0) {
          this.calendarsRev += 1;
        }
        if (changedAccounts.length > 0 || changedCalendars.length > 0) {
          this.confirmedVersion += 1;
        }
        this.commitSnapshotChange();
        this.queuePersistenceCommit({
          accounts: changedAccounts,
          calendars: changedCalendars,
        });
      },
    };
  }

  async patchAccount(
    accountId: string,
    patch: PatchAccountRequest,
  ): Promise<AccountRecord> {
    const op = this.applyOptimisticAccountPatch(accountId, patch);
    try {
      const res = await this.fetcher(`/api/accounts/${encodeURIComponent(accountId)}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(patch),
      });

      if (res.status === 401 || res.status === 403) {
        op.rollback();
        this.handleAuthFailure();
        throw new Error("Authentication required");
      }

      if (!res.ok) {
        const message = await readErrorMessage(res);
        op.rollback();
        throw new Error(message);
      }

      const body = (await res.json().catch(() => null)) as AccountPatchServerResult | null;
      op.commit(body ?? undefined);

      const resolved =
        this.snapshot.accounts.find((account) => account.id === accountId) ??
        (body && isAccountRecord(body) ? body : body?.account);
      if (!resolved) {
        throw new Error(`Account ${accountId} not found after patch`);
      }
      return resolved;
    } catch (error) {
      op.rollback();
      throw error;
    }
  }
}

export function createCalendarCacheStore(
  options?: CreateCalendarCacheStoreOptions,
): CalendarCacheStore {
  return new CalendarCacheStore(options);
}

export const calendarCacheStore = createCalendarCacheStore();
