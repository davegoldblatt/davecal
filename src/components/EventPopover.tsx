"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  AccountRecord,
  MergedAccountParticipation,
  MergedCalendarEvent,
  ResponseStatus,
  SubCalendarRecord,
} from "../types/calendar";
import {
  detectConferenceProvider,
  formatEventTimeRange,
  getDefaultTimeZone,
  hexToRgba,
  normalizeHexColor,
  sanitizeExternalUrl,
  tokenizeSafeDescription,
} from "../client/layout";
import {
  BASELINE_VARIANT,
  buildAccountColorMap,
  resolveAccountChord,
  resolveAccountIndicatorColors,
  type VariantSpec,
} from "../client/theme/variants";

export type RsvpResponseChoice = "accepted" | "declined" | "tentative";

export interface EventPopoverProps {
  event: MergedCalendarEvent | null;
  accounts?: readonly AccountRecord[];
  subCalendars?: readonly SubCalendarRecord[];
  variantSpec?: VariantSpec;
  timeZone?: string;
  isOpen?: boolean;
  initialSelectedParticipationKey?: string | null;
  anchorRect?: { top: number; left: number; width: number; height: number } | null;
  triggerElement?: HTMLElement | null;
  onClose?: () => void;
  onRsvp?: (
    event: MergedCalendarEvent,
    participation: MergedAccountParticipation,
    responseStatus: RsvpResponseChoice
  ) => void;
  onEdit?: (event: MergedCalendarEvent, participation: MergedAccountParticipation) => void;
  onDelete?: (event: MergedCalendarEvent, participation: MergedAccountParticipation) => void;
  onJoinMeeting?: (url: string, event: MergedCalendarEvent) => void;
  onSelectedParticipationChange?: (
    participation: MergedAccountParticipation | null,
    meta?: { isExplicit: boolean }
  ) => void;
  className?: string;
}

/**
 * Generates a unique composite key identifying a single sub-calendar participation copy.
 * Keying only by accountId would collide when one account holds two calendar copies of an event.
 */
export function getParticipationKey(p: MergedAccountParticipation): string {
  return `${p.accountId}::${p.subCalendarId}::${p.eventId}`;
}

/**
 * Returns true when a Google Calendar accessRole can write or respond on that participation copy.
 */
export function isWritableParticipationRole(accessRole: string): boolean {
  const normalized = accessRole.trim().toLowerCase();
  return normalized === "owner" || normalized === "writer";
}

/**
 * Resolves the default participation target for popover actions, preferring a writable copy
 * so merged events where the primary copy is read-only remain immediately actionable.
 */
export function resolveDefaultParticipation(
  event: MergedCalendarEvent
): MergedAccountParticipation | null {
  const list = event.participations;
  if (list.length === 0) return null;

  const primaryWritable = list.find(
    (p) => p.eventId === event.primaryEventId && isWritableParticipationRole(p.accessRole)
  );
  if (primaryWritable) return primaryWritable;

  const anyWritable = list.find((p) => isWritableParticipationRole(p.accessRole));
  if (anyWritable) return anyWritable;

  const primary = list.find((p) => p.eventId === event.primaryEventId);
  return primary ?? list[0];
}

/**
 * Resolves the active participation matching `selectedKey`.
 * When `selectedKey` is null/undefined, picks `resolveDefaultParticipation`.
 * When `selectedKey` was explicitly chosen but disappeared on refresh, returns null (fail-closed)
 * so mutations never redirect to a different calendar copy.
 */
export function resolveActiveParticipation(
  event: MergedCalendarEvent,
  selectedKey: string | null | undefined
): MergedAccountParticipation | null {
  if (selectedKey !== null && selectedKey !== undefined) {
    return event.participations.find((p) => getParticipationKey(p) === selectedKey) ?? null;
  }
  return resolveDefaultParticipation(event);
}

export interface PopoverKeyboardDispatchOptions {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isTextInputTarget?: boolean;
  event: MergedCalendarEvent;
  activeParticipation: MergedAccountParticipation | null;
  onClose?: () => void;
  onRsvp?: EventPopoverProps["onRsvp"];
  onEdit?: EventPopoverProps["onEdit"];
  onDelete?: EventPopoverProps["onDelete"];
}

/**
 * Dispatches single-key popover shortcuts (`Escape`, `y`, `n`, `m`, `e`, `Backspace`, `Delete`).
 * Ignores Shift/Cmd/Ctrl/Alt chords (e.g. Shift+M), repeated keyholds, and read-only copies.
 */
export function dispatchPopoverKeyAction(opts: PopoverKeyboardDispatchOptions): boolean {
  if (opts.metaKey || opts.ctrlKey || opts.altKey || opts.shiftKey) {
    return false;
  }
  if (opts.key === "Escape") {
    opts.onClose?.();
    return true;
  }
  if (opts.repeat || opts.isTextInputTarget) {
    return false;
  }
  const participation = opts.activeParticipation;
  if (!participation || !isWritableParticipationRole(participation.accessRole)) {
    return false;
  }

  const lower = opts.key.toLowerCase();
  if (lower === "y") {
    opts.onRsvp?.(opts.event, participation, "accepted");
    return true;
  }
  if (lower === "m") {
    opts.onRsvp?.(opts.event, participation, "tentative");
    return true;
  }
  if (lower === "n") {
    opts.onRsvp?.(opts.event, participation, "declined");
    return true;
  }
  if (lower === "e") {
    opts.onEdit?.(opts.event, participation);
    return true;
  }
  if (opts.key === "Backspace" || opts.key === "Delete") {
    opts.onDelete?.(opts.event, participation);
    return true;
  }
  return false;
}

function getRsvpBadgeStyle(
  status: ResponseStatus | null,
  isLightPanel: boolean,
): { label: string; className: string } {
  switch (status) {
    case "accepted":
      return {
        label: "Yes",
        className: isLightPanel
          ? "bg-emerald-700/15 text-emerald-900 border-emerald-700/40"
          : "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
      };
    case "tentative":
      return {
        label: "Maybe",
        className: isLightPanel
          ? "bg-amber-700/15 text-amber-900 border-amber-700/40"
          : "bg-amber-500/15 text-amber-300 border-amber-500/30",
      };
    case "declined":
      return {
        label: "No",
        className: isLightPanel
          ? "bg-rose-700/15 text-rose-900 border-rose-700/40"
          : "bg-rose-500/15 text-rose-300 border-rose-500/30",
      };
    case "needsAction":
    default:
      return {
        label: "Pending",
        className:
          "bg-[var(--dc-subtle-bg)] text-[var(--dc-panel-muted)] border-[var(--dc-subtle-border)]",
      };
  }
}

function getAttendeeStatusGlyph(
  status: ResponseStatus,
  isLightPanel: boolean,
): { symbol: string; colorClass: string } {
  switch (status) {
    case "accepted":
      return {
        symbol: "✓",
        colorClass: isLightPanel ? "text-emerald-700" : "text-emerald-400",
      };
    case "tentative":
      return {
        symbol: "?",
        colorClass: isLightPanel ? "text-amber-700" : "text-amber-400",
      };
    case "declined":
      return {
        symbol: "✗",
        colorClass: isLightPanel ? "text-rose-700" : "text-rose-400",
      };
    default:
      return { symbol: "·", colorClass: "text-[var(--dc-panel-muted)]" };
  }
}

function isEditableDomTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

/**
 * High-contrast Event Detail Popover with multi-account participation selection, RSVP actions,
 * 1-click video call joiner, attendee breakdown, and XSS-safe clickable descriptions.
 */
export function EventPopover({
  event,
  accounts = [],
  subCalendars = [],
  variantSpec = BASELINE_VARIANT,
  timeZone,
  isOpen,
  initialSelectedParticipationKey = null,
  anchorRect,
  triggerElement,
  onClose,
  onRsvp,
  onEdit,
  onDelete,
  onJoinMeeting,
  onSelectedParticipationChange,
  className = "",
}: EventPopoverProps) {
  const [hydratedTimeZone, setHydratedTimeZone] = useState<string>("UTC");
  useEffect(() => {
    if (!timeZone) {
      setHydratedTimeZone(getDefaultTimeZone());
    }
  }, [timeZone]);

  const effectiveTimeZone = timeZone ?? hydratedTimeZone;
  const visible = isOpen ?? Boolean(event);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [selectedParticipationKey, setSelectedParticipationKey] = useState<string | null>(
    initialSelectedParticipationKey
  );
  const [hasExplicitUserSelection, setHasExplicitUserSelection] = useState(false);
  const [showAllAttendees, setShowAllAttendees] = useState(false);
  const [copiedMeetingLink, setCopiedMeetingLink] = useState(false);

  useEffect(() => {
    setSelectedParticipationKey(initialSelectedParticipationKey ?? null);
    setHasExplicitUserSelection(false);
    setShowAllAttendees(false);
    setCopiedMeetingLink(false);
  }, [event?.mergeKey, initialSelectedParticipationKey]);

  const activeParticipation = useMemo(() => {
    if (!event) return null;
    return resolveActiveParticipation(event, selectedParticipationKey);
  }, [event, selectedParticipationKey]);

  useEffect(() => {
    if (!visible || !event) return;
    onSelectedParticipationChange?.(activeParticipation, {
      isExplicit: hasExplicitUserSelection,
    });
  }, [
    activeParticipation,
    event,
    hasExplicitUserSelection,
    onSelectedParticipationChange,
    visible,
  ]);

  const activeParticipationKey = activeParticipation
    ? getParticipationKey(activeParticipation)
    : null;
  const isSelectionStale =
    selectedParticipationKey !== null && activeParticipation === null && Boolean(event);
  const canActOnActiveParticipation = Boolean(
    activeParticipation && isWritableParticipationRole(activeParticipation.accessRole)
  );

  const restoreFocusAndClose = () => {
    onClose?.();
    const target =
      triggerElement && triggerElement.isConnected
        ? triggerElement
        : event
          ? (document.querySelector(
              `[data-event-key="${CSS.escape(event.mergeKey)}"]`
            ) as HTMLElement | null)
          : null;
    if (target && typeof target.focus === "function") {
      requestAnimationFrame(() => target.focus());
    }
  };

  useEffect(() => {
    if (!visible || !event) return;
    const el = dialogRef.current;
    if (el && typeof el.focus === "function") {
      el.focus({ preventScroll: true });
    }
  }, [visible, event?.mergeKey]);

  if (!visible || !event) {
    return null;
  }

  const accountById = new Map(accounts.map((acc) => [acc.id, acc]));
  const accountColorById = buildAccountColorMap(accounts);
  const activeRawHex =
    (activeParticipation ? accountById.get(activeParticipation.accountId)?.colorHex : undefined) ??
    activeParticipation?.colorHex ??
    event.primaryColorHex;
  const primaryHex = normalizeHexColor(activeRawHex);
  const activeChord = resolveAccountChord(variantSpec, {
    accountId: activeParticipation?.accountId ?? event.primaryAccountId,
    fallbackColorHex: primaryHex,
    accountColorById,
  });
  const topBorderHex =
    variantSpec.id === "baseline" ? primaryHex : activeChord.edge;
  const isLightPanel = variantSpec.isLightCanvas;
  const safeConferenceUrl = sanitizeExternalUrl(event.conferenceUrl);
  const conferenceProvider = detectConferenceProvider(safeConferenceUrl);
  const safeHtmlLink = sanitizeExternalUrl(event.htmlLink);
  const descriptionLines = tokenizeSafeDescription(event.description);
  const formattedTime = formatEventTimeRange(event, effectiveTimeZone);
  const isDeclined = event.isDeclinedAll || event.status === "cancelled";
  const subCalendarById = new Map(subCalendars.map((cal) => [cal.id, cal]));
  const copiesPerAccount = new Map<string, number>();
  for (const p of event.participations) {
    copiesPerAccount.set(p.accountId, (copiesPerAccount.get(p.accountId) ?? 0) + 1);
  }

  const attendees = event.attendees ?? [];
  const visibleAttendees = showAllAttendees ? attendees : attendees.slice(0, 8);
  const hiddenAttendeeCount = Math.max(0, attendees.length - visibleAttendees.length);

  const computePositioningStyle = (): React.CSSProperties => {
    if (!anchorRect) return {};
    const popoverWidth = 420;
    const viewportW = typeof window !== "undefined" ? window.innerWidth : 1280;
    const viewportH = typeof window !== "undefined" ? window.innerHeight : 800;
    const fitsRight = anchorRect.left + anchorRect.width + 12 + popoverWidth <= viewportW - 16;
    const rawLeft = fitsRight
      ? anchorRect.left + anchorRect.width + 12
      : anchorRect.left - popoverWidth - 12;
    const clampedLeft = Math.max(16, Math.min(rawLeft, viewportW - popoverWidth - 16));
    const clampedTop = Math.max(16, Math.min(anchorRect.top, Math.max(16, viewportH - 360)));
    return {
      position: "fixed",
      top: `${clampedTop}px`,
      left: `${clampedLeft}px`,
    };
  };

  const positioningStyle = computePositioningStyle();

  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const handled = dispatchPopoverKeyAction({
      key: e.key,
      metaKey: e.metaKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      shiftKey: e.shiftKey,
      repeat: e.repeat,
      isTextInputTarget: isEditableDomTarget(e.target),
      event,
      activeParticipation,
      onClose: restoreFocusAndClose,
      onRsvp,
      onEdit,
      onDelete,
    });
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="false"
      aria-labelledby="event-popover-title"
      tabIndex={-1}
      data-event-popover={event.mergeKey}
      onKeyDown={handleDialogKeyDown}
      style={{
        borderTop: `3px solid ${topBorderHex}`,
        ...positioningStyle,
      }}
      className={`z-50 flex max-h-[82vh] w-full max-w-[420px] flex-col overflow-hidden rounded-xl border border-[var(--dc-panel-border)] bg-[var(--dc-panel-bg)] text-[var(--dc-panel-ink)] shadow-2xl outline-none ${className}`}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-[var(--dc-subtle-border)] px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {isDeclined ? (
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                  isLightPanel
                    ? "bg-rose-700/15 text-rose-900"
                    : "bg-rose-500/20 text-rose-300"
                }`}
              >
                Declined
              </span>
            ) : null}
            {event.isTentativeOnly && !isDeclined ? (
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                  isLightPanel
                    ? "bg-amber-700/15 text-amber-900"
                    : "bg-amber-500/20 text-amber-300"
                }`}
              >
                Tentative
              </span>
            ) : null}
            {event.isMutedOnly ? (
              <span className="rounded border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[var(--dc-panel-muted)]">
                Muted
              </span>
            ) : null}
            {event.recurringEventId ? (
              <span className="rounded border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--dc-panel-ink)]">
                Recurring
              </span>
            ) : null}
          </div>

          <h2
            id="event-popover-title"
            className={`mt-1 text-base font-semibold leading-snug text-[var(--dc-panel-ink)] ${
              isDeclined ? "line-through opacity-70" : ""
            }`}
          >
            {event.title || "(No title)"}
          </h2>

          <p className="mt-1 text-xs font-medium text-[var(--dc-panel-muted)]">
            {formattedTime}
          </p>
        </div>

        <button
          type="button"
          aria-label="Close event details"
          data-popover-close="true"
          onClick={restoreFocusAndClose}
          className="dc-focusable rounded-md p-1 text-sm leading-none text-[var(--dc-panel-muted)] transition hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
        >
          ✕
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-3 text-xs">
        {/* 1-Click Video Call Join CTA + Copy Link */}
        {safeConferenceUrl ? (
          <div className="flex items-stretch gap-1.5">
            <a
              href={safeConferenceUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-join-meeting="true"
              onClick={(e) => {
                if (onJoinMeeting) {
                  e.preventDefault();
                  onJoinMeeting(safeConferenceUrl, event);
                }
              }}
              className="dc-focusable flex min-w-0 flex-1 items-center justify-center gap-2 rounded-lg bg-[var(--dc-cta-bg)] px-3 py-2 text-xs font-semibold text-[var(--dc-cta-ink)] shadow-sm transition hover:opacity-92"
            >
              <span>Join {conferenceProvider}</span>
              <span className="text-[10px] opacity-85">↗</span>
            </a>
            <button
              type="button"
              data-copy-meeting-link="true"
              aria-label="Copy video call link"
              title="Copy video call link"
              onClick={() => {
                if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                  void navigator.clipboard
                    .writeText(safeConferenceUrl)
                    .then(() => {
                      setCopiedMeetingLink(true);
                      window.setTimeout(() => setCopiedMeetingLink(false), 1800);
                    })
                    .catch(() => {});
                }
              }}
              className="dc-focusable shrink-0 rounded-lg border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2.5 py-2 text-[11px] font-medium text-[var(--dc-panel-ink)] transition hover:bg-[var(--dc-subtle-hover-bg)]"
            >
              {copiedMeetingLink ? "Copied" : "Copy"}
            </button>
          </div>
        ) : null}

        {/* Participating Accounts & Per-Account RSVP Selection */}
        {event.participations.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--dc-panel-muted)]">
              <span>Accounts ({event.participations.length})</span>
              {activeParticipation ? (
                <span className="normal-case font-normal text-[var(--dc-panel-muted)]">
                  Target:{" "}
                  <strong className="text-[var(--dc-panel-ink)]">
                    {activeParticipation.shortLabel}
                  </strong>
                </span>
              ) : null}
            </div>
            <div className="flex flex-col gap-1">
              {event.participations.map((participation) => {
                const key = getParticipationKey(participation);
                const isActiveTarget = key === activeParticipationKey;
                const accountInfo = accountById.get(participation.accountId);
                const liveHex = normalizeHexColor(
                  accountInfo?.colorHex ?? participation.colorHex,
                );
                const pIndicator = resolveAccountIndicatorColors(
                  variantSpec,
                  liveHex,
                  isActiveTarget
                    ? variantSpec.canvas.selectedRowBg
                    : variantSpec.canvas.panelBg,
                );
                const badge = getRsvpBadgeStyle(
                  participation.selfResponseStatus,
                  isActiveTarget
                    ? !variantSpec.isLightCanvas &&
                        variantSpec.canvas.selectedRowInk === "#141018"
                    : isLightPanel,
                );
                const subCalInfo = subCalendarById.get(participation.subCalendarId);
                const hasMultipleAccountCopies =
                  (copiesPerAccount.get(participation.accountId) ?? 0) > 1;
                const subCalLabel =
                  subCalInfo?.summary ||
                  (hasMultipleAccountCopies ? participation.subCalendarId : null);
                const isWritable = isWritableParticipationRole(participation.accessRole);

                return (
                  <button
                    key={key}
                    type="button"
                    data-participation-key={key}
                    data-selected-participation={isActiveTarget ? "true" : "false"}
                    aria-pressed={isActiveTarget}
                    onClick={() => {
                      setHasExplicitUserSelection(true);
                      setSelectedParticipationKey(key);
                    }}
                    style={
                      variantSpec.id === "baseline" && isActiveTarget
                        ? {
                            backgroundColor: hexToRgba(liveHex, 0.16),
                            borderColor: hexToRgba(liveHex, 0.45),
                          }
                        : undefined
                    }
                    className={`dc-focusable flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                      isActiveTarget
                        ? variantSpec.id === "baseline"
                          ? "text-white"
                          : "border-[var(--dc-selected-row-border)] bg-[var(--dc-selected-row-bg)] text-[var(--dc-selected-row-ink)]"
                        : "border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full border"
                        style={{
                          backgroundColor: pIndicator.coreBg,
                          borderColor: pIndicator.ringColor,
                        }}
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-semibold">
                            {participation.shortLabel}
                          </span>
                          {subCalLabel ? (
                            <span className="truncate rounded border border-current/20 px-1 py-0.5 text-[10px] opacity-90">
                              {subCalLabel}
                            </span>
                          ) : null}
                          {accountInfo?.displayName ? (
                            <span className="truncate text-[11px] opacity-75">
                              {accountInfo.displayName}
                            </span>
                          ) : null}
                        </div>
                        <div className="truncate text-[10px] opacity-75">
                          {participation.email} · {participation.accessRole}
                          {!isWritable ? " (read-only)" : ""}
                          {participation.isMutedCalendar ? " · muted" : ""}
                        </div>
                      </div>
                    </div>

                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  </button>
                );
              })}
            </div>
            {isSelectionStale ? (
              <div
                role="alert"
                data-stale-participation-warning="true"
                className={`rounded-md border px-2.5 py-1.5 text-[11px] ${
                  isLightPanel
                    ? "border-amber-700/45 bg-amber-100 text-amber-950"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-200"
                }`}
              >
                Selected calendar copy is no longer present. Pick an active copy above before taking action.
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Location */}
        {event.location ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--dc-panel-muted)]">
              Location
            </span>
            <span className="break-words text-xs text-[var(--dc-panel-ink)]">
              {event.location}
            </span>
          </div>
        ) : null}

        {/* Organizer & Attendees */}
        {event.organizerEmail || attendees.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--dc-panel-muted)]">
              Attendees ({attendees.length})
            </span>
            {event.organizerEmail ? (
              <div className="text-[11px] text-[var(--dc-panel-muted)]">
                Organizer:{" "}
                <span className="text-[var(--dc-panel-ink)]">
                  {event.organizerEmail}
                </span>
              </div>
            ) : null}
            {attendees.length > 0 ? (
              <div className="flex flex-col gap-1">
                {visibleAttendees.map((attendee) => {
                  const glyph = getAttendeeStatusGlyph(
                    attendee.responseStatus,
                    isLightPanel,
                  );
                  return (
                    <div
                      key={`${attendee.email}-${attendee.organizer ? "org" : "att"}`}
                      className="flex items-center justify-between gap-2 text-[11px]"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`w-3 shrink-0 text-center font-bold ${glyph.colorClass}`}
                        >
                          {glyph.symbol}
                        </span>
                        <span className="truncate text-[var(--dc-panel-ink)]">
                          {attendee.displayName || attendee.email}
                        </span>
                        {attendee.displayName ? (
                          <span className="truncate text-[var(--dc-panel-muted)]">
                            {attendee.email}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1 text-[10px] text-[var(--dc-panel-muted)]">
                        {attendee.organizer ? <span>Org</span> : null}
                        {attendee.self ? <span>You</span> : null}
                      </div>
                    </div>
                  );
                })}
                {hiddenAttendeeCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => setShowAllAttendees(true)}
                    className="dc-focusable w-fit rounded text-[11px] font-semibold text-[var(--dc-panel-ink)] underline underline-offset-2"
                  >
                    +{hiddenAttendeeCount} more attendees
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Safe Description */}
        {descriptionLines.length > 0 ? (
          <div className="flex flex-col gap-1 border-t border-[var(--dc-subtle-border)] pt-2.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--dc-panel-muted)]">
              Description
            </span>
            <div
              data-popover-description="true"
              className="space-y-1 break-words text-xs leading-relaxed text-[var(--dc-panel-ink)]"
            >
              {descriptionLines.map((segments, lineIdx) => (
                <p key={lineIdx} className="min-h-[1em]">
                  {segments.map((segment, segIdx) =>
                    segment.type === "link" ? (
                      <a
                        key={segIdx}
                        href={segment.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-[var(--dc-panel-ink)] underline decoration-[var(--dc-focus-ring)] underline-offset-2 hover:opacity-80"
                      >
                        {segment.text}
                      </a>
                    ) : (
                      <React.Fragment key={segIdx}>{segment.text}</React.Fragment>
                    ),
                  )}
                </p>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {/* Footer Actions: RSVP (y/m/n) + Edit / Delete + Open in Google Calendar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-4 py-2.5">
        <div className="flex items-center gap-1">
          {(["accepted", "tentative", "declined"] as const).map((choice) => {
            const labels: Record<RsvpResponseChoice, { text: string; keyHint: string }> = {
              accepted: { text: "Yes", keyHint: "y" },
              tentative: { text: "Maybe", keyHint: "m" },
              declined: { text: "No", keyHint: "n" },
            };
            const isSelectedChoice = activeParticipation?.selfResponseStatus === choice;
            return (
              <button
                key={choice}
                type="button"
                data-rsvp-action={choice}
                disabled={!canActOnActiveParticipation}
                onClick={() => {
                  if (activeParticipation && canActOnActiveParticipation) {
                    onRsvp?.(event, activeParticipation, choice);
                  }
                }}
                className={`dc-focusable rounded-md border px-2 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  isSelectedChoice
                    ? "border-[var(--dc-selected-row-border)] bg-[var(--dc-selected-row-bg)] text-[var(--dc-selected-row-ink)]"
                    : "border-[var(--dc-subtle-border)] bg-[var(--dc-panel-bg)] text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                }`}
              >
                {labels[choice].text}{" "}
                <span className="ml-0.5 text-[10px] opacity-75">
                  {labels[choice].keyHint}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5">
          {onEdit ? (
            <button
              type="button"
              data-edit-action="true"
              disabled={!canActOnActiveParticipation}
              onClick={() => {
                if (activeParticipation && canActOnActiveParticipation) {
                  onEdit(event, activeParticipation);
                }
              }}
              className="dc-focusable rounded-md border border-[var(--dc-subtle-border)] bg-[var(--dc-panel-bg)] px-2 py-1 text-[11px] font-medium text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              Edit
            </button>
          ) : null}
          {onDelete ? (
            <button
              type="button"
              data-delete-action="true"
              disabled={!canActOnActiveParticipation}
              onClick={() => {
                if (activeParticipation && canActOnActiveParticipation) {
                  onDelete(event, activeParticipation);
                }
              }}
              className={`dc-focusable rounded-md border px-2 py-1 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
                isLightPanel
                  ? "border-rose-700/40 bg-rose-700/10 text-rose-900 hover:bg-rose-700/20"
                  : "border-rose-500/25 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20"
              }`}
            >
              Delete
            </button>
          ) : null}
          {safeHtmlLink ? (
            <a
              href={safeHtmlLink}
              target="_blank"
              rel="noopener noreferrer"
              data-google-calendar-link="true"
              className="dc-focusable rounded-md border border-[var(--dc-subtle-border)] bg-[var(--dc-panel-bg)] px-2 py-1 text-[11px] text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
            >
              GCal ↗
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}
