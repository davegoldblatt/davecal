"use client";

import React from "react";
import type { MergedCalendarEvent } from "../../types/calendar";
import {
  formatCompactTime,
  hexToRgba,
  isoToWallClockMinutes,
  normalizeHexColor,
  sanitizeExternalUrl,
} from "../../client/layout";
import {
  BASELINE_VARIANT,
  resolveAccountChord,
  resolveAccountIndicatorColors,
  type VariantSpec,
} from "../../client/theme/variants";

export interface EventCardProps {
  event: MergedCalendarEvent;
  timeZone: string;
  variant: "timed" | "banner" | "month-chip";
  variantSpec?: VariantSpec;
  accountColorById?: ReadonlyMap<string, string>;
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

const CLASSIC_HATCH_BACKGROUND =
  "repeating-linear-gradient(-45deg, transparent, transparent 5px, rgba(255,255,255,0.045) 5px, rgba(255,255,255,0.045) 10px)";

function buildVerifiedPatternBackground(
  pattern: "diagonal-hatch" | "riso-halftone" | "silk-weave",
  baseFill: string,
  stripeFill: string
): { image: string; size?: string } {
  if (pattern === "riso-halftone") {
    return {
      image: `radial-gradient(circle, ${stripeFill} 1.35px, ${baseFill} 1.45px)`,
      size: "6px 6px",
    };
  }
  if (pattern === "silk-weave") {
    return {
      image: `repeating-linear-gradient(-35deg, ${baseFill}, ${baseFill} 5px, ${stripeFill} 5px, ${stripeFill} 9px)`,
    };
  }
  return {
    image: `repeating-linear-gradient(-45deg, ${baseFill}, ${baseFill} 5px, ${stripeFill} 5px, ${stripeFill} 10px)`,
  };
}

export function formatVariantEventTime(
  iso: string,
  timeZone: string,
  use24Hour: boolean
): string {
  if (!use24Hour) {
    return formatCompactTime(iso, timeZone);
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const totalMin = Math.floor(isoToWallClockMinutes(ms, timeZone));
  const hh = String(Math.floor(totalMin / 60) % 24).padStart(2, "0");
  const mm = String(totalMin % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function resolveDiurnalPipColor(iso: string, timeZone: string): { color: string; label: string } {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return { color: "#F5A65B", label: "Day" };
  const hour = Math.floor(isoToWallClockMinutes(ms, timeZone) / 60);
  if (hour >= 6 && hour < 11) return { color: "#E87A48", label: "Dawn" };
  if (hour >= 11 && hour < 16) return { color: "#1E8C68", label: "Noon" };
  if (hour >= 16 && hour < 20) return { color: "#C43C68", label: "Dusk" };
  return { color: "#4A5899", label: "Night" };
}

export interface DistinctAccountDot {
  accountId: string;
  coreBg: string;
  ringColor: string;
  shortLabel: string;
  email: string;
}

/**
 * Deduplicates participations strictly by `accountId` so two sub-calendar copies on the
 * same account never masquerade as a multi-account shared meeting.
 */
export function getDistinctAccountDots(
  event: MergedCalendarEvent,
  spec: VariantSpec,
  surfaceBgHex: string,
  accountColorById?: ReadonlyMap<string, string>
): DistinctAccountDot[] {
  const seenAccounts = new Set<string>();
  const out: DistinctAccountDot[] = [];
  for (const p of event.participations) {
    if (seenAccounts.has(p.accountId)) continue;
    seenAccounts.add(p.accountId);
    const liveHex = accountColorById?.get(p.accountId) ?? p.colorHex;
    const ind = resolveAccountIndicatorColors(spec, liveHex, surfaceBgHex);
    out.push({
      accountId: p.accountId,
      coreBg: ind.coreBg,
      ringColor: ind.ringColor,
      shortLabel: p.shortLabel,
      email: p.email,
    });
  }
  return out;
}

/**
 * Unified calendar event card supporting timed blocks, all-day/multi-day banners, and month chips
 * across Classic translucent mode (`v0.4`) and all 11 opaque chromatic editions (`V1`–`V10`, `V★`),
 * preserving compact multi-account pips down to 14px-tall micro cards and <95px narrow columns.
 */
export function EventCard({
  event,
  timeZone,
  variant,
  variantSpec,
  accountColorById,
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
  const spec = variantSpec ?? BASELINE_VARIANT;
  const isClassic = spec.renderMode === "classic-translucent";

  const rawPrimaryHex = normalizeHexColor(
    accountColorById?.get(event.primaryAccountId) ?? event.primaryColorHex
  );
  const accountChord = resolveAccountChord(spec, {
    accountId: event.primaryAccountId,
    fallbackColorHex: rawPrimaryHex,
    accountColorById,
  });

  const isDeclined = event.isDeclinedAll || event.status === "cancelled";
  const isTentative = !isDeclined && event.isTentativeOnly;
  const isMuted = !isDeclined && event.isMutedOnly;

  const isMicroTimed = variant === "timed" && heightPx !== undefined && heightPx < 20;
  const isCompactTimed = variant === "timed" && heightPx !== undefined && heightPx < 36;
  const canStackMeta = variant === "timed" && (heightPx === undefined || heightPx >= 52);

  const activeOpaqueSurface = isDraggingSource
    ? spec.palette.draggingSource
    : isDeclined
      ? spec.palette.declined
      : isMuted
        ? spec.palette.muted
        : accountChord;

  const dotSurfaceHex = isClassic ? "#121621" : activeOpaqueSurface.fill;
  const accountDots = getDistinctAccountDots(event, spec, dotSurfaceHex, accountColorById);
  const hasMultiAccounts = accountDots.length > 1;
  const hasVideo = Boolean(sanitizeExternalUrl(event.conferenceUrl));
  const hasMetaBadges = hasVideo || hasMultiAccounts || Boolean(event.primaryShortLabel);
  const use24h = spec.typography.use24HourLabels;
  const startLabel = event.isAllDay ? "" : formatVariantEventTime(event.startIso, timeZone, use24h);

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

  const radius = variant === "month-chip" && isClassic ? 4 : spec.geometry.radiusPx;
  const leftRadius = variant === "banner" && continuesBefore ? 0 : radius;
  const rightRadius = variant === "banner" && continuesAfter ? 0 : radius;

  const baseCardShadow = isMicroTimed ? "none" : spec.texture.cardShadow;
  const shadowCssVars = {
    "--dc-card-base-shadow": baseCardShadow,
    "--dc-card-extra-shadow": baseCardShadow !== "none" ? baseCardShadow : "0 0 #0000",
  } as React.CSSProperties;

  let cardStyle: React.CSSProperties;
  if (isClassic) {
    const fillAlpha = isDeclined ? 0.06 : isMuted ? 0.08 : isTentative ? 0.11 : 0.18;
    const borderAlpha = isDeclined ? 0.2 : isMuted ? 0.24 : 0.38;
    cardStyle = {
      backgroundColor: hexToRgba(rawPrimaryHex, fillAlpha),
      backgroundImage: isDeclined || isTentative ? CLASSIC_HATCH_BACKGROUND : undefined,
      color: isDeclined ? "#9CA3AF" : isMuted ? "#D1D5DB" : "#F3F4F6",
      borderColor: hexToRgba(rawPrimaryHex, borderAlpha),
      borderLeftWidth: "3px",
      borderLeftColor: rawPrimaryHex,
      borderLeftStyle: isTentative ? "dashed" : "solid",
      borderTopLeftRadius: `${leftRadius}px`,
      borderBottomLeftRadius: `${leftRadius}px`,
      borderTopRightRadius: `${rightRadius}px`,
      borderBottomRightRadius: `${rightRadius}px`,
      ...shadowCssVars,
      ...style,
    };
  } else {
    const usePattern = isDeclined || isTentative || isDraggingSource;
    const patternSpec = usePattern
      ? buildVerifiedPatternBackground(
          spec.texture.tentativePattern,
          activeOpaqueSurface.fill,
          activeOpaqueSurface.hatchFill
        )
      : null;
    const perimeterStyle = isTentative || isDraggingSource ? "dashed" : "solid";
    const borderWidth =
      spec.geometry.cuffStyle === "riso-hard-shadow" && !isMicroTimed ? "1.5px" : "1px";

    cardStyle = {
      backgroundColor: activeOpaqueSurface.fill,
      backgroundImage: patternSpec ? patternSpec.image : "none",
      backgroundSize: patternSpec?.size ?? "auto",
      color: activeOpaqueSurface.ink,
      borderTopWidth: borderWidth,
      borderRightWidth: borderWidth,
      borderBottomWidth: borderWidth,
      borderTopStyle: perimeterStyle,
      borderRightStyle: perimeterStyle,
      borderBottomStyle: perimeterStyle,
      borderTopColor: activeOpaqueSurface.perimeter,
      borderRightColor: activeOpaqueSurface.perimeter,
      borderBottomColor: activeOpaqueSurface.perimeter,
      borderLeftWidth: "3px",
      borderLeftStyle: "solid",
      borderLeftColor: accountChord.edge,
      borderTopLeftRadius: `${leftRadius}px`,
      borderBottomLeftRadius: `${leftRadius}px`,
      borderTopRightRadius: `${rightRadius}px`,
      borderBottomRightRadius: `${rightRadius}px`,
      fontFamily: spec.typography.fontFamily,
      ...shadowCssVars,
      ...style,
    };
  }

  const metaColor = isClassic ? "rgba(209, 213, 219, 0.88)" : activeOpaqueSurface.metaInk;
  const badgeBg = isClassic ? "rgba(255, 255, 255, 0.10)" : accountChord.badgeBg;
  const badgeInk = isClassic ? "#E5E7EB" : accountChord.badgeInk;

  const fullAccessibleLabel = [
    event.title || "(No title)",
    startLabel ? `(${startLabel})` : "",
    hasMultiAccounts
      ? `[${accountDots.length} accounts]`
      : event.primaryShortLabel
        ? `[${event.primaryShortLabel}]`
        : "",
    isTentative ? "Tentative" : isDeclined ? "Declined" : isMuted ? "Muted" : "",
    event.location ? `@ ${event.location}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const stateClasses = [
    isClassic
      ? isDraggingSource
        ? "opacity-35 z-10 cursor-grabbing select-none"
        : isDeclined
          ? "opacity-65"
          : isMuted
            ? "opacity-75"
            : ""
      : "",
    isDraggingSource
      ? "z-10 cursor-grabbing select-none"
      : isSelected || isFocused
        ? `z-20 ${isDraggable ? "cursor-grab select-none" : ""}`
        : `z-10 ${isClassic ? "hover:brightness-110 " : ""}${
            isDraggable ? "cursor-grab select-none" : ""
          }`,
    "dc-event-card focus:outline-none",
  ]
    .filter(Boolean)
    .join(" ");

  const commonProps = {
    type: "button" as const,
    "data-calendar-event": "true",
    "data-event-key": event.mergeKey,
    "data-primary-event-id": event.primaryEventId,
    "data-declined": isDeclined ? "true" : "false",
    "data-tentative": isTentative ? "true" : "false",
    "data-muted": isMuted ? "true" : "false",
    "data-draggable": isDraggable ? "true" : "false",
    "data-micro-card": isMicroTimed ? "true" : undefined,
    "data-focused-ring": isSelected || isFocused ? "true" : undefined,
    ...(isDraggingSource ? { "data-dragging-source": "true" } : {}),
    "aria-selected": isSelected,
    title: fullAccessibleLabel,
    onClick: handleClick,
    onDoubleClick: handleDoubleClick,
    onPointerDown: handlePointerDown,
    style: cardStyle,
  };

  const cuffStyle = spec.geometry.cuffStyle;
  const hasDualKasaneCuff =
    !isClassic &&
    !isDeclined &&
    !isMuted &&
    (cuffStyle === "kasane-dual" || cuffStyle === "turrell-filament");

  const renderLiningDecoration = (exposeTopHem: boolean) => {
    if (isClassic || isDeclined || isMuted) return null;
    if (hasDualKasaneCuff) {
      return (
        <>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-0 bottom-0 left-0 w-[1.5px] @[96px]:w-[2.5px]"
            style={{ backgroundColor: accountChord.lining }}
          />
          {exposeTopHem ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0 right-0 left-0 hidden h-[2px] @[120px]:block"
              style={{ backgroundColor: accountChord.lining }}
            />
          ) : null}
        </>
      );
    }
    if (cuffStyle === "bezold-thread") {
      return (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 left-0 w-[1px]"
          style={{ backgroundColor: accountChord.lining }}
        />
      );
    }
    return null;
  };

  const renderAccountDots = (size: "compact" | "normal", maxCount = 3) => {
    if (!hasMultiAccounts) return null;
    const dotDim = size === "compact" ? "h-1.5 w-1.5" : "h-2 w-2";
    return (
      <span
        data-multi-account-pips="true"
        aria-label={`${accountDots.length} accounts`}
        className="flex shrink-0 items-center gap-0.5"
      >
        {accountDots.slice(0, maxCount).map((dot) => (
          <span
            key={dot.accountId}
            title={`${dot.shortLabel} (${dot.email})`}
            className={`inline-block rounded-full ${dotDim}`}
            style={{
              backgroundColor: dot.coreBg,
              boxShadow: `0 0 0 1px ${dot.ringColor}`,
            }}
          />
        ))}
      </span>
    );
  };

  if (variant === "banner") {
    return (
      <button
        {...commonProps}
        className={`@container group relative flex h-[22px] w-full shrink-0 items-center justify-between gap-1 overflow-hidden border px-1.5 text-left text-[11px] leading-none transition-[color,background-color,border-color,opacity,filter] ${stateClasses} ${className}`}
      >
        {renderLiningDecoration(true)}
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden pl-0.5">
          {continuesBefore ? (
            <span className="shrink-0 text-[9px]" style={{ color: metaColor }} aria-hidden="true">
              ◀
            </span>
          ) : null}
          {isTentative ? (
            <span
              className="hidden shrink-0 rounded px-1 py-[1px] text-[9px] font-bold @[96px]:inline-block"
              style={{ backgroundColor: badgeBg, color: badgeInk }}
            >
              ?
            </span>
          ) : null}
          <span className={`min-w-0 flex-1 truncate font-semibold ${isDeclined ? "line-through" : ""}`}>
            {event.title || "(No title)"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {renderAccountDots("compact", 3)}
          {continuesAfter ? (
            <span className="text-[9px]" style={{ color: metaColor }} aria-hidden="true">
              ▶
            </span>
          ) : null}
        </div>
      </button>
    );
  }

  if (variant === "month-chip") {
    const showDiurnalPip =
      !isClassic && !event.isAllDay && spec.availability.monthDaySummary === "diurnal-pips";
    const diurnalPip = showDiurnalPip ? resolveDiurnalPipColor(event.startIso, timeZone) : null;

    return (
      <button
        {...commonProps}
        className={`@container group relative flex h-[20px] w-full shrink-0 items-center justify-between gap-1 overflow-hidden border px-1 @[96px]:px-1.5 text-left text-[11px] leading-none transition-[color,background-color,border-color,opacity,filter] ${stateClasses} ${className}`}
      >
        {renderLiningDecoration(false)}
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden pl-0.5">
          {diurnalPip ? (
            <span
              aria-hidden="true"
              title={diurnalPip.label}
              className="h-2 w-1 shrink-0 rounded-[1px]"
              style={{ backgroundColor: diurnalPip.color }}
            />
          ) : null}
          {startLabel ? (
            <span
              className={`${isClassic ? "" : "hidden @[88px]:inline "}shrink-0 text-[10px] font-medium`}
              style={{
                color: metaColor,
                fontFamily: spec.typography.monoFontFamily,
              }}
            >
              {startLabel}
            </span>
          ) : null}
          <span className={`min-w-0 flex-1 truncate font-semibold ${isDeclined ? "line-through" : ""}`}>
            {event.title || "(No title)"}
          </span>
        </div>
        {renderAccountDots("compact", 3)}
      </button>
    );
  }

  // =========================================================================
  // REGIME 1: MICRO TIMED CARD (< 20px tall, e.g. 14px 15-minute slots)
  // Strict 1-line layout, zero vertical padding, compact multi-account pips preserved even <95px!
  // =========================================================================
  if (isMicroTimed) {
    return (
      <button
        {...commonProps}
        className={`@container group absolute flex items-center justify-between gap-1 overflow-hidden border px-1 py-0 text-left transition-[color,background-color,border-color,opacity,filter] ${stateClasses} ${className}`}
      >
        {renderLiningDecoration(false)}
        <span
          className={`min-w-0 flex-1 truncate pl-0.5 text-[10.5px] font-semibold leading-none ${
            isDeclined ? "line-through" : ""
          }`}
        >
          {event.title || "(No title)"}
        </span>
        {startLabel ? (
          <span
            className="hidden shrink-0 text-[9.5px] leading-none @[96px]:inline"
            style={{
              color: metaColor,
              fontFamily: spec.typography.monoFontFamily,
            }}
          >
            {startLabel}
          </span>
        ) : null}
        {renderAccountDots("compact", 2)}
      </button>
    );
  }

  // =========================================================================
  // REGIMES 2–4: STANDARD TIMED CARDS (>= 20px tall across <96px, 96-119px, >=120px widths)
  // =========================================================================
  const metaRowLayoutClass = canStackMeta
    ? hasVideo
      ? "flex-col gap-0.5 @[120px]:flex-row @[120px]:items-center @[120px]:justify-between @[120px]:gap-1"
      : "flex-col gap-0.5 @[96px]:flex-row @[96px]:items-center @[96px]:justify-between @[96px]:gap-1"
    : "flex-row items-center justify-between gap-1";

  return (
    <button
      {...commonProps}
      className={`@container group absolute flex flex-col justify-start overflow-hidden border px-1 @[96px]:px-1.5 py-0.5 text-left transition-[color,background-color,border-color,opacity,filter] ${stateClasses} ${className}`}
    >
      {renderLiningDecoration(!isCompactTimed)}
      <div className="flex w-full min-w-0 items-center justify-between gap-1 pl-0.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {isTentative ? (
            <span
              className="hidden shrink-0 rounded px-1 text-[9px] font-bold @[96px]:inline-block"
              style={{ backgroundColor: badgeBg, color: badgeInk }}
            >
              ?
            </span>
          ) : null}
          <span
            className={`min-w-0 flex-1 truncate text-[11px] font-semibold leading-tight ${
              isDeclined ? "line-through" : ""
            }`}
          >
            {event.title || "(No title)"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {isCompactTimed && startLabel ? (
            <span
              className="hidden shrink-0 text-[10px] @[96px]:inline"
              style={{
                color: metaColor,
                fontFamily: spec.typography.monoFontFamily,
              }}
            >
              {startLabel}
            </span>
          ) : null}
          {/* Keep compact multi-account pips visible on 20–36px compact cards AND narrow <120px tall cards */}
          {hasMultiAccounts ? (
            <span className={isCompactTimed ? "flex" : "flex @[120px]:hidden"}>
              {renderAccountDots("compact", 2)}
            </span>
          ) : null}
        </div>
      </div>

      {!isCompactTimed ? (
        <div
          className={`mt-0.5 flex w-full min-w-0 pl-0.5 text-[10px] leading-tight ${metaRowLayoutClass}`}
          style={{ color: metaColor }}
        >
          <div className="flex min-w-0 items-center gap-1 overflow-hidden">
            {startLabel ? (
              <span
                className="shrink-0 font-medium"
                style={{ fontFamily: spec.typography.monoFontFamily }}
              >
                {startLabel}
              </span>
            ) : null}
            {event.location ? (
              <span className="hidden truncate @[120px]:inline">· {event.location}</span>
            ) : null}
          </div>
          {hasMetaBadges ? (
            <div className="hidden max-w-full min-w-0 shrink-0 items-center gap-1 overflow-hidden @[120px]:flex">
              {hasVideo ? (
                <span
                  title="Video call link available"
                  className="shrink-0 rounded px-1 py-[1px] text-[9px] font-semibold"
                  style={{
                    backgroundColor: badgeBg,
                    color: isClassic ? "#6EE7B7" : badgeInk,
                  }}
                >
                  VC
                </span>
              ) : null}
              {hasMultiAccounts ? (
                renderAccountDots("normal", 4)
              ) : event.primaryShortLabel ? (
                <span
                  title={event.primaryShortLabel}
                  className="min-w-0 max-w-[52px] truncate rounded px-1 py-[1px] text-[9px] font-semibold"
                  style={{
                    backgroundColor: isClassic ? "rgba(0,0,0,0.28)" : badgeBg,
                    color: isClassic ? "#D1D5DB" : badgeInk,
                  }}
                >
                  {event.primaryShortLabel}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </button>
  );
}
