"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  AccountRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  PatchAccountRequest,
} from "../../types/calendar";
import {
  calendarCacheStore,
  type AccountPatchServerResult,
  type CalendarCacheSnapshot,
  type CalendarCacheStore,
  type OptimisticMutationHandle,
} from "./calendarStore";

export interface UseCalendarCacheOptions {
  store?: CalendarCacheStore;
  autoInit?: boolean;
  pollIntervalMs?: number | null;
}

export interface UseCalendarCacheResult extends CalendarCacheSnapshot {
  init: () => Promise<void>;
  bootstrap: () => Promise<BootstrapResponse | null>;
  pullDeltas: () => Promise<DeltasResponse | null>;
  syncNow: (triggerServerSync?: boolean) => Promise<void>;
  reconcileAccount: (accountId: string) => Promise<boolean>;
  clearCache: () => Promise<void>;
  applyOptimisticEventUpsert: (
    event: CalendarEventRecord,
    options?: { replacesEventId?: string },
  ) => OptimisticMutationHandle<CalendarEventRecord>;
  applyOptimisticEventDelete: (eventId: string) => OptimisticMutationHandle<string | void>;
  applyOptimisticAccountPatch: (
    accountId: string,
    patch: PatchAccountRequest,
  ) => OptimisticMutationHandle<AccountPatchServerResult>;
  batchMutations: <T>(fn: () => T) => T;
  applyConfirmedServerChanges: (params: {
    expectedGeneration?: number;
    expectedResetEpoch?: number;
    upsertEvents?: readonly CalendarEventRecord[];
    deletedEventIds?: readonly string[];
    deletedChangeSeq?: string | null;
  }) => void;
  getSyncGeneration: () => number;
  getResetEpoch: () => number;
  getVerifiedAccountSyncSeq: (accountId: string) => number;
  getLiveSnapshot: () => CalendarCacheSnapshot;
  patchAccount: (
    accountId: string,
    patch: PatchAccountRequest,
  ) => Promise<AccountRecord>;
}

const DEFAULT_POLL_INTERVAL_MS = 30_000;

export function useCalendarCache(
  options: UseCalendarCacheOptions = {},
): UseCalendarCacheResult {
  const store = options.store ?? calendarCacheStore;
  const autoInit = options.autoInit ?? true;
  const pollIntervalMs =
    options.pollIntervalMs === undefined
      ? DEFAULT_POLL_INTERVAL_MS
      : options.pollIntervalMs;

  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getServerSnapshot,
  );

  useEffect(() => {
    if (!autoInit) {
      return;
    }
    void store.init();
  }, [store, autoInit]);

  useEffect(() => {
    if (!autoInit || !pollIntervalMs || pollIntervalMs <= 0) {
      return;
    }
    if (typeof window === "undefined") {
      return;
    }

    const interval = window.setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void store.pullDeltas();
      }
    }, pollIntervalMs);

    const onFocus = () => {
      void store.pullDeltas();
    };
    window.addEventListener("focus", onFocus);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [store, autoInit, pollIntervalMs]);

  const actions = useMemo(
    () => ({
      init: () => store.init(),
      bootstrap: () => store.bootstrap(),
      pullDeltas: () => store.pullDeltas(),
      syncNow: (triggerServerSync = false) => store.syncNow(triggerServerSync),
      reconcileAccount: (accountId: string) => store.reconcileAccount(accountId),
      clearCache: () => store.clearCache(),
      applyOptimisticEventUpsert: (
        event: CalendarEventRecord,
        upsertOptions?: { replacesEventId?: string },
      ) => store.applyOptimisticEventUpsert(event, upsertOptions),
      applyOptimisticEventDelete: (eventId: string) =>
        store.applyOptimisticEventDelete(eventId),
      applyOptimisticAccountPatch: (accountId: string, patch: PatchAccountRequest) =>
        store.applyOptimisticAccountPatch(accountId, patch),
      batchMutations: <T,>(fn: () => T) => store.batchMutations(fn),
      applyConfirmedServerChanges: (params: {
        expectedGeneration?: number;
        expectedResetEpoch?: number;
        upsertEvents?: readonly CalendarEventRecord[];
        deletedEventIds?: readonly string[];
        deletedChangeSeq?: string | null;
      }) => store.applyConfirmedServerChanges(params),
      getSyncGeneration: () => store.getSyncGeneration(),
      getResetEpoch: () => store.getResetEpoch(),
      getVerifiedAccountSyncSeq: (accountId: string) =>
        store.getVerifiedAccountSyncSeq(accountId),
      getLiveSnapshot: () => store.getSnapshot(),
      patchAccount: (accountId: string, patch: PatchAccountRequest) =>
        store.patchAccount(accountId, patch),
    }),
    [store],
  );

  return useMemo(
    () => ({
      ...snapshot,
      ...actions,
    }),
    [snapshot, actions],
  );
}

export function applyOptimisticEventUpsert(
  event: CalendarEventRecord,
  options?: { replacesEventId?: string },
): OptimisticMutationHandle<CalendarEventRecord> {
  return calendarCacheStore.applyOptimisticEventUpsert(event, options);
}

export function applyOptimisticEventDelete(
  eventId: string,
): OptimisticMutationHandle<string | void> {
  return calendarCacheStore.applyOptimisticEventDelete(eventId);
}

export function applyOptimisticAccountPatch(
  accountId: string,
  patch: PatchAccountRequest,
): OptimisticMutationHandle<AccountPatchServerResult> {
  return calendarCacheStore.applyOptimisticAccountPatch(accountId, patch);
}
