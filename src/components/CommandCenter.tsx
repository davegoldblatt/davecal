"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { AccountRecord, CalendarViewMode } from "../types/calendar";
import {
  buildCommandCenterItems,
  type CommandCenterItem,
} from "../client/keyboard/commands";
import { handleDialogTabTrap } from "../client/keyboard/focusTrap";

export interface CommandCenterProps {
  open: boolean;
  onClose: () => void;
  accounts: readonly AccountRecord[];
  viewMode: CalendarViewMode;
  nDays?: number;
  referenceDate?: Date;
  timeZone?: string;
  onJumpToDate: (date: Date, dateKey: string) => void;
  onToggleAccount: (accountId: string) => void;
  onSoloAccount: (accountId: string) => void;
  onShowAllAccounts: () => void;
  onSetView: (viewMode: CalendarViewMode, nDays?: number) => void;
  onToday: () => void;
  onSync: () => void;
  onOpenQuickCreate?: () => void;
  onOpenSearch?: () => void;
  onToggleSlots?: () => void;
  onToggleTimezoneGutter?: () => void;
  onToggleShortcutHud?: () => void;
  onJoinMeeting?: () => void;
}

const MODAL_TRANSITION_ACTIONS = new Set([
  "open-quick-create",
  "open-search",
  "toggle-shortcut-hud",
]);

export function CommandCenter(props: CommandCenterProps) {
  const {
    open,
    onClose,
    accounts,
    viewMode,
    nDays,
    referenceDate,
    timeZone,
    onJumpToDate,
    onToggleAccount,
    onSoloAccount,
    onShowAllAccounts,
    onSetView,
    onToday,
    onSync,
    onOpenQuickCreate,
    onOpenSearch,
    onToggleSlots,
    onToggleTimezoneGutter,
    onToggleShortcutHud,
    onJoinMeeting,
  } = props;

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const wasOpenRef = useRef(false);

  const items = useMemo(
    () =>
      open
        ? buildCommandCenterItems(query, {
            accounts,
            viewMode,
            nDays,
            referenceDate,
            timeZone,
          })
        : [],
    [open, query, accounts, viewMode, nDays, referenceDate, timeZone]
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (activeIndex >= items.length && items.length > 0) {
      setActiveIndex(items.length - 1);
    }
  }, [activeIndex, items.length]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      skipFocusRestoreRef.current = false;
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setActiveIndex(0);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    } else if (!open && wasOpenRef.current) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (!skipFocusRestoreRef.current && target?.isConnected) {
        requestAnimationFrame(() => target.focus());
      }
    }
    wasOpenRef.current = open;
  }, [open]);

  if (!open) return null;

  const runItem = (item: CommandCenterItem) => {
    skipFocusRestoreRef.current = MODAL_TRANSITION_ACTIONS.has(item.action.type);
    onClose();

    switch (item.action.type) {
      case "jump-date":
        onJumpToDate(item.action.date, item.action.dateKey);
        break;
      case "toggle-account":
        onToggleAccount(item.action.accountId);
        break;
      case "solo-account":
        onSoloAccount(item.action.accountId);
        break;
      case "show-all-accounts":
        onShowAllAccounts();
        break;
      case "set-view":
        onSetView(item.action.viewMode, item.action.nDays);
        break;
      case "today":
        onToday();
        break;
      case "sync":
        onSync();
        break;
      case "open-quick-create":
        onOpenQuickCreate?.();
        break;
      case "open-search":
        onOpenSearch?.();
        break;
      case "toggle-slots":
        onToggleSlots?.();
        break;
      case "toggle-timezone-gutter":
        onToggleTimezoneGutter?.();
        break;
      case "toggle-shortcut-hud":
        onToggleShortcutHud?.();
        break;
      case "join-meeting":
        onJoinMeeting?.();
        break;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.key === "Process" || e.keyCode === 229) {
      return;
    }

    if (e.key === "ArrowDown" || (e.ctrlKey && e.key.toLowerCase() === "n")) {
      e.preventDefault();
      e.stopPropagation();
      if (items.length > 0) {
        setActiveIndex((prev) => (prev + 1) % items.length);
      }
      return;
    }

    if (e.key === "ArrowUp" || (e.ctrlKey && e.key.toLowerCase() === "p")) {
      e.preventDefault();
      e.stopPropagation();
      if (items.length > 0) {
        setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
      }
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const chosen = items[activeIndex];
      if (chosen) {
        runItem(chosen);
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[14vh] backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Command Center"
      data-keyboard-modal="true"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.key === "Process" || e.keyCode === 229) {
          return;
        }
        handleDialogTabTrap(e, dialogRef.current);
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-white/15 bg-[#121621]/95 shadow-2xl shadow-black/70">
        <div className="flex items-center gap-3 border-b border-white/10 px-4 py-3.5">
          <span className="rounded bg-white/10 px-1.5 py-0.5 text-[11px] font-medium text-gray-300">
            Cmd+K
          </span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder='Jump to date ("march 14", "next tuesday"), toggle/solo account, switch view, or sync...'
            aria-label="Command Center query"
            aria-activedescendant={items[activeIndex] ? `cmd-item-${items[activeIndex].id}` : undefined}
            className="w-full bg-transparent text-sm text-gray-100 placeholder-gray-500 outline-none select-text"
          />
          {query.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="rounded px-1.5 py-0.5 text-xs text-gray-400 hover:bg-white/10 hover:text-gray-200"
            >
              Clear
            </button>
          )}
        </div>

        <div
          role="listbox"
          aria-label="Command results"
          className="max-h-[54vh] overflow-y-auto p-2"
        >
          {items.length === 0 ? (
            <div className="px-3 py-8 text-center text-sm text-gray-400">
              No matching commands or dates for &ldquo;{query}&rdquo;
            </div>
          ) : (
            items.map((item, idx) => {
              const isActive = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  id={`cmd-item-${item.id}`}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => runItem(item)}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                    isActive
                      ? "bg-blue-500/20 text-white ring-1 ring-blue-400/40"
                      : "text-gray-200 hover:bg-white/5"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    {item.colorHex ? (
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: item.colorHex }}
                      />
                    ) : (
                      <span className="shrink-0 rounded bg-white/8 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-gray-400">
                        {item.group}
                      </span>
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 truncate text-sm font-medium">
                        <span className="truncate">{item.title}</span>
                        {item.badge && (
                          <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium text-gray-300">
                            {item.badge}
                          </span>
                        )}
                      </div>
                      {item.subtitle && (
                        <div className="truncate text-xs text-gray-400">{item.subtitle}</div>
                      )}
                    </div>
                  </div>

                  {item.shortcut && item.shortcut.length > 0 && (
                    <div className="flex shrink-0 items-center gap-1">
                      {item.shortcut.map((k, keyIdx) => (
                        <kbd
                          key={`${item.id}-k-${keyIdx}`}
                          className="rounded border border-white/15 bg-white/10 px-1.5 py-0.5 font-mono text-[11px] text-gray-200"
                        >
                          {k}
                        </kbd>
                      ))}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-white/10 bg-black/20 px-4 py-2 text-[11px] text-gray-400">
          <span>↑/↓ navigate · Enter run · Esc close</span>
          <span>Natural dates powered by chrono</span>
        </div>
      </div>
    </div>
  );
}
