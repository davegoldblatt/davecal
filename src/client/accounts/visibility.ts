import type {
  AccountRecord,
  PatchAccountRequest,
  SubCalendarRecord,
} from "../../types/calendar";

export interface AccountPatchDirective {
  accountId: string;
  patch: PatchAccountRequest;
}

export interface AccountTransitionPlan {
  nextSoloAccountId: string | null;
  patches: AccountPatchDirective[];
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function sortAccountsDeterministically(
  accounts: Iterable<AccountRecord>,
): AccountRecord[] {
  return Array.from(accounts).sort((a, b) => {
    const aMs = Date.parse(a.createdAt);
    const bMs = Date.parse(b.createdAt);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
      return aMs - bMs;
    }
    const createdCmp = compareCodeUnits(a.createdAt, b.createdAt);
    if (createdCmp !== 0) return createdCmp;

    const emailCmp = compareCodeUnits(
      a.email.toLowerCase(),
      b.email.toLowerCase(),
    );
    if (emailCmp !== 0) return emailCmp;

    return compareCodeUnits(a.id, b.id);
  });
}

export function resolveSoloAccountId(
  accounts: readonly AccountRecord[],
  soloAccountId: string | null,
): string | null {
  if (soloAccountId === null) {
    return null;
  }
  return accounts.some((account) => account.id === soloAccountId)
    ? soloAccountId
    : null;
}

export function isAccountVisible(
  account: AccountRecord,
  effectiveSoloAccountId: string | null,
): boolean {
  if (effectiveSoloAccountId !== null) {
    return account.id === effectiveSoloAccountId;
  }
  return account.enabled;
}

export function getVisibleAccounts(
  accounts: readonly AccountRecord[],
  soloAccountId: string | null,
): AccountRecord[] {
  const effectiveSolo = resolveSoloAccountId(accounts, soloAccountId);
  return sortAccountsDeterministically(accounts).filter((account) =>
    isAccountVisible(account, effectiveSolo),
  );
}

export function getVisibleAccountIds(
  accounts: readonly AccountRecord[],
  soloAccountId: string | null,
): Set<string> {
  const effectiveSolo = resolveSoloAccountId(accounts, soloAccountId);
  const visible = new Set<string>();
  for (const account of accounts) {
    if (isAccountVisible(account, effectiveSolo)) {
      visible.add(account.id);
    }
  }
  return visible;
}

export function getVisibleSubCalendars(
  accounts: readonly AccountRecord[],
  calendars: readonly SubCalendarRecord[],
  soloAccountId: string | null,
): SubCalendarRecord[] {
  const visibleAccountIds = getVisibleAccountIds(accounts, soloAccountId);
  return calendars.filter(
    (calendar) => calendar.visible && visibleAccountIds.has(calendar.accountId),
  );
}

export function getAccountByShortcutIndex(
  orderedAccounts: readonly AccountRecord[],
  shortcutIndex1To9: number,
): AccountRecord | null {
  if (!Number.isInteger(shortcutIndex1To9) || shortcutIndex1To9 < 1 || shortcutIndex1To9 > 9) {
    return null;
  }
  return orderedAccounts[shortcutIndex1To9 - 1] ?? null;
}

export function computeToggleAccountTransition(
  accounts: readonly AccountRecord[],
  soloAccountId: string | null,
  accountId: string,
): AccountTransitionPlan {
  const effectiveSolo = resolveSoloAccountId(accounts, soloAccountId);
  const target = accounts.find((account) => account.id === accountId);
  if (!target) {
    return { nextSoloAccountId: effectiveSolo, patches: [] };
  }

  if (effectiveSolo === null) {
    return {
      nextSoloAccountId: null,
      patches: [{ accountId, patch: { enabled: !target.enabled } }],
    };
  }

  if (effectiveSolo === accountId) {
    return {
      nextSoloAccountId: null,
      patches: [],
    };
  }

  return {
    nextSoloAccountId: null,
    patches: target.enabled ? [] : [{ accountId, patch: { enabled: true } }],
  };
}

export function computeSoloAccountTransition(
  accounts: readonly AccountRecord[],
  soloAccountId: string | null,
  accountId: string,
): string | null {
  const effectiveSolo = resolveSoloAccountId(accounts, soloAccountId);
  if (!accounts.some((account) => account.id === accountId)) {
    return effectiveSolo;
  }
  return effectiveSolo === accountId ? null : accountId;
}

export function computeShowAllTransition(
  accounts: readonly AccountRecord[],
): { nextSoloAccountId: null; patches: AccountPatchDirective[] } {
  const patches: AccountPatchDirective[] = [];
  for (const account of accounts) {
    if (!account.enabled) {
      patches.push({ accountId: account.id, patch: { enabled: true } });
    }
  }
  return {
    nextSoloAccountId: null,
    patches,
  };
}
