import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import { extractConferenceUrl } from "@/client/agenda/meetingAgenda";
import { formatDateLabel, resolveEventDate } from "@/client/keyboard/dates";
import { getParticipationKey } from "@/client/workspace/participations";
import type {
  AccountRecord,
  CalendarEventRecord,
  MergedCalendarEvent,
  SubCalendarRecord,
} from "@/types/calendar";
import {
  buildEventSearchIndex,
  buildMobileSearchCorpus,
  searchEvents,
} from "../state/searchHelpers";
import {
  type NativeThemeEdition,
  resolveNativeAccountIndicator,
} from "../theme/nativeTheme";

export interface SearchSheetProps {
  open: boolean;
  theme: NativeThemeEdition;
  topInset: number;
  bottomInset: number;
  nowMs: number;
  timeZone: string;
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  events: readonly CalendarEventRecord[];
  visibleMergedEvents: readonly MergedCalendarEvent[];
  accountColorById: ReadonlyMap<string, string>;
  stepSignal?: { seq: number; direction: -1 | 1 };
  onClose: () => void;
  onSelectHit: (event: MergedCalendarEvent, query: string) => void;
}

const TIME_FMT_CACHE = new Map<string, Intl.DateTimeFormat>();

function getClockFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = TIME_FMT_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
    });
    TIME_FMT_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

function formatSearchHitTimeRange(
  event: MergedCalendarEvent,
  timeZone: string,
): string {
  const jumpDate = resolveEventDate(event, timeZone);
  const datePart = formatDateLabel(jumpDate, timeZone);
  if (event.isAllDay) {
    return `${datePart} · All day`;
  }
  const startMs = Date.parse(event.startIso);
  const endMs = Date.parse(event.endIso);
  if (!Number.isFinite(startMs)) return datePart;
  const fmt = getClockFormatter(timeZone);
  const startLabel = fmt.format(new Date(startMs));
  if (!Number.isFinite(endMs)) {
    return `${datePart} · ${startLabel}`;
  }
  return `${datePart} · ${startLabel} – ${fmt.format(new Date(endMs))}`;
}

export function SearchSheet({
  open,
  theme,
  topInset,
  bottomInset,
  nowMs,
  timeZone,
  accounts,
  calendars,
  events,
  visibleMergedEvents,
  accountColorById,
  stepSignal,
  onClose,
  onSelectHit,
}: SearchSheetProps) {
  const [query, setQuery] = useState("");
  const [includeHidden, setIncludeHidden] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const rowLayoutsRef = useRef<Map<number, { y: number; height: number }>>(
    new Map(),
  );
  const scrollOffsetYRef = useRef(0);
  const scrollViewportHeightRef = useRef(0);
  const prevOpenRef = useRef(false);
  const lastStepSeqRef = useRef(0);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open && !wasOpen) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const corpus = useMemo(
    () =>
      open
        ? buildMobileSearchCorpus({
            accounts,
            calendars,
            events,
            visibleMergedEvents,
            includeHidden,
          })
        : { events: [], hiddenMergeKeys: new Set<string>() },
    [accounts, calendars, events, includeHidden, open, visibleMergedEvents],
  );

  const searchIndex = useMemo(
    () => (open ? buildEventSearchIndex(corpus.events) : null),
    [corpus.events, open],
  );

  const result = useMemo(
    () =>
      open && searchIndex
        ? searchEvents(searchIndex, query, {
            limit: 50,
            now: new Date(nowMs),
          })
        : { hits: [], totalMatches: 0, elapsedMs: 0 },
    [nowMs, open, query, searchIndex],
  );

  useEffect(() => {
    rowLayoutsRef.current.clear();
    setActiveIndex(0);
  }, [query, includeHidden]);

  useEffect(() => {
    if (activeIndex >= result.hits.length && result.hits.length > 0) {
      setActiveIndex(result.hits.length - 1);
    }
  }, [activeIndex, result.hits.length]);

  useEffect(() => {
    if (!open || !stepSignal || stepSignal.seq === lastStepSeqRef.current) {
      return;
    }
    lastStepSeqRef.current = stepSignal.seq;
    if (result.hits.length === 0) return;
    setActiveIndex((prev) => {
      const next = (prev + stepSignal.direction + result.hits.length) % result.hits.length;
      const layout = rowLayoutsRef.current.get(next);
      const vh = scrollViewportHeightRef.current;
      if (layout && vh > 0) {
        const curY = scrollOffsetYRef.current;
        if (layout.y < curY) {
          scrollRef.current?.scrollTo({ y: Math.max(0, layout.y - 8), animated: true });
        } else if (layout.y + layout.height > curY + vh) {
          scrollRef.current?.scrollTo({
            y: Math.max(0, layout.y + layout.height - vh + 12),
            animated: true,
          });
        }
      }
      return next;
    });
  }, [open, result.hits.length, stepSignal]);

  const calSummaryById = useMemo(() => {
    const map = new Map<string, string>();
    for (const cal of calendars) {
      if (cal.summary) {
        map.set(cal.id, cal.summary);
      }
    }
    return map;
  }, [calendars]);

  if (!open) {
    return null;
  }

  const handleCommitHit = (evt: MergedCalendarEvent) => {
    void Haptics.selectionAsync().catch(() => {});
    const submittedQuery = query;
    onClose();
    onSelectHit(evt, submittedQuery);
  };

  return (
    <View
      testID="mobile-search-sheet"
      style={[
        styles.overlayRoot,
        {
          paddingTop: Math.max(topInset, 12) + 6,
          backgroundColor: theme.canvas.appBg,
        },
      ]}
    >
      {/* Top Search Input & Hidden Toggle Header */}
      <View
        style={[
          styles.header,
          {
            backgroundColor: theme.canvas.headerBg,
            borderBottomColor: theme.canvas.headerBorder,
          },
        ]}
      >
        <View style={styles.inputRow}>
          <View
            style={[
              styles.slashBadge,
              {
                backgroundColor: theme.canvas.subtleBg,
                borderColor: theme.canvas.subtleBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.slashText,
                {
                  color: theme.canvas.headerMuted,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              /
            </Text>
          </View>

          <TextInput
            ref={inputRef}
            testID="mobile-search-input"
            value={query}
            onChangeText={setQuery}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="go"
            onSubmitEditing={() => {
              const target = result.hits[activeIndex]?.event;
              if (target) {
                handleCommitHit(target);
              }
            }}
            placeholder="Search title, guest, account, room, notes..."
            placeholderTextColor={theme.canvas.inputPlaceholder}
            style={[
              styles.searchInput,
              {
                color: theme.canvas.headerInk,
                fontFamily: theme.typography.bodyFontFamily,
              },
            ]}
          />

          {query.length > 0 ? (
            <Pressable
              testID="mobile-search-clear-btn"
              accessibilityRole="button"
              hitSlop={6}
              onPress={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              style={[
                styles.smallChip,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text style={[styles.smallChipText, { color: theme.canvas.headerMuted }]}>
                Clear
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="mobile-search-close-btn"
            accessibilityRole="button"
            onPress={onClose}
            style={[
              styles.doneBtn,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text style={[styles.doneBtnText, { color: theme.canvas.headerInk }]}>
              Close
            </Text>
          </Pressable>
        </View>

        <View style={styles.metaRow}>
          <Pressable
            testID="mobile-search-toggle-hidden-btn"
            accessibilityRole="button"
            accessibilityState={{ selected: includeHidden }}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setIncludeHidden((prev) => !prev);
            }}
            style={[
              styles.hiddenTogglePill,
              {
                backgroundColor: includeHidden
                  ? theme.canvas.activeTabBg
                  : theme.canvas.headerControlBg,
                borderColor: includeHidden
                  ? theme.canvas.focusRing
                  : theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.hiddenToggleText,
                {
                  color: includeHidden
                    ? theme.canvas.activeTabInk
                    : theme.canvas.headerMuted,
                },
              ]}
            >
              {includeHidden ? "✓ Hidden accounts included" : "Include hidden accounts"}
            </Text>
          </Pressable>

          <Text
            style={[
              styles.elapsedText,
              {
                color: theme.canvas.headerMuted,
                fontFamily: theme.typography.monoFontFamily,
              },
            ]}
          >
            {result.totalMatches} {result.totalMatches === 1 ? "match" : "matches"} ·{" "}
            {result.elapsedMs.toFixed(1)}ms
          </Text>
        </View>
      </View>

      {/* Ranked Hits */}
      <ScrollView
        ref={scrollRef}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={16}
        onLayout={(ev) => {
          scrollViewportHeightRef.current = ev.nativeEvent.layout.height;
        }}
        onScroll={(ev) => {
          scrollOffsetYRef.current = ev.nativeEvent.contentOffset.y;
        }}
        contentContainerStyle={[
          styles.resultsList,
          { paddingBottom: Math.max(bottomInset, 16) + 20 },
        ]}
      >
        {result.hits.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text style={[styles.emptyText, { color: theme.canvas.panelMuted }]}>
              {query.trim().length === 0
                ? "No cached events in active view."
                : `No events matched "${query}".`}
            </Text>
            {!includeHidden && accounts.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setIncludeHidden(true)}
                style={[
                  styles.revealHintBtn,
                  {
                    backgroundColor: theme.canvas.panelBg,
                    borderColor: theme.canvas.panelBorder,
                  },
                ]}
              >
                <Text style={[styles.revealHintText, { color: theme.canvas.ctaBg }]}>
                  Search hidden accounts & calendars too
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          result.hits.map((hit, idx) => {
            const evt = hit.event;
            const isActive = idx === activeIndex;
            const isHiddenHit = corpus.hiddenMergeKeys.has(evt.mergeKey);
            const hasVideo = Boolean(extractConferenceUrl(evt));
            const rowBg = isActive
              ? theme.canvas.selectedRowBg
              : theme.canvas.panelBg;
            const rowInk = isActive
              ? theme.canvas.selectedRowInk
              : theme.canvas.panelInk;
            const rowMuted = isActive
              ? theme.canvas.selectedRowInk
              : theme.canvas.panelMuted;
            const primaryHex =
              accountColorById.get(evt.primaryAccountId) ?? evt.primaryColorHex;
            const primaryInd = resolveNativeAccountIndicator(
              theme,
              primaryHex,
              rowBg,
            );

            return (
              <Pressable
                key={evt.mergeKey}
                testID={`search-hit-${evt.mergeKey}`}
                accessibilityRole="button"
                accessibilityState={{ selected: isActive }}
                onLayout={(ev) => {
                  rowLayoutsRef.current.set(idx, {
                    y: ev.nativeEvent.layout.y,
                    height: ev.nativeEvent.layout.height,
                  });
                }}
                onPress={() => handleCommitHit(evt)}
                style={[
                  styles.hitCard,
                  {
                    backgroundColor: rowBg,
                    borderColor: isActive
                      ? theme.canvas.selectedRowBorder
                      : theme.canvas.panelBorder,
                  },
                ]}
              >
                <View style={styles.hitTopRow}>
                  <View style={styles.hitTitleWrap}>
                    <View
                      style={[
                        styles.accountDot,
                        {
                          backgroundColor: primaryInd.coreBg,
                          borderColor: primaryInd.ringColor,
                        },
                      ]}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.hitTitle,
                        {
                          color: rowInk,
                          textDecorationLine: evt.isDeclinedAll
                            ? "line-through"
                            : "none",
                        },
                      ]}
                    >
                      {evt.title || "(No title)"}
                    </Text>
                  </View>

                  <View style={styles.badgesCluster}>
                    {isHiddenHit ? (
                      <View
                        testID={`search-hit-hidden-badge-${evt.mergeKey}`}
                        style={[
                          styles.tagPill,
                          {
                            backgroundColor: theme.canvas.ctaBg,
                            borderColor: theme.canvas.ctaBg,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.tagPillText,
                            { color: theme.canvas.ctaInk },
                          ]}
                        >
                          Hidden · Reveal
                        </Text>
                      </View>
                    ) : null}
                    {hasVideo ? (
                      <View
                        style={[
                          styles.tagPill,
                          {
                            backgroundColor: theme.canvas.subtleBg,
                            borderColor: theme.canvas.subtleBorder,
                          },
                        ]}
                      >
                        <Text style={[styles.tagPillText, { color: rowInk }]}>
                          Video
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </View>

                <Text
                  numberOfLines={1}
                  style={[
                    styles.hitMeta,
                    {
                      color: rowMuted,
                      fontFamily: theme.typography.monoFontFamily,
                    },
                  ]}
                >
                  {formatSearchHitTimeRange(evt, timeZone)}
                  {evt.location ? ` · ${evt.location}` : ""}
                </Text>

                {evt.attendees.length > 0 ? (
                  <Text numberOfLines={1} style={[styles.hitGuests, { color: rowMuted }]}>
                    {evt.attendees
                      .slice(0, 3)
                      .map((a) => a.displayName || a.email)
                      .join(", ")}
                    {evt.attendees.length > 3
                      ? ` +${evt.attendees.length - 3}`
                      : ""}
                  </Text>
                ) : null}

                <View style={styles.accountPillsRow}>
                  {evt.participations.map((p) => {
                    const pKey = getParticipationKey(p);
                    const pHex = accountColorById.get(p.accountId) ?? p.colorHex;
                    const pInd = resolveNativeAccountIndicator(theme, pHex, rowBg);
                    const calTitle = calSummaryById.get(p.subCalendarId);
                    return (
                      <View
                        key={pKey}
                        style={[
                          styles.acctChip,
                          {
                            backgroundColor: theme.canvas.subtleBg,
                            borderColor: theme.canvas.subtleBorder,
                          },
                        ]}
                      >
                        <View
                          style={[
                            styles.acctChipDot,
                            {
                              backgroundColor: pInd.coreBg,
                              borderColor: pInd.ringColor,
                            },
                          ]}
                        />
                        <Text
                          numberOfLines={1}
                          style={[styles.acctChipText, { color: rowInk }]}
                        >
                          {p.shortLabel}
                          {calTitle && calTitle !== p.shortLabel
                            ? ` · ${calTitle}`
                            : ""}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </Pressable>
            );
          })
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    ...StyleSheet.absoluteFill,
    zIndex: 60,
  },
  header: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  slashBadge: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  slashText: {
    fontSize: 12,
    fontWeight: "700",
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 6,
  },
  smallChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  smallChipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  doneBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  doneBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  hiddenTogglePill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  hiddenToggleText: {
    fontSize: 11,
    fontWeight: "700",
  },
  elapsedText: {
    fontSize: 10.5,
    fontWeight: "600",
  },
  resultsList: {
    padding: 12,
    gap: 8,
  },
  emptyBox: {
    paddingVertical: 32,
    alignItems: "center",
    gap: 12,
  },
  emptyText: {
    fontSize: 13,
    textAlign: "center",
  },
  revealHintBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
  },
  revealHintText: {
    fontSize: 12,
    fontWeight: "700",
  },
  hitCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 11,
    gap: 5,
  },
  hitTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  hitTitleWrap: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    minWidth: 0,
  },
  accountDot: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
    borderWidth: 1.5,
  },
  hitTitle: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: "700",
  },
  badgesCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  tagPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: 1,
  },
  tagPillText: {
    fontSize: 9.5,
    fontWeight: "800",
  },
  hitMeta: {
    fontSize: 11,
    paddingLeft: 16,
  },
  hitGuests: {
    fontSize: 11,
    paddingLeft: 16,
  },
  accountPillsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
    paddingLeft: 16,
    paddingTop: 2,
  },
  acctChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2.5,
    borderRadius: 999,
    borderWidth: 1,
    maxWidth: 180,
  },
  acctChipDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    borderWidth: 1,
  },
  acctChipText: {
    fontSize: 10,
    fontWeight: "600",
  },
});