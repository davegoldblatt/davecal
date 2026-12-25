import { extractConferenceUrl } from "@/client/agenda/meetingAgenda";
import {
  type ActiveOverlay,
  dispatchKeyboardAction,
  extractDigitKey,
  type KeyboardDispatchContext,
  type VimcalKeyboardAction,
} from "@/client/keyboard/dispatcher";
import { findEventByMergeKey } from "@/client/keyboard/events";
import { getParticipationKey } from "@/client/workspace/participations";
import type {
  AccountRecord,
  CalendarViewMode,
  MergedCalendarEvent,
  ResponseStatus,
} from "@/types/calendar";
import type { ThemeId } from "../theme/nativeTheme";
import { stepPreviewedThemeId } from "../state/themeGalleryHelpers";

export interface HardwareKeyEventInput {
  readonly key: string;
  readonly code?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isTextInputFocused?: boolean;
  readonly hasMarkedText?: boolean;
}

export interface MobileHardwareKeyboardContext {
  readonly viewMode: CalendarViewMode;
  readonly nDays: number;
  readonly anchorDate: Date;
  readonly timeZone: string;
  readonly visibleEvents: readonly MergedCalendarEvent[];
  readonly allEvents: readonly MergedCalendarEvent[];
  readonly invitedJoinFallbackUrl: string | null;
  readonly accounts: readonly AccountRecord[];
  readonly focusedMergeKey: string | null;
  readonly selectedMergeKey: string | null;
  readonly pinnedParticipationKey: string | null;
  readonly isExplicitParticipationPin: boolean;
  readonly activeOverlay: ActiveOverlay;
  readonly isBlockingModalOpen: boolean;
  readonly isSlotsActive: boolean;
  readonly hasActiveSlotsSweep: boolean;
  readonly isEventDragActive: boolean;
  readonly committedThemeId: ThemeId;
  readonly previewThemeId: ThemeId | null;
  readonly now: Date;
}

export type MobileKeyboardDecision =
  | { readonly kind: "ignore" }
  | { readonly kind: "quick-create-toggle-video" }
  | { readonly kind: "quick-create-toggle-time-editor" }
  | { readonly kind: "quick-create-select-account-index"; readonly accountIndex: number }
  | { readonly kind: "quick-create-escape" }
  | { readonly kind: "list-step"; readonly overlay: "search" | "command-center"; readonly direction: -1 | 1 }
  | { readonly kind: "theme-gallery-preview"; readonly themeId: ThemeId }
  | { readonly kind: "theme-gallery-apply"; readonly themeId: ThemeId }
  | { readonly kind: "theme-gallery-cancel" }
  | { readonly kind: "slots-cancel-sweep" }
  | { readonly kind: "slots-copy" }
  | {
      readonly kind: "rsvp-pinned-or-selected";
      readonly event: MergedCalendarEvent;
      readonly explicitParticipationKey: string | null;
      readonly responseStatus: Extract<ResponseStatus, "accepted" | "declined" | "tentative">;
    }
  | { readonly kind: "pinned-participation-missing" }
  | { readonly kind: "join-verified-meeting"; readonly url: string; readonly title: string | null }
  | { readonly kind: "no-verified-meeting-link" }
  | { readonly kind: "dispatch"; readonly action: VimcalKeyboardAction };

const SLOTS_BLOCKED_ACTION_TYPES = new Set<VimcalKeyboardAction["type"]>([
  "open-quick-create",
  "focus-event",
  "open-event",
  "edit-event",
  "delete-event",
  "rsvp-event",
]);

function parsePreferredParticipation(pinnedKey: string | null): {
  accountId: string | null;
  subCalendarId: string | null;
  eventId: string | null;
} {
  if (!pinnedKey) {
    return { accountId: null, subCalendarId: null, eventId: null };
  }
  const parts = pinnedKey.split("::");
  if (parts.length !== 3) {
    return { accountId: null, subCalendarId: null, eventId: null };
  }
  return {
    accountId: parts[0] || null,
    subCalendarId: parts[1] || null,
    eventId: parts[2] || null,
  };
}

/**
 * Evaluates a native iPad/iOS `UIKeyCommand` event into a single deterministic action:
 * - Never fires any command during active IME `hasMarkedText` composition.
 * - Suppresses all single keys and `Option` chords whenever `isTextInputFocused` is true
 *   (preserving international Option-key text entry, Backspace, Return, and cursor motion).
 * - Supports `Cmd+1..9` account target switching and `Cmd+Shift+M` video toggle inside Quick Create.
 * - Blocks conflicting create/edit/delete/RSVP actions while Availability Slots mode is active.
 * - Enforces fail-closed pinned participation on RSVP and strict HTTPS `extractConferenceUrl` on `v`.
 */
export function evaluateMobileHardwareKeyEvent(
  input: HardwareKeyEventInput,
  ctx: MobileHardwareKeyboardContext,
): MobileKeyboardDecision {
  if (input.hasMarkedText) {
    return { kind: "ignore" };
  }

  const keyLower = input.key.toLowerCase();
  const hasCmd = (input.metaKey || input.ctrlKey) && !input.altKey;
  const hasOnlyAlt = input.altKey && !input.metaKey && !input.ctrlKey;
  const hasAnyMod = input.metaKey || input.ctrlKey || input.altKey;
  const digit = extractDigitKey(input);
  const textFocused = Boolean(input.isTextInputFocused);

  // Defense-in-depth mirror of Swift responder guard: never allow Option chords while typing in a text field.
  if (textFocused && input.altKey) {
    return { kind: "ignore" };
  }

  // 1. Active Quick Create Sheet shortcuts
  if (ctx.activeOverlay === "quick-create") {
    if (!hasAnyMod && input.key === "Escape") {
      return { kind: "quick-create-escape" };
    }
    if (
      (hasCmd && input.shiftKey && keyLower === "m") ||
      (!textFocused && hasOnlyAlt && !input.shiftKey && keyLower === "m")
    ) {
      return { kind: "quick-create-toggle-video" };
    }
    if (!textFocused && hasOnlyAlt && !input.shiftKey && keyLower === "t") {
      return { kind: "quick-create-toggle-time-editor" };
    }
    if (hasCmd && !input.shiftKey && digit !== null && digit >= 1 && digit <= 9) {
      return { kind: "quick-create-select-account-index", accountIndex: digit };
    }
    return { kind: "ignore" };
  }

  // 2. Active Search or Command Center list navigation & toggle
  if (
    ctx.activeOverlay === "search" ||
    ctx.activeOverlay === "command-center"
  ) {
    if (hasCmd && !input.shiftKey && keyLower === "k") {
      return {
        kind: "dispatch",
        action: { type: "toggle-command-center" },
      };
    }
    if (!hasAnyMod && input.key === "Escape") {
      return {
        kind: "dispatch",
        action:
          ctx.activeOverlay === "command-center"
            ? { type: "close-command-center" }
            : { type: "close-search" },
      };
    }
    if (!hasAnyMod && !input.shiftKey && input.key === "ArrowDown") {
      return { kind: "list-step", overlay: ctx.activeOverlay, direction: 1 };
    }
    if (!hasAnyMod && !input.shiftKey && input.key === "ArrowUp") {
      return { kind: "list-step", overlay: ctx.activeOverlay, direction: -1 };
    }
    return { kind: "ignore" };
  }

  // 3. Active 12-Theme Chromatic Gallery navigation, apply & cancel revert
  if (ctx.activeOverlay === "theme-gallery") {
    if (!hasAnyMod && input.key === "Escape") {
      return { kind: "theme-gallery-cancel" };
    }
    if (!hasAnyMod && input.shiftKey && keyLower === "t") {
      return { kind: "theme-gallery-cancel" };
    }
    if (!textFocused && !hasAnyMod && !input.shiftKey) {
      if (
        input.key === "ArrowLeft" ||
        input.key === "ArrowRight" ||
        input.key === "ArrowUp" ||
        input.key === "ArrowDown"
      ) {
        const stepped = stepPreviewedThemeId({
          committedThemeId: ctx.committedThemeId,
          previewThemeId: ctx.previewThemeId,
          key: input.key,
          columns: 2,
        });
        return stepped
          ? { kind: "theme-gallery-preview", themeId: stepped }
          : { kind: "ignore" };
      }
      if (input.key === "Enter") {
        return {
          kind: "theme-gallery-apply",
          themeId: ctx.previewThemeId ?? ctx.committedThemeId,
        };
      }
    }
    return { kind: "ignore" };
  }

  // 4. Suppress any remaining single-key shortcuts whenever a text input owns focus.
  if (textFocused) {
    if (hasCmd && !input.shiftKey && keyLower === "k" && !ctx.isBlockingModalOpen) {
      return { kind: "dispatch", action: { type: "toggle-command-center" } };
    }
    return { kind: "ignore" };
  }

  // 5. ? (Shift+/) toggles Shortcut HUD when no text input, drag, or blocking modal owns focus.
  if (
    !ctx.isEventDragActive &&
    !ctx.isBlockingModalOpen &&
    !hasAnyMod &&
    (input.key === "?" ||
      (input.shiftKey && (input.key === "/" || input.code === "Slash"))) &&
    (ctx.activeOverlay === "shortcut-hud" ||
      ctx.activeOverlay === "none" ||
      ctx.activeOverlay === "slots" ||
      ctx.activeOverlay === "event-popover")
  ) {
    return { kind: "dispatch", action: { type: "toggle-shortcut-hud" } };
  }

  // 6. Slots mode Cmd+C copy and Esc sweep cancellation
  if (ctx.isSlotsActive && !ctx.isBlockingModalOpen) {
    if (!hasAnyMod && input.key === "Escape" && ctx.hasActiveSlotsSweep) {
      return { kind: "slots-cancel-sweep" };
    }
    if (hasCmd && !input.shiftKey && keyLower === "c") {
      return { kind: "slots-copy" };
    }
  }

  const parsedPin = parsePreferredParticipation(ctx.pinnedParticipationKey);
  const dispatchCtx: KeyboardDispatchContext = {
    viewMode: ctx.viewMode,
    nDays: ctx.nDays,
    anchorDate: ctx.anchorDate,
    timeZone: ctx.timeZone,
    visibleEvents: ctx.visibleEvents,
    allEvents: ctx.allEvents,
    accounts: ctx.accounts,
    focusedMergeKey: ctx.focusedMergeKey,
    selectedMergeKey: ctx.selectedMergeKey,
    preferredRsvpAccountId: parsedPin.accountId,
    preferredRsvpEventId: parsedPin.eventId,
    preferredRsvpSubCalendarId: parsedPin.subCalendarId,
    activeOverlay: ctx.isBlockingModalOpen
      ? "external-modal"
      : ctx.activeOverlay,
    isEditableTarget: false,
    isModalOpen: ctx.isBlockingModalOpen,
    isSlotsActive: ctx.isSlotsActive,
    isEventDragActive: ctx.isEventDragActive,
    isPointerGestureActive: ctx.hasActiveSlotsSweep,
    now: ctx.now,
  };

  const action = dispatchKeyboardAction(
    {
      key: input.key,
      code: input.code,
      metaKey: input.metaKey,
      ctrlKey: input.ctrlKey,
      altKey: input.altKey,
      shiftKey: input.shiftKey,
    },
    dispatchCtx,
  );

  if (!action) {
    return { kind: "ignore" };
  }

  // 6. Slots mode blocks conflicting event/create mutations while allowing navigation, views, TZ & Esc.
  if (ctx.isSlotsActive && SLOTS_BLOCKED_ACTION_TYPES.has(action.type)) {
    return { kind: "ignore" };
  }

  // 7. Fail-closed explicit participation pin on RSVP (`y`/`n`/`m`) — never fall back to account B!
  if (action.type === "rsvp-event") {
    const selectedEvt = findEventByMergeKey(ctx.allEvents, action.mergeKey);
    if (!selectedEvt) {
      return { kind: "ignore" };
    }
    if (ctx.isExplicitParticipationPin && ctx.pinnedParticipationKey) {
      const hasPinned = selectedEvt.participations.some(
        (p) => getParticipationKey(p) === ctx.pinnedParticipationKey,
      );
      if (!hasPinned) {
        return { kind: "pinned-participation-missing" };
      }
      return {
        kind: "rsvp-pinned-or-selected",
        event: selectedEvt,
        explicitParticipationKey: ctx.pinnedParticipationKey,
        responseStatus: action.responseStatus,
      };
    }
    return {
      kind: "rsvp-pinned-or-selected",
      event: selectedEvt,
      explicitParticipationKey: null,
      responseStatus: action.responseStatus,
    };
  }

  // 8. Revalidate meeting URLs strictly with HTTPS `extractConferenceUrl` (`meetingAgenda.ts`).
  if (action.type === "join-meeting" || action.type === "no-meeting-link") {
    const activeTarget =
      findEventByMergeKey(ctx.allEvents, ctx.selectedMergeKey) ??
      findEventByMergeKey(ctx.visibleEvents, ctx.focusedMergeKey);

    if (activeTarget) {
      const strictUrl = extractConferenceUrl(activeTarget);
      if (strictUrl) {
        return {
          kind: "join-verified-meeting",
          url: strictUrl,
          title: activeTarget.title || null,
        };
      }
      return { kind: "no-verified-meeting-link" };
    }

    if (ctx.invitedJoinFallbackUrl) {
      return {
        kind: "join-verified-meeting",
        url: ctx.invitedJoinFallbackUrl,
        title: null,
      };
    }
    return { kind: "no-verified-meeting-link" };
  }

  return { kind: "dispatch", action };
}
