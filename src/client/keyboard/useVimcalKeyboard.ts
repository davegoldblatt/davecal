"use client";

import { useEffect, useRef } from "react";
import type {
  AccountRecord,
  CalendarViewMode,
  MergedCalendarEvent,
  ResponseStatus,
} from "../../types/calendar";
import { sanitizeHttpUrl } from "./events";
import {
  dispatchKeyboardAction,
  isEditableDomTarget,
  isInteractiveDomControl,
  type ActiveOverlay,
  type VimcalKeyboardAction,
} from "./dispatcher";

export interface UseVimcalKeyboardOptions {
  enabled?: boolean;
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
  isModalOpen?: boolean;
  isSlotsActive?: boolean;
  isEventDragActive?: boolean;
  isPointerGestureActive?: boolean | (() => boolean);
  onCancelEventDrag?: () => void;
  onStepPeriod?: (nextAnchorDate: Date, direction: -1 | 1) => void;
  onFocusEvent?: (event: MergedCalendarEvent) => void;
  onToday?: () => void;
  onSetView?: (viewMode: CalendarViewMode, nDays?: number) => void;
  onOpenQuickCreate?: () => void;
  onToggleSlots?: () => void;
  onExitSlots?: () => void;
  onToggleTimezoneGutter?: () => void;
  onOpenSearch?: () => void;
  onCloseSearch?: () => void;
  onJoinMeeting?: (payload: {
    event: MergedCalendarEvent;
    url: string;
    source: "selected" | "active" | "upcoming";
  }) => void;
  onNoMeetingLink?: (event: MergedCalendarEvent | null) => void;
  onRsvpEvent?: (payload: {
    mergeKey: string;
    accountId: string;
    eventId: string;
    subCalendarId?: string;
    responseStatus: Extract<ResponseStatus, "accepted" | "declined" | "tentative">;
  }) => void;
  onOpenEvent?: (event: MergedCalendarEvent) => void;
  onEditEvent?: (event: MergedCalendarEvent) => void;
  onDeleteEvent?: (event: MergedCalendarEvent) => void;
  onToggleShortcutHud?: () => void;
  onCloseShortcutHud?: () => void;
  onToggleThemeGallery?: () => void;
  onCloseThemeGallery?: () => void;
  onToggleCommandCenter?: () => void;
  onCloseCommandCenter?: () => void;
  onClearSelection?: () => void;
  onClearFocus?: () => void;
  onToggleAccount?: (accountId: string, accountIndex: number) => void;
  onSoloAccount?: (accountId: string, accountIndex: number) => void;
  onShowAllAccounts?: () => void;
  onSync?: () => void;
}

/**
 * Safely open a validated http/https video meeting URL in a new tab.
 */
export function openExternalMeetingUrl(url: string): boolean {
  const safeUrl = sanitizeHttpUrl(url);
  if (!safeUrl || typeof window === "undefined") return false;
  window.open(safeUrl, "_blank", "noopener,noreferrer");
  return true;
}

function executeAction(
  action: VimcalKeyboardAction,
  opts: UseVimcalKeyboardOptions
): void {
  switch (action.type) {
    case "step-period":
      opts.onStepPeriod?.(action.nextAnchorDate, action.direction);
      break;
    case "focus-event":
      opts.onFocusEvent?.(action.event);
      break;
    case "today":
      opts.onToday?.();
      break;
    case "set-view":
      opts.onSetView?.(action.viewMode, action.nDays);
      break;
    case "open-quick-create":
      opts.onOpenQuickCreate?.();
      break;
    case "toggle-slots":
      opts.onToggleSlots?.();
      break;
    case "exit-slots":
      opts.onExitSlots?.();
      break;
    case "toggle-timezone-gutter":
      opts.onToggleTimezoneGutter?.();
      break;
    case "open-search":
      opts.onOpenSearch?.();
      break;
    case "close-search":
      opts.onCloseSearch?.();
      break;
    case "join-meeting":
      if (opts.onJoinMeeting) {
        opts.onJoinMeeting({
          event: action.event,
          url: action.url,
          source: action.source,
        });
      } else {
        openExternalMeetingUrl(action.url);
      }
      break;
    case "no-meeting-link":
      opts.onNoMeetingLink?.(action.event);
      break;
    case "rsvp-event":
      opts.onRsvpEvent?.({
        mergeKey: action.mergeKey,
        accountId: action.accountId,
        eventId: action.eventId,
        subCalendarId: action.subCalendarId,
        responseStatus: action.responseStatus,
      });
      break;
    case "open-event":
      opts.onOpenEvent?.(action.event);
      break;
    case "edit-event":
      opts.onEditEvent?.(action.event);
      break;
    case "delete-event":
      opts.onDeleteEvent?.(action.event);
      break;
    case "toggle-shortcut-hud":
      opts.onToggleShortcutHud?.();
      break;
    case "close-shortcut-hud":
      opts.onCloseShortcutHud?.();
      break;
    case "toggle-theme-gallery":
      opts.onToggleThemeGallery?.();
      break;
    case "close-theme-gallery":
      opts.onCloseThemeGallery?.();
      break;
    case "toggle-command-center":
      opts.onToggleCommandCenter?.();
      break;
    case "close-command-center":
      opts.onCloseCommandCenter?.();
      break;
    case "clear-selection":
      opts.onClearSelection?.();
      opts.onClearFocus?.();
      break;
    case "toggle-account":
      opts.onToggleAccount?.(action.accountId, action.accountIndex);
      break;
    case "solo-account":
      opts.onSoloAccount?.(action.accountId, action.accountIndex);
      break;
    case "show-all-accounts":
      opts.onShowAllAccounts?.();
      break;
    case "sync":
      opts.onSync?.();
      break;
    case "cancel-event-drag":
      opts.onCancelEventDrag?.();
      break;
    case "suppress-during-drag":
      break;
  }
}

/**
 * Single global Vimcal keyboard listener for the unified calendar workspace.
 */
export function useVimcalKeyboard(options: UseVimcalKeyboardOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // Clear stale selection/focus automatically if a delta sync or account toggle removes the event.
  const eventUniverse = options.allEvents ?? options.visibleEvents;
  useEffect(() => {
    const opts = optionsRef.current;
    const missingSelected =
      opts.selectedMergeKey !== null &&
      !eventUniverse.some((evt) => evt.mergeKey === opts.selectedMergeKey);
    const missingFocused =
      opts.focusedMergeKey !== null &&
      !opts.visibleEvents.some((evt) => evt.mergeKey === opts.focusedMergeKey);

    if (missingSelected) {
      opts.onClearSelection?.();
    }
    if (missingFocused) {
      (opts.onClearFocus ?? opts.onClearSelection)?.();
    }
  }, [eventUniverse, options.visibleEvents, options.selectedMergeKey, options.focusedMergeKey]);

  useEffect(() => {
    if (options.enabled === false) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      const opts = optionsRef.current;
      if (opts.enabled === false) return;

      const activeEl =
        typeof document !== "undefined" ? document.activeElement : null;
      const editableTarget =
        isEditableDomTarget(event.target) || isEditableDomTarget(activeEl);
      const interactiveControl =
        isInteractiveDomControl(event.target) || isInteractiveDomControl(activeEl);

      const action = dispatchKeyboardAction(event, {
        viewMode: opts.viewMode,
        nDays: opts.nDays,
        anchorDate: opts.anchorDate,
        timeZone: opts.timeZone,
        visibleEvents: opts.visibleEvents,
        allEvents: opts.allEvents,
        accounts: opts.accounts,
        focusedMergeKey: opts.focusedMergeKey,
        selectedMergeKey: opts.selectedMergeKey,
        preferredRsvpAccountId: opts.preferredRsvpAccountId,
        preferredRsvpEventId: opts.preferredRsvpEventId,
        preferredRsvpSubCalendarId: opts.preferredRsvpSubCalendarId,
        activeOverlay: opts.activeOverlay,
        isEditableTarget: editableTarget,
        isInteractiveControl: interactiveControl,
        isModalOpen: opts.isModalOpen,
        isSlotsActive: opts.isSlotsActive,
        isEventDragActive: opts.isEventDragActive,
        isPointerGestureActive:
          typeof opts.isPointerGestureActive === "function"
            ? opts.isPointerGestureActive()
            : opts.isPointerGestureActive,
      });

      if (!action) return;

      event.preventDefault();
      // Single-owner capture handling guarantees popovers/child listeners cannot
      // double-fire or misread Shift+M as a tentative RSVP.
      event.stopPropagation();
      executeAction(action, opts);
    };

    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  }, [options.enabled]);
}
