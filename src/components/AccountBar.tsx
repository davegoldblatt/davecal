"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ACCOUNT_COLOR_PALETTE,
  type AccountRecord,
  type PatchAccountRequest,
  type SubCalendarRecord,
} from "../types/calendar";
import { useAccountControls } from "../client/accounts/useAccountControls";
import { useAccountShortcuts } from "../client/accounts/shortcuts";
import {
  isAccountVisible,
  resolveSoloAccountId,
  sortAccountsDeterministically,
} from "../client/accounts/visibility";
import { useCalendarCache } from "../client/cache/useCalendarCache";
import {
  BASELINE_VARIANT,
  resolveAccountChordFromColorHex,
  resolveAccountIndicatorColors,
  type VariantSpec,
} from "../client/theme/variants";

export interface AccountBarProps {
  accounts?: AccountRecord[];
  calendars?: SubCalendarRecord[];
  soloAccountId?: string | null;
  isSyncing?: boolean;
  lastSyncedAt?: string | null;
  syncError?: string | null;
  variantSpec?: VariantSpec;
  dismissSeq?: number;
  onOpenAccountChange?: (open: boolean) => void;
  onToggleAccount?: (accountId: string) => void;
  onSoloAccount?: (accountId: string) => void;
  onShowAllAccounts?: () => void;
  onPatchAccount?: (
    accountId: string,
    patch: PatchAccountRequest,
  ) => Promise<unknown> | void;
  onSync?: () => Promise<void> | void;
  onAddAccount?: () => void;
  onReconnectAccount?: (email: string) => void;
  addAccountHref?: string;
  enableGlobalShortcuts?: boolean;
  className?: string;
}

export function buildAccountReconnectHref(
  baseHref: string,
  email: string,
): string {
  const separator = baseHref.includes("?") ? "&" : "?";
  return `${baseHref}${separator}login_hint=${encodeURIComponent(email)}`;
}

function sanitizeColorHex(colorHex: string): string {
  return /^#[0-9a-fA-F]{6}$/.test(colorHex)
    ? colorHex
    : ACCOUNT_COLOR_PALETTE[0];
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortSubCalendars(
  calendars: readonly SubCalendarRecord[],
): SubCalendarRecord[] {
  return calendars.slice().sort((a, b) => {
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    const summaryCmp = compareText(a.summary, b.summary);
    if (summaryCmp !== 0) return summaryCmp;
    return compareText(a.id, b.id);
  });
}

export function AccountBar({
  accounts: accountsProp,
  calendars: calendarsProp,
  soloAccountId: soloAccountIdProp,
  isSyncing: isSyncingProp,
  lastSyncedAt: lastSyncedAtProp,
  syncError: syncErrorProp,
  variantSpec = BASELINE_VARIANT,
  dismissSeq = 0,
  onOpenAccountChange,
  onToggleAccount,
  onSoloAccount,
  onShowAllAccounts,
  onPatchAccount,
  onSync,
  onAddAccount,
  onReconnectAccount,
  addAccountHref = "/api/accounts/oauth/start",
  enableGlobalShortcuts = false,
  className = "",
}: AccountBarProps) {
  const isControlledData = accountsProp !== undefined;
  const cache = useCalendarCache({
    autoInit: !isControlledData,
    pollIntervalMs: isControlledData ? null : undefined,
  });
  const controls = useAccountControls({
    autoInit: false,
    accounts: accountsProp,
    calendars: calendarsProp,
  });

  const rawAccounts = accountsProp ?? cache.accounts;
  const rawCalendars = calendarsProp ?? cache.calendars;
  const isSyncing = isSyncingProp ?? cache.isSyncing;
  const lastSyncedAt = lastSyncedAtProp ?? cache.lastSyncedAt;
  const syncError = syncErrorProp ?? cache.syncError;

  const orderedAccounts = useMemo(
    () => sortAccountsDeterministically(rawAccounts),
    [rawAccounts],
  );

  const rawSoloId =
    soloAccountIdProp !== undefined ? soloAccountIdProp : controls.soloAccountId;
  const effectiveSoloId = useMemo(
    () => resolveSoloAccountId(orderedAccounts, rawSoloId),
    [orderedAccounts, rawSoloId],
  );

  const handleToggle = onToggleAccount ?? controls.toggleAccount;
  const handleSolo = onSoloAccount ?? controls.soloAccount;
  const handleShowAll = onShowAllAccounts ?? controls.showAllAccounts;

  const shortcutHandlers = useMemo(
    () => ({
      toggleAccount: handleToggle,
      soloAccount: handleSolo,
      showAllAccounts: handleShowAll,
    }),
    [handleToggle, handleSolo, handleShowAll],
  );

  useAccountShortcuts(orderedAccounts, shortcutHandlers, enableGlobalShortcuts);

  const [openAccountId, setOpenAccountId] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState<string>("");
  const [calendarsExpanded, setCalendarsExpanded] = useState<boolean>(true);
  const [popoverError, setPopoverError] = useState<string | null>(null);
  const [popoverLeftPx, setPopoverLeftPx] = useState<number>(12);

  const onOpenAccountChangeRef = useRef(onOpenAccountChange);
  onOpenAccountChangeRef.current = onOpenAccountChange;
  const prevDismissSeqRef = useRef(dismissSeq);

  useEffect(() => {
    if (prevDismissSeqRef.current !== dismissSeq) {
      prevDismissSeqRef.current = dismissSeq;
      setOpenAccountId(null);
    }
  }, [dismissSeq]);

  useEffect(() => {
    onOpenAccountChangeRef.current?.(openAccountId !== null);
  }, [openAccountId]);

  useEffect(() => {
    return () => {
      onOpenAccountChangeRef.current?.(false);
    };
  }, []);

  const headerRef = useRef<HTMLElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const pillRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const openAccount = useMemo(
    () => orderedAccounts.find((a) => a.id === openAccountId) ?? null,
    [orderedAccounts, openAccountId],
  );

  useEffect(() => {
    if (!openAccountId) {
      return;
    }
    if (!openAccount) {
      setOpenAccountId(null);
      return;
    }

    const updatePopoverPosition = () => {
      const headerEl = headerRef.current;
      const pillEl = pillRefs.current.get(openAccountId);
      if (!headerEl || !pillEl) {
        return;
      }
      const headerRect = headerEl.getBoundingClientRect();
      const pillRect = pillEl.getBoundingClientRect();
      const popoverWidth = 288; // w-72
      const rawLeft = pillRect.left - headerRect.left;
      const maxLeft = Math.max(12, headerRect.width - popoverWidth - 12);
      setPopoverLeftPx(Math.max(12, Math.min(rawLeft, maxLeft)));
    };

    updatePopoverPosition();

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      const pillEl = pillRefs.current.get(openAccountId);
      if (
        target &&
        popoverRef.current &&
        !popoverRef.current.contains(target) &&
        !(pillEl && pillEl.contains(target))
      ) {
        setOpenAccountId(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.stopPropagation();
        setOpenAccountId(null);
      }
    };

    const rowEl = rowRef.current;
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", updatePopoverPosition);
    rowEl?.addEventListener("scroll", updatePopoverPosition, { passive: true });
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", updatePopoverPosition);
      rowEl?.removeEventListener("scroll", updatePopoverPosition);
    };
  }, [openAccountId, openAccount]);

  const calendarsByAccount = useMemo(() => {
    const grouped = new Map<string, SubCalendarRecord[]>();
    for (const cal of rawCalendars) {
      const list = grouped.get(cal.accountId) ?? [];
      list.push(cal);
      grouped.set(cal.accountId, list);
    }
    for (const [accId, list] of grouped.entries()) {
      grouped.set(accId, sortSubCalendars(list));
    }
    return grouped;
  }, [rawCalendars]);

  async function applyPatch(accountId: string, patch: PatchAccountRequest) {
    setPopoverError(null);
    try {
      if (onPatchAccount) {
        await onPatchAccount(accountId, patch);
      } else {
        await controls.patchAccount(accountId, patch);
      }
    } catch (error) {
      setPopoverError(
        error instanceof Error ? error.message : "Failed to save account setting",
      );
    }
  }

  function openPopoverFor(account: AccountRecord) {
    if (openAccountId === account.id) {
      setOpenAccountId(null);
      return;
    }
    setOpenAccountId(account.id);
    setDraftLabel(account.shortLabel);
    setCalendarsExpanded(true);
    setPopoverError(null);
  }

  function commitLabel(account: AccountRecord) {
    const trimmed = draftLabel.trim();
    if (!trimmed) {
      setDraftLabel(account.shortLabel);
      return;
    }
    if (trimmed === account.shortLabel) {
      return;
    }
    void applyPatch(account.id, { shortLabel: trimmed });
  }

  function handleSyncClick() {
    if (onSync) {
      void onSync();
    } else {
      void cache.syncNow(true);
    }
  }

  const accountsWithSyncError = useMemo(
    () =>
      orderedAccounts.filter(
        (account) => Boolean(account.syncError && account.syncError.trim()),
      ),
    [orderedAccounts],
  );
  const hasSyncIssue = Boolean(syncError) || accountsWithSyncError.length > 0;
  const effectiveError = popoverError ?? controls.actionError ?? syncError;
  const sharedAccountSyncError = useMemo(() => {
    if (accountsWithSyncError.length === 0) return null;
    const uniqueMessages = new Set(
      accountsWithSyncError.map((account) => account.syncError?.trim() ?? ""),
    );
    return uniqueMessages.size === 1
      ? (accountsWithSyncError[0]?.syncError?.trim() ?? null)
      : null;
  }, [accountsWithSyncError]);

  const openAccountColorHex = openAccount
    ? sanitizeColorHex(openAccount.colorHex)
    : ACCOUNT_COLOR_PALETTE[0];
  const openAccountLabel = openAccount
    ? openAccount.shortLabel || openAccount.displayName || openAccount.email
    : "";
  const openAccountCalendars = openAccount
    ? (calendarsByAccount.get(openAccount.id) ?? [])
    : [];

  return (
    <header
      ref={headerRef}
      aria-label="Connected Google Accounts"
      className={`relative z-30 flex flex-col gap-1.5 border-b border-[var(--dc-header-border)] bg-[var(--dc-acct-bg)] px-3 py-2 text-xs text-[var(--dc-acct-ink)] backdrop-blur ${className}`}
    >
      <div className="flex items-center justify-between gap-3">
        <div
          ref={rowRef}
          className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto"
        >
          {orderedAccounts.length === 0 ? (
            <span className="px-2 py-1 text-[var(--dc-acct-muted)]">
              No Google accounts connected yet
            </span>
          ) : (
            orderedAccounts.map((account, index) => {
              const visible = isAccountVisible(account, effectiveSoloId);
              const isSoloed = effectiveSoloId === account.id;
              const colorHex = sanitizeColorHex(account.colorHex);
              const indicator = resolveAccountIndicatorColors(
                variantSpec,
                colorHex,
                variantSpec.canvas.accountBarBg,
              );
              const label =
                account.shortLabel || account.displayName || account.email;
              const shortcutIndex = index < 9 ? index + 1 : null;
              const isOpen = openAccountId === account.id;
              const hasAccountError = Boolean(account.syncError?.trim());
              const baseTooltip =
                shortcutIndex !== null
                  ? `${account.email} — Click or Cmd+${shortcutIndex} to toggle · Option-click or Opt+${shortcutIndex} to solo`
                  : `${account.email} — Click to toggle · Option-click to solo`;

              return (
                <div
                  key={account.id}
                  ref={(el) => {
                    if (el) {
                      pillRefs.current.set(account.id, el);
                    } else {
                      pillRefs.current.delete(account.id);
                    }
                  }}
                  className="relative shrink-0"
                >
                  <div
                    className={`inline-flex items-center rounded-md border transition-colors ${
                      hasAccountError
                        ? visible
                          ? "border-rose-500/45 bg-rose-500/[0.08] text-[var(--dc-acct-ink)]"
                          : "border-rose-500/30 bg-rose-500/[0.04] text-[var(--dc-acct-muted)] opacity-75"
                        : visible
                          ? "border-[var(--dc-acct-ctrl-border)] bg-[var(--dc-acct-ctrl-bg)] text-[var(--dc-acct-ink)]"
                          : "border-[var(--dc-acct-ctrl-border)] bg-transparent text-[var(--dc-acct-muted)] opacity-65"
                    }`}
                    style={
                      isSoloed
                        ? { boxShadow: `0 0 0 1.5px ${indicator.ringColor}` }
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      data-account-id={account.id}
                      data-account-index={shortcutIndex ?? undefined}
                      aria-pressed={visible}
                      onClick={(event) => {
                        if (event.altKey) {
                          handleSolo(account.id);
                        } else {
                          handleToggle(account.id);
                        }
                      }}
                      title={
                        hasAccountError
                          ? `${baseTooltip} · Sync error: ${account.syncError}`
                          : baseTooltip
                      }
                      className="dc-header-focusable inline-flex items-center gap-1.5 rounded-l-md px-2 py-1 text-left font-medium hover:bg-[var(--dc-acct-ctrl-hover-bg)]"
                    >
                      <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 shrink-0 rounded-full border"
                        style={{
                          backgroundColor: visible ? indicator.coreBg : "transparent",
                          borderColor: indicator.ringColor,
                        }}
                      />
                      {shortcutIndex !== null && (
                        <span className="font-mono text-[10px] text-[var(--dc-acct-muted)]">
                          {shortcutIndex}
                        </span>
                      )}
                      <span className="max-w-[140px] truncate">{label}</span>
                      {isSoloed && (
                        <span
                          className="rounded px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wider"
                          style={{
                            backgroundColor: indicator.badgeBg,
                            color: indicator.badgeInk,
                          }}
                        >
                          Solo
                        </span>
                      )}
                      {hasAccountError && (
                        <span
                          title={`Sync error: ${account.syncError}`}
                          aria-label={`Sync error for ${label}`}
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500"
                        />
                      )}
                    </button>

                    <button
                      type="button"
                      aria-label={`Configure ${label}`}
                      aria-expanded={isOpen}
                      aria-haspopup="dialog"
                      onClick={() => openPopoverFor(account)}
                      className="dc-header-focusable inline-flex items-center justify-center rounded-r-md border-l border-[var(--dc-acct-ctrl-border)] px-1.5 py-1 text-[var(--dc-acct-muted)] hover:bg-[var(--dc-acct-ctrl-hover-bg)] hover:text-[var(--dc-acct-ink)]"
                    >
                      <svg
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        className="h-3 w-3"
                        aria-hidden="true"
                      >
                        <path
                          d="M4 6l4 4 4-4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {effectiveSoloId !== null && (
            <button
              type="button"
              onClick={() => void handleShowAll()}
              className="dc-header-focusable rounded-md border border-[var(--dc-acct-ctrl-border)] bg-[var(--dc-acct-ctrl-bg)] px-2 py-1 text-[11px] font-medium text-[var(--dc-acct-ink)] hover:bg-[var(--dc-acct-ctrl-hover-bg)]"
              title="Show all accounts (Cmd+0)"
            >
              Show All (⌘0)
            </button>
          )}

          {effectiveError && !openAccountId && (
            <span
              role="status"
              title={effectiveError}
              className="max-w-[160px] truncate rounded border border-rose-500/40 bg-rose-950/85 px-2 py-0.5 text-[11px] text-rose-200"
            >
              {effectiveError}
            </span>
          )}

          <button
            type="button"
            onClick={handleSyncClick}
            disabled={isSyncing}
            title={
              accountsWithSyncError.length > 0
                ? `${accountsWithSyncError.length} account${accountsWithSyncError.length === 1 ? "" : "s"} paused — reconnect to resume syncing${lastSyncedAt ? ` (last synced ${lastSyncedAt})` : ""}`
                : lastSyncedAt
                  ? `Last synced ${lastSyncedAt}`
                  : "Sync all connected accounts"
            }
            className="dc-header-focusable inline-flex items-center gap-1.5 rounded-md border border-[var(--dc-acct-ctrl-border)] bg-[var(--dc-acct-ctrl-bg)] px-2.5 py-1 font-medium text-[var(--dc-acct-ink)] hover:bg-[var(--dc-acct-ctrl-hover-bg)] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span
              aria-hidden="true"
              className={`inline-block h-1.5 w-1.5 rounded-full ${
                hasSyncIssue
                  ? "bg-rose-400"
                  : isSyncing
                    ? "animate-pulse bg-amber-400"
                    : "bg-emerald-400"
              }`}
            />
            <span>{isSyncing ? "Syncing..." : "Sync"}</span>
          </button>

          {onAddAccount ? (
            <button
              type="button"
              onClick={onAddAccount}
              className="dc-header-focusable rounded-md border border-[var(--dc-acct-ctrl-border)] bg-[var(--dc-acct-ctrl-bg)] px-2.5 py-1 font-medium text-[var(--dc-acct-ink)] hover:bg-[var(--dc-acct-ctrl-hover-bg)]"
            >
              + Add Account
            </button>
          ) : (
            <a
              href={addAccountHref}
              className="dc-header-focusable rounded-md border border-[var(--dc-acct-ctrl-border)] bg-[var(--dc-acct-ctrl-bg)] px-2.5 py-1 font-medium text-[var(--dc-acct-ink)] hover:bg-[var(--dc-acct-ctrl-hover-bg)]"
            >
              + Add Account
            </a>
          )}
        </div>
      </div>

      {accountsWithSyncError.length > 0 && (
        <div
          role="alert"
          data-testid="account-sync-error-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-500/45 bg-rose-950/90 px-2.5 py-1.5 text-[11px] text-rose-100"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-rose-400"
            />
            <span className="truncate">
              {accountsWithSyncError.length === 1 ? (
                <>
                  <strong className="font-semibold text-rose-50">
                    Sync paused for{" "}
                    {accountsWithSyncError[0].shortLabel ||
                      accountsWithSyncError[0].email}
                    :
                  </strong>{" "}
                  {accountsWithSyncError[0].syncError}
                </>
              ) : (
                <>
                  <strong className="font-semibold text-rose-50">
                    Sync paused for {accountsWithSyncError.length} accounts
                    {sharedAccountSyncError ? ":" : "."}
                  </strong>
                  {sharedAccountSyncError
                    ? ` ${sharedAccountSyncError}`
                    : " Reconnect accounts below to resume syncing."}
                </>
              )}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {accountsWithSyncError.map((account) => {
              const label =
                account.shortLabel || account.displayName || account.email;
              const reconnectHref = buildAccountReconnectHref(
                addAccountHref,
                account.email,
              );
              return onReconnectAccount ? (
                <button
                  key={account.id}
                  type="button"
                  onClick={() => onReconnectAccount(account.email)}
                  title={`Reconnect ${account.email}`}
                  className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 font-medium text-rose-50 hover:bg-rose-500/30"
                >
                  Reconnect {label}
                </button>
              ) : (
                <a
                  key={account.id}
                  href={reconnectHref}
                  title={`Reconnect ${account.email}`}
                  className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 font-medium text-rose-50 hover:bg-rose-500/30"
                >
                  Reconnect {label}
                </a>
              );
            })}
          </div>
        </div>
      )}

      {openAccount && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-modal="false"
          aria-label={`${openAccountLabel} settings`}
          data-davecal-modal="true"
          data-keyboard-modal="true"
          style={{ left: `${popoverLeftPx}px` }}
          className="absolute top-full z-50 mt-1.5 w-72 rounded-lg border border-[var(--dc-panel-border)] bg-[var(--dc-panel-bg)] p-3 text-xs text-[var(--dc-panel-ink)] shadow-2xl"
        >
          <div className="mb-2.5 flex items-start justify-between gap-2 border-b border-[var(--dc-subtle-border)] pb-2">
            <div className="min-w-0">
              <div className="truncate font-semibold text-[var(--dc-panel-ink)]">
                {openAccount.displayName || openAccountLabel}
              </div>
              <div className="truncate text-[11px] text-[var(--dc-panel-muted)]">
                {openAccount.email}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOpenAccountId(null)}
              aria-label="Close account settings"
              className="dc-focusable rounded px-1.5 py-0.5 text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
            >
              ✕
            </button>
          </div>

          {openAccount.syncError && (
            <div
              role="alert"
              className="mb-3 rounded-md border border-rose-500/45 bg-rose-950/90 p-2 text-[11px] text-rose-100"
            >
              <div className="font-semibold text-rose-50">Sync paused</div>
              <div className="mt-0.5 break-words text-rose-200/90">
                {openAccount.syncError}
              </div>
              {onReconnectAccount ? (
                <button
                  type="button"
                  onClick={() => onReconnectAccount(openAccount.email)}
                  className="mt-2 w-full rounded border border-rose-400/50 bg-rose-500/25 px-2 py-1 text-center font-medium text-rose-50 hover:bg-rose-500/35"
                >
                  Reconnect Google Account
                </button>
              ) : (
                <a
                  href={buildAccountReconnectHref(
                    addAccountHref,
                    openAccount.email,
                  )}
                  className="mt-2 block w-full rounded border border-rose-400/50 bg-rose-500/25 px-2 py-1 text-center font-medium text-rose-50 hover:bg-rose-500/35"
                >
                  Reconnect Google Account
                </a>
              )}
            </div>
          )}

          <form
            onSubmit={(event) => {
              event.preventDefault();
              commitLabel(openAccount);
            }}
            className="mb-3"
          >
            <label
              htmlFor={`account-label-${openAccount.id}`}
              className="mb-1 block text-[11px] font-medium text-[var(--dc-panel-muted)]"
            >
              Short Label
            </label>
            <div className="flex items-center gap-1.5">
              <input
                id={`account-label-${openAccount.id}`}
                type="text"
                value={draftLabel}
                maxLength={24}
                onChange={(event) => setDraftLabel(event.target.value)}
                onBlur={() => commitLabel(openAccount)}
                className="dc-themed-input w-full rounded border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-2 py-1 text-xs text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
              />
              <button
                type="submit"
                className="dc-focusable shrink-0 rounded border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-1 text-[11px] font-medium text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
              >
                Save
              </button>
            </div>
          </form>

          <div className="mb-3">
            <div className="mb-1.5 text-[11px] font-medium text-[var(--dc-panel-muted)]">
              Account Color
            </div>
            <div className="grid grid-cols-8 gap-1.5">
              {ACCOUNT_COLOR_PALETTE.map((hex) => {
                const selected =
                  openAccountColorHex.toUpperCase() === hex.toUpperCase();
                const chord = resolveAccountChordFromColorHex(variantSpec, hex);
                const isClassic = variantSpec.id === "baseline";
                return (
                  <button
                    key={hex}
                    type="button"
                    aria-label={
                      isClassic
                        ? `Select color ${hex}`
                        : `Select color ${hex} (${chord.name})`
                    }
                    title={isClassic ? hex : `${chord.name} (${hex})`}
                    aria-pressed={selected}
                    onClick={() =>
                      void applyPatch(openAccount.id, { colorHex: hex })
                    }
                    className="dc-focusable relative flex h-6 w-6 items-center justify-center rounded-full border transition-transform hover:scale-105"
                    style={
                      isClassic
                        ? {
                            backgroundColor: hex,
                            borderColor: selected
                              ? "var(--dc-panel-ink)"
                              : "rgba(255,255,255,0.22)",
                            boxShadow: selected
                              ? "0 0 0 1.5px var(--dc-panel-bg), 0 0 0 3px var(--dc-focus-ring)"
                              : undefined,
                          }
                        : {
                            backgroundColor: chord.fill,
                            borderColor: chord.perimeter,
                            boxShadow: selected
                              ? "0 0 0 1.5px var(--dc-panel-bg), 0 0 0 3px var(--dc-focus-ring)"
                              : undefined,
                          }
                    }
                  >
                    {!isClassic && (
                      <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 rounded-full border"
                        style={{
                          backgroundColor: chord.edge,
                          borderColor:
                            chord.lining !== chord.edge
                              ? chord.lining
                              : chord.ink,
                        }}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="border-t border-[var(--dc-subtle-border)] pt-2">
            <button
              type="button"
              aria-expanded={calendarsExpanded}
              onClick={() => setCalendarsExpanded((prev) => !prev)}
              className="dc-focusable flex w-full items-center justify-between rounded py-1 text-left text-[11px] font-medium text-[var(--dc-panel-ink)]"
            >
              <span>Calendars ({openAccountCalendars.length})</span>
              <span>{calendarsExpanded ? "▾" : "▸"}</span>
            </button>

            {calendarsExpanded && (
              <div className="mt-1.5 max-h-48 space-y-1.5 overflow-y-auto pr-0.5">
                {openAccountCalendars.length === 0 ? (
                  <div className="text-[11px] text-[var(--dc-panel-muted)]">
                    No sub-calendars synced yet
                  </div>
                ) : (
                  openAccountCalendars.map((cal) => (
                    <div
                      key={cal.id}
                      className="flex items-center justify-between gap-2 rounded border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-1"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[11px] text-[var(--dc-panel-ink)]">
                          {cal.summary}
                        </div>
                        {cal.primary && (
                          <span className="text-[10px] text-[var(--dc-panel-muted)]">
                            Primary
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2 text-[11px]">
                        <label className="inline-flex cursor-pointer items-center gap-1 text-[var(--dc-panel-ink)]">
                          <input
                            type="checkbox"
                            checked={cal.visible}
                            onChange={() =>
                              void applyPatch(openAccount.id, {
                                calendars: [
                                  {
                                    id: cal.id,
                                    visible: !cal.visible,
                                  },
                                ],
                              })
                            }
                            className="rounded border-[var(--dc-input-border)] bg-[var(--dc-input-bg)]"
                          />
                          <span>Visible</span>
                        </label>
                        <label className="inline-flex cursor-pointer items-center gap-1 text-[var(--dc-panel-muted)]">
                          <input
                            type="checkbox"
                            checked={cal.muted}
                            onChange={() =>
                              void applyPatch(openAccount.id, {
                                calendars: [
                                  { id: cal.id, muted: !cal.muted },
                                ],
                              })
                            }
                            className="rounded border-[var(--dc-input-border)] bg-[var(--dc-input-bg)]"
                          />
                          <span>Muted</span>
                        </label>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {popoverError && (
            <div
              role="alert"
              className="mt-2 rounded border border-rose-500/45 bg-rose-950/90 px-2 py-1 text-[11px] text-rose-200"
            >
              {popoverError}
            </div>
          )}
        </div>
      )}
    </header>
  );
}
