import type { AccountRecord, CalendarViewMode } from "../../types/calendar";
import { formatDateLabel, parseNaturalDateJump } from "./dates";

export type CommandCenterGroup = "Date" | "Accounts" | "Views" | "Actions";

export type CommandCenterAction =
  | { type: "jump-date"; date: Date; dateKey: string; label: string }
  | { type: "toggle-account"; accountId: string; accountIndex: number }
  | { type: "solo-account"; accountId: string; accountIndex: number }
  | { type: "show-all-accounts" }
  | { type: "set-view"; viewMode: CalendarViewMode; nDays?: number }
  | { type: "today" }
  | { type: "sync" }
  | { type: "open-quick-create" }
  | { type: "open-search" }
  | { type: "toggle-slots" }
  | { type: "toggle-timezone-gutter" }
  | { type: "toggle-shortcut-hud" }
  | { type: "join-meeting" };

export interface CommandCenterItem {
  id: string;
  group: CommandCenterGroup;
  title: string;
  subtitle?: string;
  shortcut?: string[];
  colorHex?: string;
  badge?: string;
  keywords: string[];
  action: CommandCenterAction;
  score: number;
}

export interface BuildCommandCenterOptions {
  accounts: readonly AccountRecord[];
  viewMode: CalendarViewMode;
  nDays?: number;
  referenceDate?: Date;
  timeZone?: string;
}

const VIEW_N_DAY_OPTIONS = [2, 3, 4, 5, 6, 7] as const;

function scoreTextMatch(
  queryLower: string,
  tokens: string[],
  titleLower: string,
  subtitleLower: string,
  keywords: readonly string[]
): number {
  if (tokens.length === 0) return 10;

  const keywordsJoined = keywords.join(" ").toLowerCase();
  const combined = `${titleLower} ${subtitleLower} ${keywordsJoined}`;
  for (const tok of tokens) {
    if (!combined.includes(tok)) return 0;
  }

  let score = 0;
  if (titleLower === queryLower) score += 1400;
  else if (titleLower.startsWith(queryLower)) score += 850;
  else if (keywords.some((kw) => kw.toLowerCase() === queryLower)) score += 750;
  else if (keywords.some((kw) => kw.toLowerCase().startsWith(queryLower))) score += 300;

  for (const tok of tokens) {
    if (titleLower.includes(tok)) score += 260;
    else if (keywordsJoined.includes(tok)) score += 180;
    else if (subtitleLower.includes(tok)) score += 110;
  }

  return score;
}

/**
 * Build and rank Command Center items across natural-language dates, account toggles/solos,
 * view switches, and workspace actions.
 */
export function buildCommandCenterItems(
  query: string,
  options: BuildCommandCenterOptions
): CommandCenterItem[] {
  const referenceDate = options.referenceDate ?? new Date();
  const trimmed = query.trim();
  const queryLower = trimmed.toLowerCase();
  const tokens = queryLower.length > 0 ? queryLower.split(/\s+/).filter(Boolean) : [];

  const baseItems: Array<Omit<CommandCenterItem, "score">> = [
    {
      id: "action-today",
      group: "Views",
      title: "Go to Today",
      subtitle: formatDateLabel(referenceDate, options.timeZone),
      shortcut: ["t"],
      keywords: ["today", "now", "current", "home"],
      action: { type: "today" },
    },
    {
      id: "action-sync",
      group: "Actions",
      title: "Sync All Accounts",
      subtitle: "Pull incremental Google Calendar deltas",
      shortcut: ["Cmd", "R"],
      keywords: ["sync", "refresh", "reload", "delta", "pull"],
      action: { type: "sync" },
    },
    {
      id: "view-day",
      group: "Views",
      title: "Switch to Day View",
      subtitle: options.viewMode === "day" ? "Active view" : "1-day timeline",
      shortcut: ["d"],
      keywords: ["day", "day view", "1 day", "1-day", "1 day view", "view"],
      action: { type: "set-view", viewMode: "day" },
    },
    {
      id: "view-week",
      group: "Views",
      title: "Switch to Week View",
      subtitle: options.viewMode === "week" ? "Active view" : "7-day week grid",
      shortcut: ["w"],
      keywords: ["week", "week view", "7-day", "view"],
      action: { type: "set-view", viewMode: "week" },
    },
    {
      id: "view-month",
      group: "Views",
      title: "Switch to Month View",
      subtitle: options.viewMode === "month" ? "Active view" : "Full month grid",
      shortcut: ["m"],
      keywords: ["month", "month view", "monthly", "view"],
      action: { type: "set-view", viewMode: "month" },
    },
    ...VIEW_N_DAY_OPTIONS.map((days) => ({
      id: `view-${days}day`,
      group: "Views" as const,
      title: `Switch to ${days}-Day View`,
      subtitle:
        options.viewMode === "nday" && options.nDays === days
          ? "Active view"
          : `${days}-day horizon`,
      shortcut: [String(days)],
      keywords: [
        `${days} day`,
        `${days} days`,
        `${days}-day`,
        `${days} day view`,
        `${days} days view`,
        `${days}-day view`,
        `${days}d`,
        "nday",
        "horizon",
      ],
      action: { type: "set-view" as const, viewMode: "nday" as const, nDays: days },
    })),
    {
      id: "account-show-all",
      group: "Accounts",
      title: "Show All Accounts",
      subtitle: "Enable every connected Google account",
      shortcut: ["Cmd", "0"],
      keywords: ["all", "show", "accounts", "reset", "unsolo"],
      action: { type: "show-all-accounts" },
    },
    ...options.accounts.flatMap((acct, idx) => {
      const slot = idx + 1;
      const hasDigitShortcut = slot <= 9;
      return [
        {
          id: `account-toggle-${acct.id}`,
          group: "Accounts" as const,
          title: `Toggle ${acct.shortLabel}`,
          subtitle: `${acct.enabled ? "Currently visible" : "Currently hidden"} · ${acct.email}`,
          shortcut: hasDigitShortcut ? ["Cmd", String(slot)] : undefined,
          colorHex: acct.colorHex,
          badge: acct.enabled ? "Visible" : "Hidden",
          keywords: ["toggle", "account", "hide", "show", acct.shortLabel, acct.displayName, acct.email],
          action: { type: "toggle-account" as const, accountId: acct.id, accountIndex: slot },
        },
        {
          id: `account-solo-${acct.id}`,
          group: "Accounts" as const,
          title: `Solo ${acct.shortLabel}`,
          subtitle: `Show only ${acct.email}`,
          shortcut: hasDigitShortcut ? ["Opt", String(slot)] : undefined,
          colorHex: acct.colorHex,
          keywords: ["solo", "only", "focus", "account", acct.shortLabel, acct.displayName, acct.email],
          action: { type: "solo-account" as const, accountId: acct.id, accountIndex: slot },
        },
      ];
    }),
    {
      id: "action-search",
      group: "Actions",
      title: "Search Events",
      subtitle: "Instant local search across all accounts",
      shortcut: ["s"],
      keywords: ["search", "find", "events", "filter"],
      action: { type: "open-search" },
    },
    {
      id: "action-create",
      group: "Actions",
      title: "Quick Create Event",
      subtitle: "Open natural-language event composer",
      shortcut: ["c"],
      keywords: ["create", "new", "add", "meeting", "event"],
      action: { type: "open-quick-create" },
    },
    {
      id: "action-join",
      group: "Actions",
      title: "Join Video Meeting",
      subtitle: "Open focused or next active call",
      shortcut: ["v"],
      keywords: ["join", "video", "call", "meet", "zoom", "teams"],
      action: { type: "join-meeting" },
    },
    {
      id: "action-slots",
      group: "Actions",
      title: "Toggle Slots Mode",
      subtitle: "Drag across open blocks to copy availability text",
      shortcut: ["a"],
      keywords: ["slots", "availability", "share", "copy"],
      action: { type: "toggle-slots" },
    },
    {
      id: "action-tz",
      group: "Actions",
      title: "Toggle Timezone Gutter",
      subtitle: "Show or hide secondary timezone rulers",
      shortcut: ["z"],
      keywords: ["timezone", "gutter", "time", "travel"],
      action: { type: "toggle-timezone-gutter" },
    },
    {
      id: "action-hud",
      group: "Actions",
      title: "Show Keyboard Shortcuts",
      subtitle: "Open full-screen shortcut HUD",
      shortcut: ["F"],
      keywords: ["shortcuts", "help", "hud", "keys", "cheatsheet"],
      action: { type: "toggle-shortcut-hud" },
    },
  ];

  const scored: CommandCenterItem[] = [];

  for (const item of baseItems) {
    const score = scoreTextMatch(
      queryLower,
      tokens,
      item.title.toLowerCase(),
      (item.subtitle ?? "").toLowerCase(),
      item.keywords
    );
    if (score > 0) {
      scored.push({ ...item, score });
    }
  }

  if (trimmed.length > 0) {
    const parsedJump = parseNaturalDateJump(trimmed, {
      referenceDate,
      timeZone: options.timeZone,
    });
    if (parsedJump) {
      // Explicit view commands ("3 days", "3 day view", "day view", "today", etc.)
      // should rank #1 while keeping the resolved date jump visible right below.
      const isExplicitViewQuery =
        /^\s*(?:[2-7]\s*-?\s*days?(?:\s+view)?|[2-7]d|(?:day|week|month)(?:\s+view)?|today)\s*$/i.test(
          trimmed
        );
      const topViewScore = scored.reduce(
        (max, item) => (item.group === "Views" ? Math.max(max, item.score) : max),
        0
      );
      const dateScore =
        isExplicitViewQuery || topViewScore >= 1200 ? 420 : 2000;

      scored.push({
        id: `jump-date-${parsedJump.dateKey}`,
        group: "Date",
        title: `Jump to ${parsedJump.formattedLabel}`,
        subtitle: `Go to ${parsedJump.dateKey} (matched "${parsedJump.matchedText}")`,
        shortcut: ["↵"],
        keywords: ["jump", "date", "goto", parsedJump.dateKey, parsedJump.matchedText],
        action: {
          type: "jump-date",
          date: parsedJump.date,
          dateKey: parsedJump.dateKey,
          label: parsedJump.formattedLabel,
        },
        score: dateScore,
      });
    }
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return a.id.localeCompare(b.id);
  });

  return scored;
}
