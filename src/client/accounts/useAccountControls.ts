"use client";

import { useCallback, useMemo, useState } from "react";
import type {
  AccountRecord,
  PatchAccountRequest,
  SubCalendarRecord,
} from "../../types/calendar";
import { calendarCacheStore, type CalendarCacheStore } from "../cache/calendarStore";
import { useCalendarCache } from "../cache/useCalendarCache";
import {
  computeShowAllTransition,
  computeSoloAccountTransition,
  computeToggleAccountTransition,
  getVisibleAccountIds,
  getVisibleAccounts,
  getVisibleSubCalendars,
  resolveSoloAccountId,
  sortAccountsDeterministically,
} from "./visibility";

export interface UseAccountControlsOptions {
  store?: CalendarCacheStore;
  autoInit?: boolean;
  accounts?: readonly AccountRecord[];
  calendars?: readonly SubCalendarRecord[];
  onPatchError?: (accountId: string, message: string) => void;
}

export interface UseAccountControlsResult {
  orderedAccounts: AccountRecord[];
  visibleAccounts: AccountRecord[];
  visibleAccountIds: Set<string>;
  visibleSubCalendars: SubCalendarRecord[];
  soloAccountId: string | null;
  effectiveSoloAccountId: string | null;
  setSoloAccountId: (accountId: string | null) => void;
  toggleAccount: (accountId: string) => void;
  soloAccount: (accountId: string) => void;
  showAllAccounts: () => Promise<void>;
  patchAccount: (
    accountId: string,
    patch: PatchAccountRequest,
  ) => Promise<AccountRecord>;
  actionError: string | null;
  clearActionError: () => void;
}

export async function applyShowAllPatches(
  accounts: readonly AccountRecord[],
  patchFn: (accountId: string, patch: PatchAccountRequest) => Promise<unknown>,
): Promise<{
  nextSoloAccountId: null;
  failedAccountIds: string[];
  errors: string[];
}> {
  const plan = computeShowAllTransition(accounts);
  if (plan.patches.length === 0) {
    return { nextSoloAccountId: null, failedAccountIds: [], errors: [] };
  }

  const results = await Promise.allSettled(
    plan.patches.map((item) => patchFn(item.accountId, item.patch)),
  );

  const failedAccountIds: string[] = [];
  const errors: string[] = [];
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      failedAccountIds.push(plan.patches[index].accountId);
      errors.push(
        result.reason instanceof Error
          ? result.reason.message
          : "Failed to enable account",
      );
    }
  });

  return {
    nextSoloAccountId: plan.nextSoloAccountId,
    failedAccountIds,
    errors,
  };
}

export function useAccountControls(
  options: UseAccountControlsOptions = {},
): UseAccountControlsResult {
  const store = options.store ?? calendarCacheStore;
  const cache = useCalendarCache({
    store,
    autoInit: options.autoInit ?? false,
    pollIntervalMs: null,
  });

  const [soloAccountId, setSoloAccountId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const sourceAccounts = options.accounts ?? cache.accounts;
  const sourceCalendars = options.calendars ?? cache.calendars;

  const orderedAccounts = useMemo(
    () => sortAccountsDeterministically(sourceAccounts),
    [sourceAccounts],
  );

  const effectiveSoloAccountId = useMemo(
    () => resolveSoloAccountId(orderedAccounts, soloAccountId),
    [orderedAccounts, soloAccountId],
  );

  const visibleAccounts = useMemo(
    () => getVisibleAccounts(orderedAccounts, effectiveSoloAccountId),
    [orderedAccounts, effectiveSoloAccountId],
  );

  const visibleAccountIds = useMemo(
    () => getVisibleAccountIds(orderedAccounts, effectiveSoloAccountId),
    [orderedAccounts, effectiveSoloAccountId],
  );

  const visibleSubCalendars = useMemo(
    () =>
      getVisibleSubCalendars(
        orderedAccounts,
        sourceCalendars,
        effectiveSoloAccountId,
      ),
    [orderedAccounts, sourceCalendars, effectiveSoloAccountId],
  );

  const onPatchError = options.onPatchError;

  const patchAccount = useCallback(
    async (accountId: string, patch: PatchAccountRequest) => {
      setActionError(null);
      try {
        return await store.patchAccount(accountId, patch);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to update account";
        setActionError(message);
        onPatchError?.(accountId, message);
        throw error;
      }
    },
    [store, onPatchError],
  );

  const toggleAccount = useCallback(
    (accountId: string) => {
      const plan = computeToggleAccountTransition(
        orderedAccounts,
        effectiveSoloAccountId,
        accountId,
      );
      setSoloAccountId(plan.nextSoloAccountId);
      for (const directive of plan.patches) {
        void patchAccount(directive.accountId, directive.patch).catch(() => {});
      }
    },
    [orderedAccounts, effectiveSoloAccountId, patchAccount],
  );

  const soloAccount = useCallback(
    (accountId: string) => {
      setSoloAccountId((current) =>
        computeSoloAccountTransition(orderedAccounts, current, accountId),
      );
    },
    [orderedAccounts],
  );

  const showAllAccounts = useCallback(async () => {
    setSoloAccountId(null);
    setActionError(null);
    const result = await applyShowAllPatches(orderedAccounts, (id, patch) =>
      store.patchAccount(id, patch),
    );
    if (result.errors.length > 0) {
      const msg = result.errors[0];
      setActionError(msg);
      if (result.failedAccountIds[0]) {
        onPatchError?.(result.failedAccountIds[0], msg);
      }
    }
  }, [orderedAccounts, store, onPatchError]);

  const clearActionError = useCallback(() => {
    setActionError(null);
  }, []);

  return {
    orderedAccounts,
    visibleAccounts,
    visibleAccountIds,
    visibleSubCalendars,
    soloAccountId,
    effectiveSoloAccountId,
    setSoloAccountId,
    toggleAccount,
    soloAccount,
    showAllAccounts,
    patchAccount,
    actionError,
    clearActionError,
  };
}
