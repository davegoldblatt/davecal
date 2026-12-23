"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  AccountRecord,
  MergedCalendarEvent,
  SubCalendarRecord,
} from "../types/calendar";
import {
  formatDateLabel,
  resolveDisplayTimeZone,
  resolveEventDate,
} from "../client/keyboard/dates";
import { extractMeetingUrl } from "../client/keyboard/events";
import { handleDialogTabTrap } from "../client/keyboard/focusTrap";
import {
  buildEventSearchIndex,
  searchEvents,
  type EventSearchResult,
  type SearchEventHit,
} from "../client/keyboard/search";
import {
  BASELINE_VARIANT,
  buildAccountColorMap,
  resolveAccountIndicatorColors,
  type VariantSpec,
} from "../client/theme/variants";
import { getParticipationKey } from "./EventPopover";

export interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  events: readonly MergedCalendarEvent[];
  accounts?: readonly AccountRecord[];
  subCalendars?: readonly SubCalendarRecord[];
  variantSpec?: VariantSpec;
  timeZone?: string;
  now?: Date;
  onSelectEvent: (
    event: MergedCalendarEvent,
    jumpDate: Date,
    jumpDateKey: string
  ) => void;
  onSearchServer?: (
    query: string,
    signal: AbortSignal
  ) => Promise<MergedCalendarEvent[]>;
}

interface SearchAccountPillDescriptor {
  key: string;
  accountId: string;
  shortLabel: string;
  colorHex: string;
}

const TIME_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const DATE_KEY_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const EMPTY_SEARCH_RESULT: EventSearchResult = {
  hits: [],
  totalMatches: 0,
  elapsedMs: 0,
};

function getTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = TIME_FORMATTER_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
    });
    TIME_FORMATTER_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

function getDateKeyFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = DATE_KEY_FORMATTER_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    DATE_KEY_FORMATTER_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

function formatEventTimeRange(
  event: MergedCalendarEvent,
  timeZone: string
): string {
  const jumpDate = resolveEventDate(event, timeZone);
  const datePart = formatDateLabel(jumpDate, timeZone);
  if (event.isAllDay) {
    return `${datePart} · All day`;
  }

  const startMs = Date.parse(event.startIso);
  const endMs = Date.parse(event.endIso);
  if (!Number.isFinite(startMs)) return datePart;

  const fmt = getTimeFormatter(timeZone);
  const startLabel = fmt.format(new Date(startMs));
  if (!Number.isFinite(endMs)) {
    return `${datePart} · ${startLabel}`;
  }
  const endLabel = fmt.format(new Date(endMs));
  return `${datePart} · ${startLabel} – ${endLabel}`;
}

export function buildSearchAccountPills(
  evt: MergedCalendarEvent,
  accountColorById: ReadonlyMap<string, string>,
  subCalendarSummaryById?: ReadonlyMap<string, string>,
): SearchAccountPillDescriptor[] {
  if (evt.participations.length > 0) {
    const copiesPerAccount = new Map<string, number>();
    for (const p of evt.participations) {
      copiesPerAccount.set(p.accountId, (copiesPerAccount.get(p.accountId) ?? 0) + 1);
    }
    return evt.participations.map((p) => {
      const hasMultipleSameAccount = (copiesPerAccount.get(p.accountId) ?? 0) > 1;
      const subCalSummary = subCalendarSummaryById?.get(p.subCalendarId);
      const disambiguator = hasMultipleSameAccount
        ? subCalSummary || p.subCalendarId
        : null;
      return {
        key: `${evt.mergeKey}:${getParticipationKey(p)}`,
        accountId: p.accountId,
        shortLabel: disambiguator ? `${p.shortLabel} · ${disambiguator}` : p.shortLabel,
        colorHex: accountColorById.get(p.accountId) ?? p.colorHex,
      };
    });
  }
  return [
    {
      key: `${evt.mergeKey}:primary:${evt.primaryAccountId}:${evt.primaryEventId}`,
      accountId: evt.primaryAccountId,
      shortLabel: evt.primaryShortLabel,
      colorHex: accountColorById.get(evt.primaryAccountId) ?? evt.primaryColorHex,
    },
  ];
}

export function SearchModal(props: SearchModalProps) {
  const {
    open,
    onClose,
    events,
    accounts,
    subCalendars,
    variantSpec = BASELINE_VARIANT,
    timeZone,
    now,
    onSelectEvent,
    onSearchServer,
  } = props;

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [serverHits, setServerHits] = useState<MergedCalendarEvent[]>([]);
  const [serverLoading, setServerLoading] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const wasOpenRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  const resolvedTz = resolveDisplayTimeZone(timeZone);
  const accountColorById = useMemo(() => buildAccountColorMap(accounts), [accounts]);
  const subCalendarSummaryById = useMemo(() => {
    const map = new Map<string, string>();
    if (subCalendars) {
      for (const cal of subCalendars) {
        if (cal.summary) {
          map.set(cal.id, cal.summary);
        }
      }
    }
    return map;
  }, [subCalendars]);

  const searchIndex = useMemo(
    () => (open ? buildEventSearchIndex(events) : null),
    [open, events]
  );

  const localResult = useMemo(
    () =>
      open && searchIndex
        ? searchEvents(searchIndex, query, { limit: 50, now })
        : EMPTY_SEARCH_RESULT,
    [open, searchIndex, query, now]
  );

  const combinedHits: SearchEventHit[] = useMemo(() => {
    if (serverHits.length === 0) return localResult.hits;
    const seen = new Set(localResult.hits.map((h) => h.event.mergeKey));
    const merged = [...localResult.hits];
    for (const evt of serverHits) {
      if (!seen.has(evt.mergeKey)) {
        seen.add(evt.mergeKey);
        merged.push({ event: evt, score: 1, matchedFields: ["description"] });
      }
    }
    return merged;
  }, [localResult.hits, serverHits]);

  useEffect(() => {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setActiveIndex(0);
    setServerLoading(false);
    setServerHits([]);
    setServerError(null);
  }, [query]);

  useEffect(() => {
    if (activeIndex >= combinedHits.length && combinedHits.length > 0) {
      setActiveIndex(combinedHits.length - 1);
    }
  }, [activeIndex, combinedHits.length]);

  useEffect(() => {
    if (!open) return;
    const activeHit = combinedHits[activeIndex];
    if (!activeHit || typeof document === "undefined") return;
    const el = document.getElementById(`search-hit-${activeHit.event.mergeKey}`);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeIndex, combinedHits]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      skipFocusRestoreRef.current = false;
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setActiveIndex(0);
      setServerLoading(false);
      setServerHits([]);
      setServerError(null);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    } else if (!open && wasOpenRef.current) {
      requestSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setServerLoading(false);
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (!skipFocusRestoreRef.current && target?.isConnected) {
        requestAnimationFrame(() => target.focus());
      }
    }
    wasOpenRef.current = open;
  }, [open]);

  if (!open) return null;

  const selectHit = (event: MergedCalendarEvent) => {
    const jumpDate = resolveEventDate(event, resolvedTz);
    const jumpDateKey = event.isAllDay
      ? event.startIso.slice(0, 10)
      : getDateKeyFormatter(resolvedTz).format(jumpDate);
    skipFocusRestoreRef.current = true;
    onClose();
    onSelectEvent(event, jumpDate, jumpDateKey);
  };

  const triggerServerSearch = async () => {
    const trimmed = query.trim();
    if (!onSearchServer || trimmed.length === 0) return;

    const reqId = ++requestSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setServerLoading(true);
    setServerError(null);

    try {
      const results = await onSearchServer(trimmed, controller.signal);
      if (reqId === requestSeqRef.current && !controller.signal.aborted) {
        setServerHits(results);
      }
    } catch (err) {
      if (reqId === requestSeqRef.current && !controller.signal.aborted) {
        setServerError(
          err instanceof Error ? err.message : "Server search failed"
        );
      }
    } finally {
      if (reqId === requestSeqRef.current) {
        setServerLoading(false);
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.key === "Process" || e.keyCode === 229) {
      return;
    }

    if (e.key === "ArrowDown" || (e.ctrlKey && e.key.toLowerCase() === "n")) {
      e.preventDefault();
      e.stopPropagation();
      if (combinedHits.length > 0) {
        setActiveIndex((prev) => (prev + 1) % combinedHits.length);
      }
      return;
    }

    if (e.key === "ArrowUp" || (e.ctrlKey && e.key.toLowerCase() === "p")) {
      e.preventDefault();
      e.stopPropagation();
      if (combinedHits.length > 0) {
        setActiveIndex((prev) => (prev - 1 + combinedHits.length) % combinedHits.length);
      }
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if ((e.metaKey || e.ctrlKey) && onSearchServer) {
        void triggerServerSearch();
        return;
      }
      const chosen = combinedHits[activeIndex];
      if (chosen) {
        selectHit(chosen.event);
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const activeHit = combinedHits[activeIndex];

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-4 pt-[12vh] backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Search Events"
      data-keyboard-modal="true"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.key === "Process" || e.keyCode === 229) {
          return;
        }
        handleDialogTabTrap(e, dialogRef.current);
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        style={{
          backgroundColor: "var(--dc-panel-bg)",
          color: "var(--dc-panel-ink)",
          borderColor: "var(--dc-panel-border)",
        }}
        className="w-full max-w-2xl overflow-hidden rounded-2xl border shadow-2xl shadow-black/60"
      >
        <div
          style={{ borderColor: "var(--dc-subtle-border)" }}
          className="flex items-center gap-3 border-b px-4 py-3.5"
        >
          <span
            style={{
              backgroundColor: "var(--dc-subtle-bg)",
              color: "var(--dc-panel-muted)",
              borderColor: "var(--dc-subtle-border)",
            }}
            className="rounded border px-1.5 py-0.5 font-mono text-[11px]"
          >
            /
          </span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Search events by title, attendee, account, location, or notes..."
            aria-label="Search events"
            aria-activedescendant={
              activeHit ? `search-hit-${activeHit.event.mergeKey}` : undefined
            }
            style={{ color: "var(--dc-panel-ink)" }}
            className="dc-themed-input w-full bg-transparent text-sm outline-none select-text"
          />
          <span
            style={{
              backgroundColor: "var(--dc-subtle-bg)",
              color: "var(--dc-panel-muted)",
            }}
            className="shrink-0 rounded-full px-2 py-0.5 font-mono text-[11px]"
          >
            {localResult.elapsedMs.toFixed(1)} ms
          </span>
        </div>

        <div
          role="listbox"
          aria-label="Search results"
          className="max-h-[56vh] overflow-y-auto p-2"
        >
          {combinedHits.length === 0 ? (
            <div
              style={{ color: "var(--dc-panel-muted)" }}
              className="px-4 py-8 text-center text-sm"
            >
              {query.trim().length === 0
                ? "No cached events yet."
                : `No cached events matched "${query}".`}
            </div>
          ) : (
            combinedHits.map((hit, idx) => {
              const evt = hit.event;
              const isActive = idx === activeIndex;
              const hasMeeting = Boolean(extractMeetingUrl(evt));
              const accountPills = buildSearchAccountPills(
                evt,
                accountColorById,
                subCalendarSummaryById,
              );
              const surfaceHex = isActive
                ? variantSpec.canvas.selectedRowBg
                : variantSpec.canvas.panelBg;
              const primaryHex =
                accountColorById.get(evt.primaryAccountId) ?? evt.primaryColorHex;
              const primaryInd = resolveAccountIndicatorColors(
                variantSpec,
                primaryHex,
                surfaceHex
              );

              return (
                <button
                  key={evt.mergeKey}
                  id={`search-hit-${evt.mergeKey}`}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => selectHit(evt)}
                  style={
                    isActive
                      ? {
                          backgroundColor: "var(--dc-selected-row-bg)",
                          color: "var(--dc-selected-row-ink)",
                          boxShadow: "inset 0 0 0 1px var(--dc-selected-row-border)",
                        }
                      : {
                          color: "var(--dc-panel-ink)",
                        }
                  }
                  className="flex w-full items-start justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{
                          backgroundColor: primaryInd.coreBg,
                          boxShadow: `0 0 0 1.5px ${primaryInd.ringColor}`,
                        }}
                      />
                      <span
                        className={`truncate text-sm font-medium ${
                          evt.isDeclinedAll ? "line-through opacity-70" : ""
                        }`}
                      >
                        {evt.title}
                      </span>
                      {hasMeeting && (
                        <span
                          style={{
                            backgroundColor: isActive
                              ? "rgba(255,255,255,0.16)"
                              : "var(--dc-subtle-bg)",
                            color: isActive
                              ? "var(--dc-selected-row-ink)"
                              : "var(--dc-panel-ink)",
                          }}
                          className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold"
                        >
                          Video
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        color: isActive
                          ? "var(--dc-selected-row-ink)"
                          : "var(--dc-panel-muted)",
                        opacity: isActive ? 0.85 : 1,
                      }}
                      className="mt-0.5 truncate pl-4 text-xs"
                    >
                      {formatEventTimeRange(evt, resolvedTz)}
                      {evt.location ? ` · ${evt.location}` : ""}
                    </div>
                    {evt.attendees.length > 0 && (
                      <div
                        style={{
                          color: isActive
                            ? "var(--dc-selected-row-ink)"
                            : "var(--dc-panel-muted)",
                          opacity: isActive ? 0.78 : 0.9,
                        }}
                        className="mt-0.5 truncate pl-4 text-[11px]"
                      >
                        {evt.attendees
                          .slice(0, 3)
                          .map((a) => a.displayName || a.email)
                          .join(", ")}
                        {evt.attendees.length > 3
                          ? ` +${evt.attendees.length - 3}`
                          : ""}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap justify-end gap-1 pt-0.5">
                    {accountPills.map((acct) => {
                      const pillInd = resolveAccountIndicatorColors(
                        variantSpec,
                        acct.colorHex,
                        surfaceHex
                      );
                      return (
                        <span
                          key={acct.key}
                          style={{
                            backgroundColor: isActive
                              ? "rgba(255,255,255,0.14)"
                              : "var(--dc-subtle-bg)",
                            borderColor: isActive
                              ? "rgba(255,255,255,0.25)"
                              : "var(--dc-subtle-border)",
                            color: isActive
                              ? "var(--dc-selected-row-ink)"
                              : "var(--dc-panel-ink)",
                          }}
                          className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium"
                        >
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{
                              backgroundColor: pillInd.coreBg,
                              boxShadow: `0 0 0 1px ${pillInd.ringColor}`,
                            }}
                          />
                          {acct.shortLabel}
                        </span>
                      );
                    })}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div
          style={{
            borderColor: "var(--dc-subtle-border)",
            backgroundColor: "var(--dc-subtle-bg)",
            color: "var(--dc-panel-muted)",
          }}
          className="flex items-center justify-between gap-3 border-t px-4 py-2 text-[11px]"
        >
          <span>
            {localResult.totalMatches} match{localResult.totalMatches === 1 ? "" : "es"} ·
            ↑/↓ select · Enter jump
          </span>
          {onSearchServer && query.trim().length > 0 && (
            <button
              type="button"
              onClick={() => void triggerServerSearch()}
              disabled={serverLoading}
              style={{
                backgroundColor: "var(--dc-panel-bg)",
                borderColor: "var(--dc-subtle-border)",
                color: "var(--dc-panel-ink)",
              }}
              className="dc-focusable rounded-md border px-2 py-1 text-[11px] font-medium disabled:opacity-50"
            >
              {serverLoading
                ? "Searching cloud history..."
                : serverError
                  ? `Retry cloud search (${serverError})`
                  : "Search full cloud history (Cmd+Enter)"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
