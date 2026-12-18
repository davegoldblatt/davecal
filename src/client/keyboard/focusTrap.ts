import type { KeyboardEvent as ReactKeyboardEvent } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isElementFocusable(el: HTMLElement): boolean {
  if (el.hasAttribute("disabled")) return false;
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (el.tabIndex < 0) return false;
  return true;
}

/**
 * Keep Tab / Shift+Tab focus cycling inside an open modal dialog container.
 */
export function handleDialogTabTrap(
  event: Pick<ReactKeyboardEvent, "key" | "shiftKey" | "preventDefault" | "stopPropagation">,
  container: HTMLElement | null
): boolean {
  if (event.key !== "Tab" || !container) return false;

  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
  ).filter(isElementFocusable);

  if (candidates.length === 0) {
    event.preventDefault();
    event.stopPropagation();
    container.focus();
    return true;
  }

  const first = candidates[0];
  const last = candidates[candidates.length - 1];
  const active =
    typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;

  if (event.shiftKey) {
    if (!active || active === first || active === container || !container.contains(active)) {
      event.preventDefault();
      event.stopPropagation();
      last.focus();
      return true;
    }
    return false;
  }

  if (!active || active === last || !container.contains(active)) {
    event.preventDefault();
    event.stopPropagation();
    first.focus();
    return true;
  }

  return false;
}
