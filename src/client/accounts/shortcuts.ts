"use client";

import { useEffect } from "react";
import type { AccountRecord } from "../../types/calendar";
import { getAccountByShortcutIndex } from "./visibility";

export interface KeyboardEventTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

export interface KeyboardEventLike {
  code?: string;
  key: string;
  metaKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget | KeyboardEventTargetLike | null;
  preventDefault?: () => void;
}

export type AccountShortcutCommand =
  | { type: "toggle"; index: number }
  | { type: "solo"; index: number }
  | { type: "show-all" };

export interface AccountShortcutHandlers {
  toggleAccount: (accountId: string) => void;
  soloAccount: (accountId: string) => void;
  showAllAccounts: () => void;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
const MODAL_OR_EDITABLE_SELECTOR =
  '[contenteditable="true"], [role="dialog"], [aria-modal="true"], [data-davecal-modal="true"]';

export function isEditableOrModalTarget(
  target: EventTarget | KeyboardEventTargetLike | null | undefined,
): boolean {
  if (!target || typeof target !== "object") {
    return false;
  }
  const el = target as KeyboardEventTargetLike;
  if (el.isContentEditable) {
    return true;
  }
  const tagName = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (EDITABLE_TAGS.has(tagName)) {
    return true;
  }
  if (typeof el.closest === "function" && el.closest(MODAL_OR_EDITABLE_SELECTOR)) {
    return true;
  }
  return false;
}

export function extractShortcutDigit(event: KeyboardEventLike): number | null {
  if (typeof event.code === "string" && event.code.length > 0) {
    const match = /^Digit([0-9])$/.exec(event.code);
    return match ? Number(match[1]) : null;
  }
  if (/^[0-9]$/.test(event.key)) {
    return Number(event.key);
  }
  return null;
}

export function matchAccountShortcut(
  event: KeyboardEventLike,
): AccountShortcutCommand | null {
  if (event.defaultPrevented || event.repeat) {
    return null;
  }
  if (event.ctrlKey || event.shiftKey) {
    return null;
  }
  if (isEditableOrModalTarget(event.target)) {
    return null;
  }

  const digit = extractShortcutDigit(event);
  if (digit === null) {
    return null;
  }

  if (event.metaKey && !event.altKey) {
    if (digit === 0) {
      return { type: "show-all" };
    }
    return { type: "toggle", index: digit };
  }

  if (event.altKey && !event.metaKey && digit >= 1 && digit <= 9) {
    return { type: "solo", index: digit };
  }

  return null;
}

export function dispatchAccountShortcut(
  event: KeyboardEventLike,
  orderedAccounts: readonly AccountRecord[],
  handlers: AccountShortcutHandlers,
): boolean {
  const command = matchAccountShortcut(event);
  if (!command) {
    return false;
  }

  if (command.type === "show-all") {
    event.preventDefault?.();
    handlers.showAllAccounts();
    return true;
  }

  const targetAccount = getAccountByShortcutIndex(orderedAccounts, command.index);
  if (!targetAccount) {
    return false;
  }

  event.preventDefault?.();
  if (command.type === "toggle") {
    handlers.toggleAccount(targetAccount.id);
  } else {
    handlers.soloAccount(targetAccount.id);
  }
  return true;
}

export function useAccountShortcuts(
  orderedAccounts: readonly AccountRecord[],
  handlers: AccountShortcutHandlers,
  enabled = true,
): void {
  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      dispatchAccountShortcut(event, orderedAccounts, handlers);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [enabled, orderedAccounts, handlers]);
}
