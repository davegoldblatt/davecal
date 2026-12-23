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

export type RsvpResponseChoice = "accepted" | "declined" | "tentative";

export interface EventPopoverProps {
  event: MergedCalendarEvent | null;
  accounts?: readonly AccountRecord[];
  subCalendars?: readonly SubCalendarRecord[];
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

function getRsvpBadgeStyle(status: ResponseStatus | null): { label: string; className: string } {
  switch (status) {
    case "accepted":
      return {
        label: "Yes",
        className: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
      };
    case "tentative":
      return {
        label: "Maybe",
        className: "bg-amber-500/15 text-amber-300 border-amber-500/30",
      };
    case "declined":
      return {
        label: "No",
        className: "bg-rose-500/15 text-rose-300 border-rose-500/30",
      };
    case "needsAction":
    default:
      return {
        label: "Pending",
        className: "bg-white/5 text-gray-400 border-white/10",
      };
  }
}

function getAttendeeStatusGlyph(status: ResponseStatus): { symbol: string; colorClass: string } {
  switch (status) {
    case "accepted":
      return { symbol: "✓", colorClass: "text-emerald-400" };
    case "tentative":
      return { symbol: "?", colorClass: "text-amber-400" };
    case "declined":
      return { symbol: "✗", colorClass: "text-rose-400" };
    default:
      return { symbol: "·", colorClass: "text-gray-500" };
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

  useEffect(() => {
    setSelectedParticipationKey(initialSelectedParticipationKey ?? null);
    setHasExplicitUserSelection(false);
    setShowAllAttendees(false);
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

  const primaryHex = normalizeHexColor(
    activeParticipation?.colorHex ?? event.primaryColorHex
  );
  const safeConferenceUrl = sanitizeExternalUrl(event.conferenceUrl);
  const conferenceProvider = detectConferenceProvider(safeConferenceUrl);
  const safeHtmlLink = sanitizeExternalUrl(event.htmlLink);
  const descriptionLines = tokenizeSafeDescription(event.description);
  const formattedTime = formatEventTimeRange(event, effectiveTimeZone);
  const isDeclined = event.isDeclinedAll || event.status === "cancelled";
  const accountById = new Map(accounts.map((acc) => [acc.id, acc]));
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
        borderTop: `3px solid ${primaryHex}`,
        ...positioningStyle,
      }}
      className={`z-50 flex max-h-[82vh] w-full max-w-[420px] flex-col overflow-hidden rounded-xl border border-white/15 bg-[#121621] text-gray-100 shadow-2xl shadow-black/70 outline-none ${className}`}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-white/10 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {isDeclined ? (
              <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-rose-300">
                Declined
              </span>
            ) : null}
            {event.isTentativeOnly && !isDeclined ? (
              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-300">
                Tentative
              </span>
            ) : null}
            {event.isMutedOnly ? (
              <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-gray-400">
                Muted
              </span>
            ) : null}
            {event.recurringEventId ? (
              <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-gray-300">
                Recurring
              </span>
            ) : null}
          </div>

          <h2
            id="event-popover-title"
            className={`mt-1 text-base font-semibold leading-snug text-white ${
              isDeclined ? "line-through opacity-70" : ""
            }`}
          >
            {event.title || "(No title)"}
          </h2>

          <p className="mt-1 text-xs font-medium text-gray-300">{formattedTime}</p>
        </div>

        <button
          type="button"
          aria-label="Close event details"
          data-popover-close="true"
          onClick={restoreFocusAndClose}
          className="rounded-md p-1 text-sm leading-none text-gray-400 transition hover:bg-white/10 hover:text-white"
        >
          ✕
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-3 text-xs">
        {/* 1-Click Video Call Join CTA */}
        {safeConferenceUrl ? (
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
            className="flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-500"
          >
            <span>Join {conferenceProvider}</span>
            <span className="text-[10px] opacity-80">↗</span>
          </a>
        ) : null}

        {/* Participating Accounts & Per-Account RSVP Selection */}
        {event.participations.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-gray-400">
              <span>Accounts ({event.participations.length})</span>
              {activeParticipation ? (
                <span className="normal-case font-normal text-gray-400">
                  Target: <strong className="text-gray-200">{activeParticipation.shortLabel}</strong>
                </span>
              ) : null}
            </div>
            <div className="flex flex-col gap-1">
              {event.participations.map((participation) => {
                const key = getParticipationKey(participation);
                const isActiveTarget = key === activeParticipationKey;
                const badge = getRsvpBadgeStyle(participation.selfResponseStatus);
                const dotColor = normalizeHexColor(participation.colorHex);
                const accountInfo = accountById.get(participation.accountId);
                const subCalInfo = subCalendarById.get(participation.subCalendarId);
                const hasMultipleAccountCopies = (copiesPerAccount.get(participation.accountId) ?? 0) > 1;
                const subCalLabel = subCalInfo?.summary || (hasMultipleAccountCopies ? participation.subCalendarId : null);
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
                    style={{
                      backgroundColor: isActiveTarget ? hexToRgba(dotColor, 0.16) : undefined,
                      borderColor: isActiveTarget ? hexToRgba(dotColor, 0.45) : undefined,
                    }}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                      isActiveTarget
                        ? "text-white"
                        : "border-white/10 bg-white/[0.03] text-gray-300 hover:bg-white/[0.06]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: dotColor }}
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-semibold">{participation.shortLabel}</span>
                          {subCalLabel ? (
                            <span className="truncate rounded bg-white/10 px-1 py-0.5 text-[10px] text-gray-200">
                              {subCalLabel}
                            </span>
                          ) : null}
                          {accountInfo?.displayName ? (
                            <span className="truncate text-[11px] text-gray-400">
                              {accountInfo.displayName}
                            </span>
                          ) : null}
                        </div>
                        <div className="truncate text-[10px] text-gray-400">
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
                className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200"
              >
                Selected calendar copy is no longer present. Pick an active copy above before taking action.
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Location */}
        {event.location ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-gray-400">
              Location
            </span>
            <span className="break-words text-xs text-gray-200">{event.location}</span>
          </div>
        ) : null}

        {/* Organizer & Attendees */}
        {(event.organizerEmail || attendees.length > 0) ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-gray-400">
              Attendees ({attendees.length})
            </span>
            {event.organizerEmail ? (
              <div className="text-[11px] text-gray-400">
                Organizer: <span className="text-gray-200">{event.organizerEmail}</span>
              </div>
            ) : null}
            {attendees.length > 0 ? (
              <div className="flex flex-col gap-1">
                {visibleAttendees.map((attendee) => {
                  const glyph = getAttendeeStatusGlyph(attendee.responseStatus);
                  return (
                    <div
                      key={`${attendee.email}-${attendee.organizer ? "org" : "att"}`}
                      className="flex items-center justify-between gap-2 text-[11px]"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className={`w-3 shrink-0 text-center font-bold ${glyph.colorClass}`}>
                          {glyph.symbol}
                        </span>
                        <span className="truncate text-gray-200">
                          {attendee.displayName || attendee.email}
                        </span>
                        {attendee.displayName ? (
                          <span className="truncate text-gray-500">{attendee.email}</span>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1 text-[10px] text-gray-400">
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
                    className="w-fit text-[11px] font-medium text-blue-300 hover:underline"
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
          <div className="flex flex-col gap-1 border-t border-white/10 pt-2.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-gray-400">
              Description
            </span>
            <div
              data-popover-description="true"
              className="space-y-1 break-words text-xs leading-relaxed text-gray-300"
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
                        className="text-blue-400 underline decoration-blue-400/50 underline-offset-2 hover:text-blue-300"
                      >
                        {segment.text}
                      </a>
                    ) : (
                      <React.Fragment key={segIdx}>{segment.text}</React.Fragment>
                    )
                  )}
                </p>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {/* Footer Actions: RSVP (y/m/n) + Edit / Delete + Open in Google Calendar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-[#0d1018] px-4 py-2.5">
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
                className={`rounded-md border px-2 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  isSelectedChoice
                    ? "border-blue-400/60 bg-blue-500/20 text-white"
                    : "border-white/10 bg-white/5 text-gray-300 hover:bg-white/10 hover:text-white"
                }`}
              >
                {labels[choice].text}{" "}
                <span className="ml-0.5 text-[10px] text-gray-500">{labels[choice].keyHint}</span>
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
              className="rounded-md border border-white/10 bg-white/5 px-2 py-1 text-[11px] font-medium text-gray-200 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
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
              className="rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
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
              className="rounded-md border border-white/10 px-2 py-1 text-[11px] text-gray-400 hover:bg-white/10 hover:text-gray-200"
            >
              GCal ↗
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}
