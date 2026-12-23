import type {
  AccountRecord,
  CalendarViewMode,
  MergedCalendarEvent,
  ResponseStatus,
} from "../../types/calendar";
import { stepAnchorDate } from "./dates";
import {
  findEventByMergeKey,
  resolveJoinableMeeting,
  resolveRsvpTarget,
  stepFocusedEvent,
} from "./events";

export type ActiveOverlay =
  | "none"
  | "command-center"
  | "search"
  | "shortcut-hud"
  | "theme-gallery"
  | "quick-create"
  | "event-popover"
  | "slots"
  | "external-modal";

export interface KeyboardEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
}

export interface KeyboardDispatchContext {
  viewMode: CalendarViewMode;
  nDays?: number;
  anchorDate: Date;
  timeZone?: string;
  visibleEvents: readonly MergedCalendarEvent[];
  allEvents?: readonly MergedCalendarEvent[];
  accounts: readonly AccountRecord[];
  focusedMergeKey: string | null;
  selectedMergeKey: string | null;
  preferredRsvpAccountId?: string | null;
  preferredRsvpEventId?: string | null;
  preferredRsvpSubCalendarId?: string | null;
  activeOverlay: ActiveOverlay;
  isEditableTarget?: boolean;
  isInteractiveControl?: boolean;
  isModalOpen?: boolean;
  isSlotsActive?: boolean;
  isEventDragActive?: boolean;
  isPointerGestureActive?: boolean;
  now?: Date;
}

export type VimcalKeyboardAction =
  | { type: "step-period"; direction: -1 | 1; nextAnchorDate: Date }
  | { type: "focus-event"; direction: -1 | 1; event: MergedCalendarEvent }
  | { type: "today" }
  | { type: "set-view"; viewMode: CalendarViewMode; nDays?: number }
  | { type: "open-quick-create" }
  | { type: "toggle-slots" }
  | { type: "exit-slots" }
  | { type: "toggle-timezone-gutter" }
  | { type: "open-search" }
  | { type: "close-search" }
  | {
      type: "join-meeting";
      event: MergedCalendarEvent;
      url: string;
      source: "selected" | "active" | "upcoming";
    }
  | { type: "no-meeting-link"; event: MergedCalendarEvent | null }
  | {
      type: "rsvp-event";
      mergeKey: string;
      accountId: string;
      eventId: string;
      subCalendarId?: string;
      responseStatus: Extract<ResponseStatus, "accepted" | "declined" | "tentative">;
    }
  | { type: "open-event"; event: MergedCalendarEvent }
  | { type: "edit-event"; event: MergedCalendarEvent }
  | { type: "delete-event"; event: MergedCalendarEvent }
  | { type: "toggle-shortcut-hud" }
  | { type: "close-shortcut-hud" }
  | { type: "toggle-theme-gallery" }
  | { type: "close-theme-gallery" }
  | { type: "toggle-command-center" }
  | { type: "close-command-center" }
  | { type: "clear-selection" }
  | { type: "toggle-account"; accountId: string; accountIndex: number }
  | { type: "solo-account"; accountId: string; accountIndex: number }
  | { type: "show-all-accounts" }
  | { type: "sync" }
  | { type: "cancel-event-drag" }
  | { type: "suppress-during-drag" };

/**
 * Inspect a DOM event target (or activeElement) to suppress calendar shortcuts inside
 * text inputs, contenteditable regions, and form modals (including Quick Create and Cmd+K).
 */
export function isEditableDomTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };

  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }

  if (el.isContentEditable === true) {
    return true;
  }

  const contentEditableAttr = el.getAttribute?.("contenteditable");
  if (
    typeof contentEditableAttr === "string" &&
    contentEditableAttr.toLowerCase() !== "false"
  ) {
    return true;
  }

  if (
    typeof el.closest === "function" &&
    el.closest(
      'input, textarea, select, form, [contenteditable]:not([contenteditable="false"]), [aria-modal="true"], [data-keyboard-modal="true"], [data-keyboard-suppress="true"]'
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Detect interactive non-text controls (buttons, links, menu items, tabs) so `Enter`
 * activates the focused control instead of hijacking focus for grid event opening.
 */
export function isInteractiveDomControl(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    closest?: (selector: string) => unknown;
    tagName?: string;
    getAttribute?: (name: string) => string | null;
    hasAttribute?: (name: string) => boolean;
  };

  if (typeof el.closest === "function") {
    if (el.closest('[data-calendar-event="true"]')) {
      return false;
    }
    if (
      el.closest(
        'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="option"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"]'
      )
    ) {
      return true;
    }
    return false;
  }

  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "BUTTON" || tag === "SUMMARY") return true;
  if (tag === "A" && el.hasAttribute?.("href")) return true;
  const role = el.getAttribute?.("role")?.toLowerCase();
  return Boolean(
    role &&
      (role === "button" ||
        role === "link" ||
        role === "menuitem" ||
        role === "option" ||
        role === "tab" ||
        role === "switch" ||
        role === "checkbox" ||
        role === "radio")
  );
}

/**
 * Resolve numeric digit `0..9` from `KeyboardEvent.code` first (critical on macOS where
 * `Opt+1..9` replaces `e.key` with symbols like `¡`, `™`, `£`) and fall back to `e.key`.
 */
export function extractDigitKey(event: Pick<KeyboardEventLike, "key" | "code">): number | null {
  if (event.code && /^Digit[0-9]$/.test(event.code)) {
    return Number(event.code.slice(5));
  }
  if (/^[0-9]$/.test(event.key)) {
    return Number(event.key);
  }
  return null;
}

function isRepeatableNavigationKey(event: KeyboardEventLike): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
    return false;
  }
  const lower = event.key.toLowerCase();
  return (
    lower === "h" ||
    lower === "l" ||
    lower === "j" ||
    lower === "k" ||
    event.key === "ArrowLeft" ||
    event.key === "ArrowRight" ||
    event.key === "ArrowDown" ||
    event.key === "ArrowUp"
  );
}

/**
 * Pure keymap dispatcher deciding the single owner and action for any keydown event.
 */
export function dispatchKeyboardAction(
  event: KeyboardEventLike,
  context: KeyboardDispatchContext
): VimcalKeyboardAction | null {
  if (event.defaultPrevented || event.isComposing || event.key === "Process") {
    return null;
  }

  // While an event drag gesture is actively engaged, Escape cancels the drag in this single
  // capture-phase owner and all other keys (including Enter/Space native button activation and
  // calendar shortcuts) are suppressed until the pointer gesture ends.
  if (context.isEventDragActive) {
    const hasMod = event.metaKey || event.ctrlKey || event.altKey;
    if (!hasMod && !event.shiftKey && event.key === "Escape") {
      return { type: "cancel-event-drag" };
    }
    return { type: "suppress-during-drag" };
  }

  // Prevent held keys from toggling accounts, overlays, RSVPs, or deletes repeatedly;
  // allow hold-to-repeat only for period and event navigation keys.
  if (event.repeat && !isRepeatableNavigationKey(event)) {
    return null;
  }

  const keyLower = event.key.toLowerCase();
  const hasPrimaryMod = (event.metaKey || event.ctrlKey) && !event.altKey;
  const hasOnlyAlt = event.altKey && !event.metaKey && !event.ctrlKey;
  const hasAnyMod = event.metaKey || event.ctrlKey || event.altKey;
  const isBlockingExternalModal =
    Boolean(context.isModalOpen) ||
    context.activeOverlay === "quick-create" ||
    context.activeOverlay === "theme-gallery" ||
    context.activeOverlay === "external-modal";

  // Cmd+K toggles Command Center globally unless a blocking form modal owns keyboard focus.
  if (hasPrimaryMod && !event.shiftKey && keyLower === "k") {
    if (isBlockingExternalModal) return null;
    if (
      context.isEditableTarget &&
      context.activeOverlay !== "command-center" &&
      context.activeOverlay !== "search"
    ) {
      return null;
    }
    return { type: "toggle-command-center" };
  }

  // Escape follows strict overlay ownership stack.
  if (!hasAnyMod && event.key === "Escape") {
    if (context.activeOverlay === "command-center") {
      return { type: "close-command-center" };
    }
    if (context.activeOverlay === "search") {
      return { type: "close-search" };
    }
    if (context.activeOverlay === "shortcut-hud") {
      return { type: "close-shortcut-hud" };
    }
    if (context.activeOverlay === "theme-gallery") {
      return { type: "close-theme-gallery" };
    }
    if (isBlockingExternalModal || context.isEditableTarget) {
      return null;
    }
    if (context.activeOverlay === "slots" || context.isSlotsActive) {
      return { type: "exit-slots" };
    }
    if (
      context.activeOverlay === "event-popover" ||
      context.selectedMergeKey !== null ||
      context.focusedMergeKey !== null
    ) {
      return { type: "clear-selection" };
    }
    return null;
  }

  // When Shortcut HUD is open, only F/f (toggle) and Esc (above) apply.
  if (context.activeOverlay === "shortcut-hud") {
    if (!hasAnyMod && keyLower === "f") {
      return { type: "toggle-shortcut-hud" };
    }
    return null;
  }

  // When Theme Gallery is open, Shift+T toggles it closed (reverting preview) and Esc (above) closes it.
  if (context.activeOverlay === "theme-gallery") {
    if (!hasAnyMod && event.shiftKey && (keyLower === "t" || event.code === "KeyT")) {
      return { type: "toggle-theme-gallery" };
    }
    return null;
  }

  // Suppress single-key shortcuts and yield Cmd+1..9 / Opt+1..9 when inside any input,
  // editable region, or dialog modal (so Quick Create keeps Cmd+1..9 account selection).
  if (
    context.isEditableTarget ||
    isBlockingExternalModal ||
    context.activeOverlay === "command-center" ||
    context.activeOverlay === "search"
  ) {
    return null;
  }

  // Cmd+R triggers cloud delta sync (Shift+Cmd+R remains browser hard reload).
  if (hasPrimaryMod && !event.shiftKey && keyLower === "r") {
    return { type: "sync" };
  }

  const digit = extractDigitKey(event);

  // Cmd+0 shows all accounts; Cmd+1..9 toggles account at fixed bar index (including hidden).
  if (hasPrimaryMod && !event.shiftKey && digit !== null) {
    if (digit === 0) {
      return { type: "show-all-accounts" };
    }
    const targetAccount = context.accounts[digit - 1];
    if (!targetAccount) return null;
    return {
      type: "toggle-account",
      accountId: targetAccount.id,
      accountIndex: digit,
    };
  }

  // Opt+1..9 solos account at fixed bar index.
  if (hasOnlyAlt && !event.shiftKey && digit !== null && digit >= 1 && digit <= 9) {
    const targetAccount = context.accounts[digit - 1];
    if (!targetAccount) return null;
    return {
      type: "solo-account",
      accountId: targetAccount.id,
      accountIndex: digit,
    };
  }

  // Any remaining modifier chord belongs to the browser/OS.
  if (hasAnyMod) {
    return null;
  }

  const eventUniverse = context.allEvents ?? context.visibleEvents;
  const selectedEvent = findEventByMergeKey(eventUniverse, context.selectedMergeKey);
  const focusedEvent = findEventByMergeKey(context.visibleEvents, context.focusedMergeKey);
  const activeTargetEvent = selectedEvent ?? focusedEvent;

  // F / f toggles visual shortcut HUD.
  if (keyLower === "f") {
    return { type: "toggle-shortcut-hud" };
  }

  // Shift+T opens the 12-edition Theme Gallery unless an active pointer gesture owns the grid.
  if (event.shiftKey && keyLower === "t") {
    if (context.isPointerGestureActive) return null;
    return { type: "toggle-theme-gallery" };
  }

  // Shift+M always switches to Month view even when an event is selected.
  if (event.shiftKey && keyLower === "m") {
    return { type: "set-view", viewMode: "month" };
  }

  // Navigation: h/l (or ArrowLeft/ArrowRight) steps period by current horizon.
  if (!event.shiftKey && (keyLower === "h" || event.key === "ArrowLeft")) {
    return {
      type: "step-period",
      direction: -1,
      nextAnchorDate: stepAnchorDate(context.anchorDate, context.viewMode, -1, {
        nDays: context.nDays,
        timeZone: context.timeZone,
      }),
    };
  }
  if (!event.shiftKey && (keyLower === "l" || event.key === "ArrowRight")) {
    return {
      type: "step-period",
      direction: 1,
      nextAnchorDate: stepAnchorDate(context.anchorDate, context.viewMode, 1, {
        nDays: context.nDays,
        timeZone: context.timeZone,
      }),
    };
  }

  // Chronological grid focus: j/k (or ArrowDown/ArrowUp).
  if (!event.shiftKey && (keyLower === "j" || event.key === "ArrowDown")) {
    const nextEvent = stepFocusedEvent(
      context.visibleEvents,
      context.focusedMergeKey,
      1,
      context.timeZone
    );
    return nextEvent ? { type: "focus-event", direction: 1, event: nextEvent } : null;
  }
  if (!event.shiftKey && (keyLower === "k" || event.key === "ArrowUp")) {
    const prevEvent = stepFocusedEvent(
      context.visibleEvents,
      context.focusedMergeKey,
      -1,
      context.timeZone
    );
    return prevEvent ? { type: "focus-event", direction: -1, event: prevEvent } : null;
  }

  // Horizon switches: t, d, w, and 2..7.
  if (!event.shiftKey && keyLower === "t") {
    return { type: "today" };
  }
  if (!event.shiftKey && keyLower === "d") {
    return { type: "set-view", viewMode: "day" };
  }
  if (!event.shiftKey && keyLower === "w") {
    return { type: "set-view", viewMode: "week" };
  }
  if (!event.shiftKey && digit !== null && digit >= 2 && digit <= 7) {
    return { type: "set-view", viewMode: "nday", nDays: digit };
  }

  const rsvpPreference = {
    accountId: context.preferredRsvpAccountId,
    eventId: context.preferredRsvpEventId,
    subCalendarId: context.preferredRsvpSubCalendarId,
  };

  // RSVP (y/n/m) applies only when an event is actively selected (not merely j/k focused);
  // otherwise unshifted `m` switches to Month view.
  if (!event.shiftKey && keyLower === "y") {
    if (!selectedEvent) return null;
    const target = resolveRsvpTarget(selectedEvent, rsvpPreference);
    return {
      type: "rsvp-event",
      ...target,
      responseStatus: "accepted",
    };
  }
  if (!event.shiftKey && keyLower === "n") {
    if (!selectedEvent) return null;
    const target = resolveRsvpTarget(selectedEvent, rsvpPreference);
    return {
      type: "rsvp-event",
      ...target,
      responseStatus: "declined",
    };
  }
  if (!event.shiftKey && keyLower === "m") {
    if (selectedEvent) {
      const target = resolveRsvpTarget(selectedEvent, rsvpPreference);
      return {
        type: "rsvp-event",
        ...target,
        responseStatus: "tentative",
      };
    }
    return { type: "set-view", viewMode: "month" };
  }

  // Mode & tool triggers.
  if (!event.shiftKey && keyLower === "c") {
    return { type: "open-quick-create" };
  }
  if (!event.shiftKey && keyLower === "a") {
    return { type: "toggle-slots" };
  }
  if (!event.shiftKey && keyLower === "z") {
    return { type: "toggle-timezone-gutter" };
  }
  if (!event.shiftKey && (keyLower === "s" || event.key === "/")) {
    return { type: "open-search" };
  }

  // Video meeting joiner (`v`).
  if (!event.shiftKey && keyLower === "v") {
    const meeting = resolveJoinableMeeting(eventUniverse, activeTargetEvent, context.now);
    if (!meeting) {
      return { type: "no-meeting-link", event: activeTargetEvent };
    }
    return {
      type: "join-meeting",
      event: meeting.event,
      url: meeting.url,
      source: meeting.source,
    };
  }

  // Open (`Enter`) yields to focused buttons/links so normal UI controls activate properly.
  if (!event.shiftKey && event.key === "Enter") {
    if (context.isInteractiveControl) return null;
    return activeTargetEvent ? { type: "open-event", event: activeTargetEvent } : null;
  }
  if (!event.shiftKey && keyLower === "e") {
    return activeTargetEvent ? { type: "edit-event", event: activeTargetEvent } : null;
  }
  if (event.key === "Backspace" || event.key === "Delete") {
    return activeTargetEvent ? { type: "delete-event", event: activeTargetEvent } : null;
  }

  return null;
}
