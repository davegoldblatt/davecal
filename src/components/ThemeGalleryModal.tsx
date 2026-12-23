"use client";

import React, { useEffect, useMemo, useRef } from "react";
import { handleDialogTabTrap } from "../client/keyboard/focusTrap";
import {
  GALLERY_VARIANT_SPECS,
  getVariantSpec,
  type ThemeId,
} from "../client/theme/variants";

export interface ThemeGalleryModalProps {
  open: boolean;
  committedThemeId: ThemeId;
  pinnedThemeId: ThemeId;
  previewThemeId: ThemeId | null;
  returnFocusElement?: HTMLElement | null;
  onPreviewTheme: (themeId: ThemeId | null) => void;
  onApplyTheme: (themeId: ThemeId) => void;
  onCancel: () => void;
  onPinTheme: (themeId: ThemeId) => void;
  onSwapPinnedTheme: () => void;
}

export function stepGalleryIndex(
  currentIndex: number,
  key: string,
  total: number,
  columns = 3
): number | null {
  if (total <= 0) return null;
  const clamped = Math.max(0, Math.min(total - 1, currentIndex));
  if (key === "ArrowRight") {
    return (clamped + 1) % total;
  }
  if (key === "ArrowLeft") {
    return (clamped - 1 + total) % total;
  }
  if (key === "ArrowDown") {
    const next = clamped + columns;
    return next < total ? next : clamped % columns;
  }
  if (key === "ArrowUp") {
    const prev = clamped - columns;
    if (prev >= 0) return prev;
    const col = clamped % columns;
    const lastRowStart = Math.floor((total - 1) / columns) * columns;
    const candidate = lastRowStart + col;
    return candidate < total ? candidate : Math.max(0, candidate - columns);
  }
  return null;
}

export function ThemeGalleryModal({
  open,
  committedThemeId,
  pinnedThemeId,
  previewThemeId,
  returnFocusElement,
  onPreviewTheme,
  onApplyTheme,
  onCancel,
  onPinTheme,
  onSwapPinnedTheme,
}: ThemeGalleryModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Map<ThemeId, HTMLButtonElement>>(new Map());
  const fallbackReturnFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const selectedId: ThemeId = previewThemeId ?? committedThemeId;
  const selectedIndex = useMemo(() => {
    const idx = GALLERY_VARIANT_SPECS.findIndex((s) => s.id === selectedId);
    return idx >= 0 ? idx : 0;
  }, [selectedId]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      fallbackReturnFocusRef.current =
        returnFocusElement ??
        (typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null);
      const initialId = previewThemeId ?? committedThemeId;
      requestAnimationFrame(() => {
        const cardEl = cardRefs.current.get(initialId);
        if (cardEl) {
          cardEl.focus();
        } else {
          dialogRef.current?.focus();
        }
      });
    } else if (!open && wasOpenRef.current) {
      const target = returnFocusElement ?? fallbackReturnFocusRef.current;
      fallbackReturnFocusRef.current = null;
      if (target && typeof document !== "undefined") {
        requestAnimationFrame(() => {
          const active = document.activeElement;
          const focusUnowned =
            !active || active === document.body || !active.isConnected;
          const hasAnotherOverlay = Boolean(
            document.querySelector(
              '[aria-modal="true"], [data-keyboard-modal="true"], [data-event-popover]',
            ),
          );
          if (target.isConnected && focusUnowned && !hasAnotherOverlay) {
            target.focus();
          }
        });
      }
    }
    wasOpenRef.current = open;
  }, [open, committedThemeId, previewThemeId, returnFocusElement]);

  if (!open) return null;

  const activeChoice =
    GALLERY_VARIANT_SPECS[selectedIndex] ?? getVariantSpec(selectedId);
  const committedSpec = getVariantSpec(committedThemeId);
  const pinnedSpec = getVariantSpec(pinnedThemeId);

  const moveSelectionToIndex = (nextIndex: number) => {
    const spec = GALLERY_VARIANT_SPECS[nextIndex];
    if (!spec) return;
    onPreviewTheme(spec.id);
    const cardEl = cardRefs.current.get(spec.id);
    if (cardEl) {
      cardEl.focus({ preventScroll: true });
      if (typeof cardEl.scrollIntoView === "function") {
        cardEl.scrollIntoView({ block: "nearest" });
      }
    }
  };

  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.key === "Process" || e.keyCode === 229) {
      return;
    }
    if (handleDialogTabTrap(e, dialogRef.current)) {
      return;
    }
    if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
      return;
    }
    if (!e.metaKey && !e.ctrlKey && !e.altKey) {
      const cols =
        typeof window !== "undefined" && window.innerWidth < 768
          ? window.innerWidth < 640
            ? 1
            : 2
          : 3;
      const stepped = stepGalleryIndex(
        selectedIndex,
        e.key,
        GALLERY_VARIANT_SPECS.length,
        cols
      );
      if (stepped !== null) {
        e.preventDefault();
        e.stopPropagation();
        moveSelectionToIndex(stepped);
        return;
      }
    }

    // Enter commits the currently previewed theme UNLESS focus is on a secondary control
    // (Pin, Swap A↔B, or Cancel), which must run its own native button click action.
    if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key === "Enter") {
      const targetEl = e.target instanceof HTMLElement ? e.target : null;
      if (targetEl?.closest('[data-gallery-secondary-action="true"]')) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onApplyTheme(activeChoice.id);
    }
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Theme Gallery"
      data-keyboard-modal="true"
      data-testid="theme-gallery-modal"
      onKeyDown={handleDialogKeyDown}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onCancel();
        }
      }}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/25 px-3 pt-14 outline-none"
    >
      <div
        style={{
          backgroundColor: "var(--dc-panel-bg)",
          color: "var(--dc-panel-ink)",
          borderColor: "var(--dc-panel-border)",
        }}
        className="flex max-h-[80vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border shadow-2xl shadow-black/50"
      >
        {/* Gallery Header */}
        <div
          style={{ borderColor: "var(--dc-subtle-border)" }}
          className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold tracking-tight">
                Chromatic Editions
              </h2>
              <span
                style={{
                  backgroundColor: "var(--dc-subtle-bg)",
                  color: "var(--dc-panel-muted)",
                  borderColor: "var(--dc-subtle-border)",
                }}
                className="rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold"
              >
                Previewing {activeChoice.code} · {activeChoice.name}
              </span>
            </div>
            <p
              style={{ color: "var(--dc-panel-muted)" }}
              className="mt-0.5 truncate text-xs"
            >
              Arrow keys or click to live-preview on your schedule · Enter to apply · Esc to revert ({committedSpec.code})
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-gallery-secondary-action="true"
              data-testid="theme-gallery-swap-ab"
              onClick={onSwapPinnedTheme}
              title={`Swap active (${committedSpec.code}) and pinned (${pinnedSpec.code}) themes`}
              style={{
                backgroundColor: "var(--dc-subtle-bg)",
                borderColor: "var(--dc-subtle-border)",
                color: "var(--dc-panel-ink)",
              }}
              className="dc-focusable rounded-lg border px-2.5 py-1 text-xs font-medium transition hover:opacity-90"
            >
              A↔B ({committedSpec.code} / {pinnedSpec.code})
            </button>

            <button
              type="button"
              data-gallery-secondary-action="true"
              data-testid="theme-gallery-cancel"
              onClick={onCancel}
              style={{
                backgroundColor: "var(--dc-subtle-bg)",
                borderColor: "var(--dc-subtle-border)",
                color: "var(--dc-panel-ink)",
              }}
              className="dc-focusable rounded-lg border px-2.5 py-1 text-xs font-medium transition hover:opacity-90"
            >
              Cancel (Esc)
            </button>

            <button
              type="button"
              data-testid="theme-gallery-apply"
              onClick={() => onApplyTheme(activeChoice.id)}
              style={{
                backgroundColor: "var(--dc-cta-bg)",
                color: "var(--dc-cta-ink)",
              }}
              className="dc-focusable rounded-lg px-3 py-1 text-xs font-semibold transition hover:opacity-90"
            >
              Apply {activeChoice.code} (↵)
            </button>
          </div>
        </div>

        {/* 12-Edition 3-Column Scrollable Grid */}
        <div
          role="listbox"
          aria-label="Chromatic theme editions"
          className="grid grid-cols-1 gap-2.5 overflow-y-auto p-3.5 sm:grid-cols-2 md:grid-cols-3"
        >
          {GALLERY_VARIANT_SPECS.map((spec) => {
            const isPreviewed = activeChoice.id === spec.id;
            const isCommitted = committedThemeId === spec.id;
            const isPinned = pinnedThemeId === spec.id;

            return (
              <div
                key={spec.id}
                style={{
                  backgroundColor: spec.canvas.appBg,
                  color: spec.canvas.appInk,
                  borderColor: isPreviewed
                    ? spec.canvas.focusRing
                    : spec.canvas.panelBorder,
                  boxShadow: isPreviewed
                    ? `0 0 0 1.5px ${spec.canvas.focusRingInner}, 0 0 0 3px ${spec.canvas.focusRing}`
                    : undefined,
                }}
                className="relative flex flex-col justify-between overflow-hidden rounded-xl border transition"
              >
                <button
                  ref={(el) => {
                    if (el) {
                      cardRefs.current.set(spec.id, el);
                    } else {
                      cardRefs.current.delete(spec.id);
                    }
                  }}
                  type="button"
                  role="option"
                  aria-selected={isPreviewed}
                  data-theme-card={spec.id}
                  onFocus={() => {
                    if (selectedId !== spec.id) {
                      onPreviewTheme(spec.id);
                    }
                  }}
                  onClick={(e) => {
                    if (e.altKey) {
                      onPinTheme(spec.id);
                      return;
                    }
                    onPreviewTheme(spec.id);
                  }}
                  onDoubleClick={() => onApplyTheme(spec.id)}
                  className="dc-focusable flex flex-1 flex-col text-left outline-none"
                >
                  {/* Miniature Edition Header Band */}
                  <div
                    style={{
                      backgroundColor: spec.canvas.headerBg,
                      color: spec.canvas.headerInk,
                      borderColor: spec.canvas.headerBorder,
                    }}
                    className="flex w-full items-center justify-between gap-1.5 border-b px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        style={{
                          backgroundColor: spec.canvas.todayBadgeBg,
                          color: spec.canvas.todayBadgeInk,
                        }}
                        className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold"
                      >
                        {spec.code}
                      </span>
                      <span className="truncate text-xs font-semibold">
                        {spec.name}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {spec.recommended && (
                        <span
                          style={{
                            backgroundColor: spec.canvas.ctaBg,
                            color: spec.canvas.ctaInk,
                          }}
                          className="rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider"
                        >
                          Recommended
                        </span>
                      )}
                      {isCommitted && (
                        <span
                          style={{
                            backgroundColor: spec.canvas.activeTabBg,
                            color: spec.canvas.activeTabInk,
                          }}
                          className="rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider"
                        >
                          Active
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Card Body + 8 Composite Chord Chips */}
                  <div className="flex flex-1 flex-col justify-between gap-2 p-2.5">
                    <p
                      style={{ color: spec.canvas.appMuted }}
                      className="line-clamp-2 text-[11px] leading-snug"
                    >
                      {spec.subtitle}
                    </p>

                    {/* 8 Composite (Fill + Edge Cuff + Perimeter) Chords */}
                    <div
                      aria-hidden="true"
                      className="grid grid-cols-8 gap-1 pt-0.5"
                    >
                      {spec.palette.chords.map((chord, chordIdx) => (
                        <span
                          key={`${spec.id}-ch-${chordIdx}`}
                          title={chord.name}
                          style={{
                            backgroundColor: chord.fill,
                            borderColor: chord.perimeter,
                            borderLeftWidth: "3px",
                            borderLeftColor: chord.edge,
                            borderRadius: `${Math.min(4, spec.geometry.radiusPx)}px`,
                          }}
                          className="h-4 border"
                        />
                      ))}
                    </div>
                  </div>
                </button>

                {/* Footer Strip: Light/Dark Tag + A↔B Pin Control */}
                <div
                  style={{
                    backgroundColor: spec.canvas.panelBg,
                    color: spec.canvas.panelMuted,
                    borderColor: spec.canvas.subtleBorder,
                  }}
                  className="flex items-center justify-between border-t px-2.5 py-1 text-[10px]"
                >
                  <span className="font-medium">
                    {spec.isLightCanvas ? "Light canvas" : "Dark canvas"}
                    {spec.isDefault ? " · Default" : ""}
                  </span>
                  <button
                    type="button"
                    data-gallery-secondary-action="true"
                    data-pin-theme={spec.id}
                    aria-pressed={isPinned}
                    onClick={() => onPinTheme(spec.id)}
                    style={
                      isPinned
                        ? {
                            backgroundColor: spec.canvas.ctaBg,
                            color: spec.canvas.ctaInk,
                          }
                        : {
                            color: spec.canvas.panelInk,
                          }
                    }
                    className="dc-focusable rounded px-1.5 py-0.5 font-semibold transition hover:opacity-85"
                  >
                    {isPinned ? "Pinned B" : "Pin A↔B"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
