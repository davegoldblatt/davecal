"use client";

import React, { useEffect, useMemo, useRef } from "react";
import { handleDialogTabTrap } from "../client/keyboard/focusTrap";
import {
  getShortcutsByCategory,
  SHORTCUT_CATEGORIES,
} from "../client/keyboard/shortcuts";

export interface ShortcutHudProps {
  open: boolean;
  onClose: () => void;
}

export function ShortcutHud({ open, onClose }: ShortcutHudProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const groupedShortcuts = useMemo(() => getShortcutsByCategory(), []);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      requestAnimationFrame(() => {
        containerRef.current?.focus();
      });
    } else if (!open && wasOpenRef.current) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target?.isConnected) {
        requestAnimationFrame(() => target.focus());
      }
    }
    wasOpenRef.current = open;
  }, [open]);

  if (!open) return null;

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard Shortcuts"
      data-keyboard-modal="true"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.key === "Process" || e.keyCode === 229) {
          return;
        }
        if (handleDialogTabTrap(e, containerRef.current)) return;
        if (
          e.key === "Escape" ||
          (!e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "f")
        ) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6 backdrop-blur-md outline-none"
    >
      <div
        style={{
          backgroundColor: "var(--dc-panel-bg)",
          color: "var(--dc-panel-ink)",
          borderColor: "var(--dc-panel-border)",
        }}
        className="w-full max-w-4xl overflow-hidden rounded-2xl border shadow-2xl shadow-black/70"
      >
        <div
          style={{ borderColor: "var(--dc-subtle-border)" }}
          className="flex items-center justify-between border-b px-6 py-4"
        >
          <div>
            <h2 className="text-base font-semibold tracking-tight">
              Keyboard Shortcuts
            </h2>
            <p
              style={{ color: "var(--dc-panel-muted)" }}
              className="mt-0.5 text-xs"
            >
              Single-key shortcuts pause automatically while typing in inputs or modals.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              backgroundColor: "var(--dc-subtle-bg)",
              borderColor: "var(--dc-subtle-border)",
              color: "var(--dc-panel-ink)",
            }}
            className="dc-focusable inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium"
          >
            <kbd className="font-mono text-[11px]">F</kbd>
            <span style={{ color: "var(--dc-panel-muted)" }}>/</span>
            <kbd className="font-mono text-[11px]">Esc</kbd>
            <span className="ml-1">Close</span>
          </button>
        </div>

        <div className="grid max-h-[76vh] grid-cols-1 gap-6 overflow-y-auto p-6 md:grid-cols-2">
          {SHORTCUT_CATEGORIES.map((category) => (
            <section
              key={category}
              aria-label={category}
              style={{
                backgroundColor: "var(--dc-subtle-bg)",
                borderColor: "var(--dc-subtle-border)",
              }}
              className="rounded-xl border p-4"
            >
              <h3
                style={{ color: "var(--dc-panel-muted)" }}
                className="mb-3 text-xs font-bold uppercase tracking-wider"
              >
                {category}
              </h3>
              <ul className="space-y-2.5">
                {groupedShortcuts[category].map((item) => (
                  <li
                    key={item.id}
                    className="flex items-start justify-between gap-4 text-xs"
                  >
                    <div className="min-w-0">
                      <div style={{ color: "var(--dc-panel-ink)" }}>
                        {item.description}
                      </div>
                      {item.note && (
                        <div
                          style={{ color: "var(--dc-panel-muted)" }}
                          className="mt-0.5 text-[11px]"
                        >
                          {item.note}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {item.keys.map((keyLabel, idx) => (
                        <kbd
                          key={`${item.id}-${idx}`}
                          style={{
                            backgroundColor: "var(--dc-panel-bg)",
                            borderColor: "var(--dc-subtle-border)",
                            color: "var(--dc-panel-ink)",
                          }}
                          className="rounded border px-1.5 py-0.5 font-mono text-[11px]"
                        >
                          {keyLabel}
                        </kbd>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
