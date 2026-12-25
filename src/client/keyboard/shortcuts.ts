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

export type ShortcutCategory = "Navigation" | "Accounts" | "Events" | "Scheduling";

export interface ShortcutDefinition {
  id: string;
  category: ShortcutCategory;
  keys: string[];
  description: string;
  note?: string;
}

export const SHORTCUT_CATEGORIES: readonly ShortcutCategory[] = [
  "Navigation",
  "Accounts",
  "Events",
  "Scheduling",
] as const;

/**
 * Single source of truth for Vimcal shortcuts displayed in ShortcutHud and CommandCenter.
 */
export const SHORTCUT_CATALOG: readonly ShortcutDefinition[] = [
  {
    id: "nav-period-prev",
    category: "Navigation",
    keys: ["h", "←"],
    description: "Previous period (day, N-day, week, month)",
  },
  {
    id: "nav-period-next",
    category: "Navigation",
    keys: ["l", "→"],
    description: "Next period (day, N-day, week, month)",
  },
  {
    id: "nav-event-next",
    category: "Navigation",
    keys: ["j", "↓"],
    description: "Focus next visible event",
  },
  {
    id: "nav-event-prev",
    category: "Navigation",
    keys: ["k", "↑"],
    description: "Focus previous visible event",
  },
  {
    id: "nav-today",
    category: "Navigation",
    keys: ["t"],
    description: "Jump to Today",
  },
  {
    id: "nav-theme-gallery",
    category: "Navigation",
    keys: ["Shift+T"],
    description: "Open Theme Gallery (12 chromatic editions)",
  },
  {
    id: "nav-view-day",
    category: "Navigation",
    keys: ["d"],
    description: "Switch to Day view",
  },
  {
    id: "nav-view-week",
    category: "Navigation",
    keys: ["w"],
    description: "Switch to Week view",
  },
  {
    id: "nav-view-month",
    category: "Navigation",
    keys: ["m", "Shift+M"],
    description: "Switch to Month view",
    note: "Shift+M always switches even when an event is open",
  },
  {
    id: "nav-view-nday",
    category: "Navigation",
    keys: ["2", "–", "7"],
    description: "Switch to 2-Day through 7-Day horizon",
  },
  {
    id: "nav-search",
    category: "Navigation",
    keys: ["s", "/"],
    description: "Instant local event search",
  },
  {
    id: "nav-command-center",
    category: "Navigation",
    keys: ["Cmd", "K"],
    description: "Command Center & natural-language date jump",
  },
  {
    id: "acct-toggle",
    category: "Accounts",
    keys: ["Cmd", "1–9"],
    description: "Toggle account visibility on/off",
  },
  {
    id: "acct-solo",
    category: "Accounts",
    keys: ["Opt", "1–9"],
    description: "Solo a single connected account",
  },
  {
    id: "acct-show-all",
    category: "Accounts",
    keys: ["Cmd", "0"],
    description: "Show all connected accounts",
  },
  {
    id: "acct-sync",
    category: "Accounts",
    keys: ["Cmd", "R"],
    description: "Trigger cloud delta sync",
  },
  {
    id: "evt-create",
    category: "Events",
    keys: ["c"],
    description: "Quick-create event",
    note: "Opt+M or Cmd+Shift+M toggles video call inside Quick Create",
  },
  {
    id: "evt-open-edit",
    category: "Events",
    keys: ["Enter", "e"],
    description: "Open or edit focused event",
  },
  {
    id: "evt-join",
    category: "Events",
    keys: ["v"],
    description: "Join focused or active/upcoming video meeting",
  },
  {
    id: "evt-rsvp-yes",
    category: "Events",
    keys: ["y"],
    description: "RSVP Yes (Accept) on selected event",
  },
  {
    id: "evt-rsvp-no",
    category: "Events",
    keys: ["n"],
    description: "RSVP No (Decline) on selected event",
  },
  {
    id: "evt-rsvp-maybe",
    category: "Events",
    keys: ["m"],
    description: "RSVP Maybe (Tentative) on selected event",
  },
  {
    id: "evt-delete",
    category: "Events",
    keys: ["Backspace", "Delete"],
    description: "Delete focused or selected event",
  },
  {
    id: "sched-slots",
    category: "Scheduling",
    keys: ["a"],
    description: "Toggle plain-text Slots availability mode",
  },
  {
    id: "sched-tz",
    category: "Scheduling",
    keys: ["z"],
    description: "Toggle secondary timezone gutter",
  },
  {
    id: "sched-hud",
    category: "Scheduling",
    keys: ["F"],
    description: "Toggle this keyboard shortcut HUD",
  },
  {
    id: "sched-esc",
    category: "Scheduling",
    keys: ["Esc"],
    description: "Close active overlay, exit Slots, or clear selection",
  },
] as const;

/**
 * Group shortcut definitions into the 4 ShortcutHud categories.
 */
export function getShortcutsByCategory(): Record<ShortcutCategory, ShortcutDefinition[]> {
  const grouped: Record<ShortcutCategory, ShortcutDefinition[]> = {
    Navigation: [],
    Accounts: [],
    Events: [],
    Scheduling: [],
  };

  for (const item of SHORTCUT_CATALOG) {
    grouped[item.category].push(item);
  }

  return grouped;
}
