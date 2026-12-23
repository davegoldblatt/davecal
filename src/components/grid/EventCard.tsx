"use client";

import React from "react";
import type { MergedCalendarEvent } from "../../types/calendar";
import {
  formatCompactTime,
  hexToRgba,
  normalizeHexColor,
  sanitizeExternalUrl,
} from "../../client/layout";

export interface EventCardProps {
  event: MergedCalendarEvent;
  timeZone: string;
  variant: "timed" | "banner" | "month-chip";
  style?: React.CSSProperties;
  heightPx?: number;
  isSelected?: boolean;
  isFocused?: boolean;
  continuesBefore?: boolean;
  continuesAfter?: boolean;
  isDraggable?: boolean;
  isDraggingSource?: boolean;
  onClick?: (event: MergedCalendarEvent, element: HTMLElement) => void;
  onDoubleClick?: (event: MergedCalendarEvent, element: HTMLElement) => void;
  onPointerDown?: (
    event: MergedCalendarEvent,
    e: React.PointerEvent<HTMLButtonElement>
  ) => void;
  className?: string;
}

const HATCH_BACKGROUND =
  "repeating-linear-gradient(-45deg, transparent, transparent 5px, rgba(255,255,255,0.045) 5px, rgba(255,255,255,0.045) 10px)";

function getParticipationsSummary(event: MergedCalendarEvent) {
  const seen = new Set<string>();
  const uniqueColors: Array<{ key: string; colorHex: string; shortLabel: string; email: string }> =
    [];
  for (const p of event.participations) {
    const key = `${p.accountId}:${p.colorHex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueColors.push({
      key: `${p.accountId}::${p.subCalendarId}::${p.eventId}`,
      colorHex: normalizeHexColor(p.colorHex),
      shortLabel: p.shortLabel,
      email: p.email,
    });
  }
  return uniqueColors;
}

/**
 * Shared dark-mode calendar event card supporting timed blocks, all-day/multi-day banners, and month chips.
 */
export function EventCard({
  event,
  timeZone,
  variant,
  style,
  heightPx,
  isSelected = false,
  isFocused = false,
  continuesBefore = false,
  continuesAfter = false,
  isDraggable = false,
  isDraggingSource = false,
  onClick,
  onDoubleClick,
  onPointerDown,
  className = "",
}: EventCardProps) {
  const primaryHex = normalizeHexColor(event.primaryColorHex);
  const isDeclined = event.isDeclinedAll || event.status === "cancelled";
  const isTentative = !isDeclined && event.isTentativeOnly;
  const isMuted = !isDeclined && event.isMutedOnly;
  const isCompactTimed = variant === "timed" && heightPx !== undefined && heightPx < 36;
  const canStackMeta = variant === "timed" && (heightPx === undefined || heightPx >= 52);
  const hasMultiAccounts = event.participations.length > 1;
  const accountDots = getParticipationsSummary(event);
  const hasVideo = Boolean(sanitizeExternalUrl(event.conferenceUrl));
  const hasMetaBadges = hasVideo || hasMultiAccounts || Boolean(event.primaryShortLabel);
  const startLabel = event.isAllDay ? "" : formatCompactTime(event.startIso, timeZone);

  const fillAlpha = isDeclined ? 0.06 : isMuted ? 0.08 : isTentative ? 0.11 : 0.18;
  const borderAlpha = isDeclined ? 0.2 : isMuted ? 0.24 : 0.38;

  const cardStyle: React.CSSProperties = {
    backgroundColor: hexToRgba(primaryHex, fillAlpha),
    backgroundImage: isDeclined || isTentative ? HATCH_BACKGROUND : undefined,
    borderColor: hexToRgba(primaryHex, borderAlpha),
    borderLeftWidth: "3px",
    borderLeftColor: primaryHex,
    borderLeftStyle: isTentative ? "dashed" : "solid",
    ...style,
  };

  const stateClasses = [
    isDeclined ? "opacity-55 text-gray-400" : isMuted ? "opacity-65 text-gray-300" : "text-gray-100",
    isDraggingSource
      ? "opacity-35 ring-1 ring-dashed ring-white/35 z-10 cursor-grabbing select-none"
      : isSelected || isFocused
        ? `ring-2 ring-white/85 ring-offset-1 ring-offset-[#0b0d12] z-20 shadow-lg shadow-black/50 ${
            isDraggable ? "cursor-grab select-none" : ""
          }`
        : `hover:brightness-110 z-10 ${isDraggable ? "cursor-grab select-none" : ""}`,
  ].join(" ");

  const cornerRounding = [
    continuesBefore ? "rounded-l-none" : "rounded-l-[5px]",
    continuesAfter ? "rounded-r-none" : "rounded-r-[5px]",
  ].join(" ");

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    onClick?.(event, e.currentTarget);
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    onDoubleClick?.(event, e.currentTarget);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    onPointerDown?.(event, e);
  };

  const commonProps = {
    type: "button" as const,
    "data-event-key": event.mergeKey,
    "data-primary-event-id": event.primaryEventId,
    "data-declined": isDeclined ? "true" : "false",
    "data-tentative": isTentative ? "true" : "false",
    "data-muted": isMuted ? "true" : "false",
    "data-draggable": isDraggable ? "true" : "false",
    ...(isDraggingSource ? { "data-dragging-source": "true" } : {}),
    "aria-selected": isSelected,
    onClick: handleClick,
    onDoubleClick: handleDoubleClick,
    onPointerDown: handlePointerDown,
    style: cardStyle,
  };

  if (variant === "banner") {
    return (
      <button
        {...commonProps}
        title={event.title}
        className={`group flex h-[22px] w-full items-center justify-between gap-1.5 overflow-hidden border px-1.5 text-left text-[11px] leading-none transition focus:outline-none ${cornerRounding} ${stateClasses} ${className}`}
      >
        <div className="flex min-w-0 items-center gap-1 overflow-hidden">
          {continuesBefore ? (
            <span className="shrink-0 text-[9px] text-gray-400" aria-hidden="true">
              ◀
            </span>
          ) : null}
          {isTentative ? (
            <span className="shrink-0 rounded bg-white/10 px-1 py-0.5 text-[9px] font-semibold text-gray-200">
              ?
            </span>
          ) : null}
          <span className={`truncate font-medium ${isDeclined ? "line-through" : ""}`}>
            {event.title || "(No title)"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {hasMultiAccounts ? (
            <span className="flex items-center gap-0.5" aria-label="Shared across multiple accounts">
              {accountDots.map((dot) => (
                <span
                  key={dot.key}
                  title={`${dot.shortLabel} (${dot.email})`}
                  className="inline-block h-2 w-2 rounded-full ring-1 ring-black/40"
                  style={{ backgroundColor: dot.colorHex }}
                />
              ))}
            </span>
          ) : null}
          {continuesAfter ? (
            <span className="text-[9px] text-gray-400" aria-hidden="true">
              ▶
            </span>
          ) : null}
        </div>
      </button>
    );
  }

  if (variant === "month-chip") {
    return (
      <button
        {...commonProps}
        title={`${startLabel ? `${startLabel} ` : ""}${event.title}`}
        className={`group flex h-[20px] w-full items-center justify-between gap-1 overflow-hidden rounded-[4px] border px-1.5 text-left text-[11px] leading-none transition focus:outline-none ${stateClasses} ${className}`}
      >
        <div className="flex min-w-0 items-center gap-1 overflow-hidden">
          {startLabel ? (
            <span className="shrink-0 font-mono text-[10px] text-gray-300/90">{startLabel}</span>
          ) : null}
          <span className={`truncate font-medium ${isDeclined ? "line-through" : ""}`}>
            {event.title || "(No title)"}
          </span>
        </div>
        {hasMultiAccounts ? (
          <span className="flex shrink-0 items-center gap-0.5">
            {accountDots.slice(0, 3).map((dot) => (
              <span
                key={dot.key}
                title={`${dot.shortLabel} (${dot.email})`}
                className="inline-block h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: dot.colorHex }}
              />
            ))}
          </span>
        ) : null}
      </button>
    );
  }

  const metaRowLayoutClass = canStackMeta
    ? hasVideo
      ? "flex-col gap-0.5 @[120px]:flex-row @[120px]:items-center @[120px]:justify-between @[120px]:gap-1"
      : "flex-col gap-0.5 @[96px]:flex-row @[96px]:items-center @[96px]:justify-between @[96px]:gap-1"
    : "flex-row items-center justify-between gap-1";

  const metaBadgesLayoutClass = canStackMeta
    ? hasVideo
      ? "flex @[120px]:shrink-0"
      : "flex @[96px]:shrink-0"
    : startLabel
      ? hasVideo
        ? "hidden @[120px]:flex @[120px]:shrink-0"
        : "hidden @[96px]:flex @[96px]:shrink-0"
      : "flex";

  return (
    <button
      {...commonProps}
      title={`${event.title}${startLabel ? ` (${startLabel})` : ""}`}
      className={`@container group absolute flex flex-col justify-start overflow-hidden rounded-[5px] border px-1.5 py-0.5 text-left transition focus:outline-none ${stateClasses} ${className}`}
    >
      <div className="flex w-full min-w-0 items-center justify-between gap-1">
        <div className="flex min-w-0 items-center gap-1 overflow-hidden">
          {isTentative ? (
            <span className="shrink-0 rounded bg-white/10 px-1 text-[9px] font-semibold text-gray-200">
              ?
            </span>
          ) : null}
          <span
            className={`truncate text-[11px] font-semibold leading-tight ${
              isDeclined ? "line-through" : ""
            }`}
          >
            {event.title || "(No title)"}
          </span>
        </div>
        {isCompactTimed && startLabel ? (
          <span className="hidden shrink-0 font-mono text-[10px] text-gray-300/80 @[96px]:inline">
            {startLabel}
          </span>
        ) : null}
      </div>

      {!isCompactTimed ? (
        <div
          className={`mt-0.5 flex w-full min-w-0 text-[10px] leading-tight text-gray-300/85 ${metaRowLayoutClass}`}
        >
          <div className="flex min-w-0 items-center gap-1 overflow-hidden">
            {startLabel ? <span className="shrink-0 font-mono">{startLabel}</span> : null}
            {event.location ? (
              <span className="truncate text-gray-400">· {event.location}</span>
            ) : null}
          </div>
          {hasMetaBadges ? (
            <div
              className={`max-w-full min-w-0 items-center gap-1 overflow-hidden ${metaBadgesLayoutClass}`}
            >
              {hasVideo ? (
                <span
                  title="Video call link available"
                  className="shrink-0 rounded bg-white/10 px-1 py-[1px] text-[9px] font-medium text-emerald-300"
                >
                  VC
                </span>
              ) : null}
              {hasMultiAccounts ? (
                <span
                  className="flex shrink-0 items-center gap-0.5"
                  aria-label={`${event.participations.length} accounts`}
                >
                  {accountDots.slice(0, 4).map((dot) => (
                    <span
                      key={dot.key}
                      title={`${dot.shortLabel} (${dot.email})`}
                      className="inline-block h-2 w-2 rounded-full ring-1 ring-black/50"
                      style={{ backgroundColor: dot.colorHex }}
                    />
                  ))}
                </span>
              ) : event.primaryShortLabel ? (
                <span
                  title={event.primaryShortLabel}
                  className="min-w-0 max-w-[52px] truncate rounded bg-black/25 px-1 py-[1px] text-[9px] font-medium text-gray-300"
                >
                  {event.primaryShortLabel}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : hasMultiAccounts ? (
        <div className="mt-0.5 flex items-center gap-0.5">
          {accountDots.slice(0, 4).map((dot) => (
            <span
              key={dot.key}
              title={`${dot.shortLabel} (${dot.email})`}
              className="inline-block h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: dot.colorHex }}
            />
          ))}
        </div>
      ) : null}
    </button>
  );
}
