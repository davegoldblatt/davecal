import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import * as Haptics from "expo-haptics";
import {
  addMinutesToIso,
  compareDateKeys,
  computeDayScheduleSemantics,
  computeMonthGridLayout,
  type DateHorizonRange,
  gridSlotToIso,
  hexToRgba,
  normalizeHexColor,
} from "@/client/layout";
import type { MergedCalendarEvent, TimeSlotRange } from "@/types/calendar";
import type {
  EventCardTouchResponderProps,
  MonthGridViewportMetrics,
  TouchDragSurface,
  TouchEventDragPreview,
} from "../hooks/useTouchEventDrag";
import {
  type NativeThemeEdition,
  resolveNativeAccountChord,
  resolveNativeTodayHeaderTokens,
} from "../theme/nativeTheme";
import { MobileEventCard } from "./MobileEventCard";
import { MonthDayOverflowSheet } from "./MonthDayOverflowSheet";

const MAX_WEEK_BANNER_TRACKS = 2;
const BANNER_HEIGHT_PT = 21;
const CHIP_PITCH_PT = 20;

export interface MobileMonthGridProps {
  theme: NativeThemeEdition;
  range: DateHorizonRange;
  events: readonly MergedCalendarEvent[];
  rawEventsForSemantics?: readonly MergedCalendarEvent[];
  accountColorById?: ReadonlyMap<string, string>;
  syncedWindowStartMs?: number | null;
  syncedWindowEndMs?: number | null;
  selectedEventKey?: string | null;
  focusedEventKey?: string | null;
  isEventDragging: boolean;
  eventDragPreview: TouchEventDragPreview | null;
  createEventTouchHandlers: (params: {
    surface: TouchDragSurface;
    event: MergedCalendarEvent;
    initialDateKey: string;
    trackIndex?: number;
    onTap?: (event: MergedCalendarEvent) => void;
  }) => EventCardTouchResponderProps;
  onRegisterMonthMetricsAccessor?: (
    getMetrics: () => MonthGridViewportMetrics | null,
  ) => void;
  onStepHorizon: (direction: -1 | 1) => void;
  onSelectEvent: (event: MergedCalendarEvent) => void;
  onOpenQuickCreateDraft: (slotRange: TimeSlotRange, isAllDay: boolean) => void;
  onOverflowOpenChange?: (open: boolean) => void;
  onMonthRowsReady?: (metrics: {
    weekCount: number;
    gridHeight: number;
    rowHeight: number;
  }) => void;
}

export function MobileMonthGrid({
  theme,
  range,
  events,
  rawEventsForSemantics,
  accountColorById,
  syncedWindowStartMs = null,
  syncedWindowEndMs = null,
  selectedEventKey,
  focusedEventKey,
  isEventDragging,
  eventDragPreview,
  createEventTouchHandlers,
  onRegisterMonthMetricsAccessor,
  onStepHorizon,
  onSelectEvent,
  onOpenQuickCreateDraft,
  onOverflowOpenChange,
  onMonthRowsReady,
}: MobileMonthGridProps) {
  const isClassic = theme.renderMode === "classic-translucent";
  const rowsWrapRef = useRef<React.ComponentRef<typeof View> | null>(null);
  const laidOutWeekHeightsRef = useRef<Map<number, number>>(new Map());
  const gridMetricsRef = useRef({
    leftWinX: 0,
    topWinY: 0,
    width: 350,
    height: 500,
  });

  const [measuredGridHeightPt, setMeasuredGridHeightPt] = useState<number | null>(
    null,
  );
  const [overflowDateKey, setOverflowDateKey] = useState<string | null>(null);

  const weekRows = useMemo(
    () => computeMonthGridLayout(events, range.weeks, range.timeZone),
    [events, range.timeZone, range.weeks],
  );
  const measuredRowHeightPt =
    measuredGridHeightPt !== null && weekRows.length > 0
      ? measuredGridHeightPt / weekRows.length
      : null;

  const weeksRef = useRef(range.weeks);
  weeksRef.current = range.weeks;

  useEffect(() => {
    laidOutWeekHeightsRef.current.clear();
  }, [range.anchorDateKey, range.weeks.length]);

  const refreshGridWindowMetrics = useCallback(() => {
    rowsWrapRef.current?.measureInWindow((x, y, w, h) => {
      if (Number.isFinite(x)) gridMetricsRef.current.leftWinX = x;
      if (Number.isFinite(y)) gridMetricsRef.current.topWinY = y;
      if (Number.isFinite(w) && w > 0) gridMetricsRef.current.width = w;
      if (Number.isFinite(h) && h > 0) gridMetricsRef.current.height = h;
    });
  }, []);

  useEffect(() => {
    onRegisterMonthMetricsAccessor?.(() => {
      refreshGridWindowMetrics();
      return {
        gridLeftWinX: gridMetricsRef.current.leftWinX,
        gridTopWinY: gridMetricsRef.current.topWinY,
        gridWidth: gridMetricsRef.current.width,
        gridHeight: gridMetricsRef.current.height,
        weeks: weeksRef.current,
      };
    });
  }, [onRegisterMonthMetricsAccessor, refreshGridWindowMetrics]);

  useEffect(() => {
    onOverflowOpenChange?.(overflowDateKey !== null);
  }, [onOverflowOpenChange, overflowDateKey]);

  const semanticsEvents = rawEventsForSemantics ?? events;
  const summaryMode = theme.availability.monthDaySummary;
  const needsSemantics =
    summaryMode === "riley-proportions" ||
    summaryMode === "turrell-24h-spectrum" ||
    theme.availability.showConflictRail;

  const semanticsByDateKey = useMemo(() => {
    if (!needsSemantics) return null;
    const map = new Map<string, ReturnType<typeof computeDayScheduleSemantics>>();
    for (const day of range.days) {
      map.set(day.dateKey, computeDayScheduleSemantics(semanticsEvents, day, range.timeZone));
    }
    return map;
  }, [needsSemantics, range.days, range.timeZone, semanticsEvents]);

  const overflowEvents = useMemo(() => {
    if (!overflowDateKey) return [];
    for (const row of weekRows) {
      const bucket = row.cellsByDateKey[overflowDateKey];
      if (bucket) return bucket.allEvents;
    }
    return [];
  }, [overflowDateKey, weekRows]);

  const isEventDraggingRef = useRef(isEventDragging);
  isEventDraggingRef.current = isEventDragging;
  const onStepHorizonRef = useRef(onStepHorizon);
  onStepHorizonRef.current = onStepHorizon;

  const swipePanResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, gs) => {
          if (isEventDraggingRef.current) return false;
          const absDx = Math.abs(gs.dx);
          const absDy = Math.abs(gs.dy);
          return absDx > 24 && absDx > absDy * 1.5;
        },
        onPanResponderRelease: (_evt, gs) => {
          if (isEventDraggingRef.current) return;
          if (Math.abs(gs.dx) >= 52 || (Math.abs(gs.vx) >= 0.45 && Math.abs(gs.dx) >= 28)) {
            void Haptics.selectionAsync().catch(() => {});
            onStepHorizonRef.current(gs.dx < 0 ? 1 : -1);
          }
        },
      }),
    [],
  );

  const handleRowsLayout = (ev: LayoutChangeEvent) => {
    const { width, height } = ev.nativeEvent.layout;
    if (width > 0) gridMetricsRef.current.width = width;
    if (height > 0) {
      gridMetricsRef.current.height = height;
      setMeasuredGridHeightPt(height);
    }
    refreshGridWindowMetrics();
  };

  const weekdayHeaders = range.weeks[0]?.map((d) => d.weekdayShort) ?? [];
  const todayHeaderTokens = useMemo(
    () => resolveNativeTodayHeaderTokens(theme),
    [theme],
  );

  const isDayCoveredBySync = (dayStartMs: number, nextDayStartMs: number): boolean => {
    if (syncedWindowStartMs === null || syncedWindowEndMs === null) {
      return true;
    }
    return dayStartMs >= syncedWindowStartMs && nextDayStartMs <= syncedWindowEndMs;
  };

  return (
    <View
      testID="mobile-month-grid"
      style={[styles.root, { backgroundColor: theme.canvas.gridBg }]}
      {...swipePanResponder.panHandlers}
    >
      {/* Weekday Header */}
      <View
        style={[
          styles.weekdayHeaderRow,
          {
            backgroundColor: theme.canvas.stickyDayHeaderBg,
            borderBottomColor: theme.canvas.headerBorder,
          },
        ]}
      >
        {weekdayHeaders.map((label, idx) => (
          <View
            key={label}
            style={[
              styles.weekdayCell,
              {
                borderLeftWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                borderLeftColor: theme.canvas.headerBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.weekdayLabel,
                {
                  color: theme.canvas.stickyDayHeaderMuted,
                  fontFamily: theme.typography.dateHeaderFontFamily,
                },
              ]}
            >
              {label}
            </Text>
          </View>
        ))}
      </View>

      {/* 5–6 Week Rows */}
      <View
        ref={rowsWrapRef}
        onLayout={handleRowsLayout}
        style={styles.weeksContainer}
      >
        {weekRows.map((row) => {
          const hasSummaryBar =
            summaryMode === "riley-proportions" ||
            summaryMode === "turrell-24h-spectrum";
          const headerOffsetPt = hasSummaryBar ? 29 : 23;
          const dynamicBannerCap =
            measuredRowHeightPt !== null && measuredRowHeightPt < 84
              ? 1
              : MAX_WEEK_BANNER_TRACKS;
          const visibleBanners = row.banners.filter(
            (b) => b.trackIndex < dynamicBannerCap,
          );
          const visibleBannerTracks = Math.min(row.bannerTrackCount, dynamicBannerCap);
          const bannerAreaPt = visibleBannerTracks * BANNER_HEIGHT_PT;

          return (
            <View
              key={row.weekIndex}
              testID={`month-week-row-${row.weekIndex}`}
              onLayout={(e) => {
                const { width, height } = e.nativeEvent.layout;
                if (width > 0 && height > 0) {
                  laidOutWeekHeightsRef.current.set(row.weekIndex, height);
                  if (onMonthRowsReady && weekRows.length >= 5) {
                    let totalH = 0;
                    let allReady = true;
                    for (const r of weekRows) {
                      const rowH = laidOutWeekHeightsRef.current.get(r.weekIndex);
                      if (!rowH || rowH <= 0) {
                        allReady = false;
                        break;
                      }
                      totalH += rowH;
                    }
                    if (allReady) {
                      onMonthRowsReady({
                        weekCount: weekRows.length,
                        gridHeight: Math.round(totalH),
                        rowHeight: Math.round(height),
                      });
                    }
                  }
                }
              }}
              style={[
                styles.weekRow,
                {
                  borderBottomWidth:
                    row.weekIndex === weekRows.length - 1
                      ? 0
                      : StyleSheet.hairlineWidth,
                  borderBottomColor: theme.seams.columnBorderColor,
                },
              ]}
            >
              {/* 7 Day Cells */}
              {row.days.map((day, colIdx) => {
                const bucket = row.cellsByDateKey[day.dateKey];
                const daySem = semanticsByDateKey?.get(day.dateKey) ?? null;
                const covered = isDayCoveredBySync(day.dayStartMs, day.nextDayStartMs);
                const visibleBannersInCell = visibleBanners.filter(
                  (b) => colIdx >= b.startCol && colIdx < b.startCol + b.spanCols,
                ).length;
                const hiddenBannersInCell = row.banners.filter(
                  (b) =>
                    b.trackIndex >= dynamicBannerCap &&
                    colIdx >= b.startCol &&
                    colIdx < b.startCol + b.spanCols,
                ).length;

                const timedEvents = bucket?.timedEvents ?? [];
                const usedTopPt = headerOffsetPt + bannerAreaPt + 4;
                const availChipsPt =
                  measuredRowHeightPt !== null
                    ? Math.max(0, measuredRowHeightPt - usedTopPt - 14)
                    : 44;
                const heightChipCap = Math.max(
                  0,
                  Math.floor(availChipsPt / CHIP_PITCH_PT),
                );
                const logicalCap = Math.max(0, 3 - visibleBannersInCell);
                const effectiveSlots = Math.min(logicalCap, heightChipCap);

                const visibleTimed = timedEvents.slice(0, effectiveSlots);
                const hiddenTimedCount = Math.max(
                  0,
                  timedEvents.length - visibleTimed.length,
                );
                const hiddenTotal = hiddenBannersInCell + hiddenTimedCount;

                const isDropTargetDay = Boolean(
                  eventDragPreview?.kind === "day-shift" &&
                    eventDragPreview.surface === "month" &&
                    compareDateKeys(day.dateKey, eventDragPreview.targetStartDateKey) >=
                      0 &&
                    compareDateKeys(
                      day.dateKey,
                      eventDragPreview.targetEndDateKeyExclusive,
                    ) < 0,
                );
                const isDropStartDay =
                  eventDragPreview?.kind === "day-shift" &&
                  eventDragPreview.surface === "month" &&
                  eventDragPreview.targetStartDateKey === day.dateKey;
                const isWeekend = day.dayOfWeek === 0 || day.dayOfWeek === 6;

                const cellBg = isDropTargetDay
                  ? hexToRgba(theme.canvas.focusRing, 0.16)
                  : !day.isCurrentMonth
                    ? theme.canvas.offMonthCellBg
                    : day.isToday
                      ? theme.canvas.todayColumnBg
                      : isWeekend
                        ? theme.canvas.weekendColumnBg
                        : theme.canvas.gridBg;

                return (
                  <Pressable
                    key={day.dateKey}
                    testID={`month-day-cell-${day.dateKey}`}
                    accessibilityRole="button"
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      if ((bucket?.allEvents.length ?? 0) > 0) {
                        setOverflowDateKey(day.dateKey);
                      } else {
                        const startIso = gridSlotToIso(day.dateKey, 9 * 60, range.timeZone);
                        const endIso = addMinutesToIso(startIso, 30);
                        onOpenQuickCreateDraft({ startIso, endIso }, false);
                      }
                    }}
                    style={[
                      styles.dayCell,
                      {
                        borderLeftWidth: colIdx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderLeftColor: theme.seams.columnBorderColor,
                        backgroundColor: cellBg,
                      },
                    ]}
                  >
                    {/* Off-Month Halftone Texture (V8) */}
                    {!day.isCurrentMonth && theme.offMonthHalftone ? (
                      <View pointerEvents="none" style={styles.offMonthDotsRow}>
                        <View style={styles.offMonthDot} />
                        <View style={styles.offMonthDot} />
                        <View style={styles.offMonthDot} />
                      </View>
                    ) : null}

                    {/* Day Header Row: Date Badge + Conflict Indicator */}
                    <Pressable
                      testID={`month-day-number-${day.dateKey}`}
                      accessibilityRole="button"
                      hitSlop={4}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        setOverflowDateKey(day.dateKey);
                      }}
                      style={styles.cellTopRow}
                    >
                      <View
                        style={[
                          styles.dayBadge,
                          day.isToday
                            ? {
                                backgroundColor: theme.canvas.todayBadgeBg,
                                borderRadius:
                                  theme.typography.todayHeaderStyle ===
                                    "stendig-block" ||
                                  theme.typography.todayHeaderStyle === "riso-stamp"
                                    ? 2
                                    : 999,
                                ...(todayHeaderTokens.badgeShadow ?? {}),
                              }
                            : null,
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.dayNumberText,
                            {
                              fontFamily: theme.typography.dateHeaderFontFamily,
                              color: day.isToday
                                ? theme.canvas.todayBadgeInk
                                : day.isCurrentMonth
                                  ? theme.canvas.appInk
                                  : theme.canvas.appMuted,
                            },
                          ]}
                        >
                          {day.dayNumber === 1
                            ? `${day.monthShort} 1`
                            : day.dayNumber}
                        </Text>
                      </View>

                      {daySem?.hasConflict ? (
                        <View
                          testID={`month-conflict-dot-${day.dateKey}`}
                          style={[
                            styles.conflictDot,
                            {
                              backgroundColor:
                                theme.availability.conflictPrimaryColor,
                            },
                          ]}
                        />
                      ) : null}
                    </Pressable>

                    {/* V9 Riley Working-Hour Occupancy Proportion Bar */}
                    {summaryMode === "riley-proportions" && daySem && covered ? (
                      <View
                        style={[
                          styles.summaryBarTrack,
                          { backgroundColor: theme.availability.rileyFreeColor },
                        ]}
                      >
                        <View
                          style={{
                            height: "100%",
                            width: `${Math.round(daySem.workingOccupiedRatio * 100)}%`,
                            backgroundColor: daySem.hasConflict
                              ? theme.availability.conflictPrimaryColor
                              : theme.availability.rileyOccupiedColor,
                          }}
                        />
                      </View>
                    ) : null}

                    {/* V10 & V★ 24-Hour Spectrum Bar */}
                    {summaryMode === "turrell-24h-spectrum" && daySem && covered ? (
                      <View
                        style={[
                          styles.summaryBarTrack,
                          {
                            backgroundColor: theme.isLightCanvas
                              ? "rgba(22, 19, 32, 0.12)"
                              : "rgba(92, 225, 230, 0.24)",
                          },
                        ]}
                      >
                        {daySem.fullDaySegments.map((seg, sIdx) => {
                          if (seg.kind === "free") return null;
                          const segColor =
                            seg.kind === "conflict"
                              ? theme.availability.conflictPrimaryColor
                              : seg.primaryAccountId || seg.primaryColorHex
                                ? resolveNativeAccountChord(theme, {
                                    accountId: seg.primaryAccountId,
                                    fallbackColorHex: seg.primaryColorHex,
                                    accountColorById,
                                  }).edge
                                : theme.availability.rileyOccupiedColor;
                          return (
                            <View
                              key={sIdx}
                              style={{
                                position: "absolute",
                                top: 0,
                                bottom: 0,
                                left: `${seg.startRatio * 100}%`,
                                width: `${Math.max(3, (seg.endRatio - seg.startRatio) * 100)}%`,
                                backgroundColor: segColor,
                              }}
                            />
                          );
                        })}
                      </View>
                    ) : null}

                    {/* Reserve Vertical Space Below Multi-Day Spanning Banners */}
                    {bannerAreaPt > 0 ? <View style={{ height: bannerAreaPt }} /> : null}

                    {/* Timed Month Chips */}
                    <View style={styles.chipsCol}>
                      {visibleTimed.map((ev) => {
                        const isDraggingSource =
                          eventDragPreview?.sourceMergeKey === ev.mergeKey;
                        return (
                          <MobileEventCard
                            key={`${ev.mergeKey}::${ev.primaryEventId}::${day.dateKey}`}
                            event={ev}
                            timeZone={range.timeZone}
                            variant="month-chip"
                            theme={theme}
                            accountColorById={accountColorById}
                            isSelected={
                              selectedEventKey === ev.mergeKey ||
                              focusedEventKey === ev.mergeKey
                            }
                            isDraggingSource={isDraggingSource}
                            touchResponderProps={createEventTouchHandlers({
                              surface: "month",
                              event: ev,
                              initialDateKey: day.dateKey,
                              onTap: onSelectEvent,
                            })}
                          />
                        );
                      })}

                      {hiddenTotal > 0 ? (
                        <Pressable
                          testID={`month-overflow-pill-${day.dateKey}`}
                          accessibilityRole="button"
                          onPress={() => {
                            void Haptics.selectionAsync().catch(() => {});
                            setOverflowDateKey(day.dateKey);
                          }}
                          style={[
                            styles.overflowPill,
                            {
                              backgroundColor: isClassic
                                ? "transparent"
                                : theme.canvas.subtleBg,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.overflowPillText,
                              {
                                color: isClassic ? "#93C5FD" : theme.canvas.appInk,
                                fontFamily: theme.typography.monoFontFamily,
                              },
                            ]}
                          >
                            +{hiddenTotal} more
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>

                    {/* Drop Target Preview Chip */}
                    {isDropStartDay && eventDragPreview?.kind === "day-shift" ? (
                      <View
                        pointerEvents="none"
                        style={[
                          styles.monthDropPreview,
                          {
                            backgroundColor: isClassic
                              ? hexToRgba(
                                  normalizeHexColor(
                                    eventDragPreview.previewEvent.primaryColorHex,
                                  ),
                                  0.45,
                                )
                              : theme.palette.dragPreview.fill,
                            borderColor: theme.palette.dragPreview.border,
                            borderRadius: theme.cuff.borderRadius,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.monthDropPreviewText,
                            { color: theme.palette.dragPreview.ink },
                          ]}
                        >
                          {eventDragPreview.previewEvent.title || "(No title)"}
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}

              {/* Spanning Multi-Day / All-Day Banners Overlaid Across Week Columns */}
              {visibleBannerTracks > 0 ? (
                <View
                  pointerEvents="box-none"
                  style={[styles.weekBannersOverlay, { top: headerOffsetPt }]}
                >
                  {visibleBanners.map((banner) => {
                    const leftPct = (banner.startCol / 7) * 100;
                    const widthPct = (banner.spanCols / 7) * 100;
                    const topPt = banner.trackIndex * BANNER_HEIGHT_PT;
                    const isDraggingSource =
                      eventDragPreview?.sourceMergeKey === banner.event.mergeKey;
                    const initialDateKey =
                      row.days[banner.startCol]?.dateKey ?? range.anchorDateKey;

                    return (
                      <View
                        key={banner.bannerKey}
                        style={{
                          position: "absolute",
                          top: topPt,
                          left: `${leftPct}%`,
                          width: `${widthPct}%`,
                          paddingHorizontal: 1.5,
                        }}
                      >
                        <MobileEventCard
                          event={banner.event}
                          timeZone={range.timeZone}
                          variant="banner"
                          theme={theme}
                          accountColorById={accountColorById}
                          continuesBefore={banner.continuesBefore}
                          continuesAfter={banner.continuesAfter}
                          isSelected={
                            selectedEventKey === banner.event.mergeKey ||
                            focusedEventKey === banner.event.mergeKey
                          }
                          isDraggingSource={isDraggingSource}
                          style={styles.monthBannerHeight}
                          touchResponderProps={createEventTouchHandlers({
                            surface: "month",
                            event: banner.event,
                            initialDateKey,
                            trackIndex: banner.trackIndex,
                            onTap: onSelectEvent,
                          })}
                        />
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>

      {/* Tap-Day Overflow Bottom Sheet */}
      <MonthDayOverflowSheet
        visible={overflowDateKey !== null}
        theme={theme}
        dateKey={overflowDateKey}
        timeZone={range.timeZone}
        events={overflowEvents}
        accountColorById={accountColorById}
        onClose={() => setOverflowDateKey(null)}
        onSelectEvent={onSelectEvent}
        onOpenQuickCreateDraft={onOpenQuickCreateDraft}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  weekdayHeaderRow: {
    flexDirection: "row",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  weekdayCell: {
    flex: 1,
    paddingVertical: 6,
    alignItems: "center",
  },
  weekdayLabel: {
    fontSize: 10,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
  weeksContainer: {
    flex: 1,
  },
  weekRow: {
    flex: 1,
    flexDirection: "row",
    position: "relative",
  },
  dayCell: {
    flex: 1,
    paddingHorizontal: 3,
    paddingVertical: 3,
    overflow: "hidden",
    position: "relative",
  },
  offMonthDotsRow: {
    position: "absolute",
    top: 4,
    right: 4,
    flexDirection: "row",
    gap: 3,
  },
  offMonthDot: {
    width: 2,
    height: 2,
    borderRadius: 1,
    backgroundColor: "rgba(18, 18, 22, 0.18)",
  },
  cellTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 2,
  },
  dayBadge: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  dayNumberText: {
    fontSize: 10.5,
    fontWeight: "700",
  },
  conflictDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  summaryBarTrack: {
    height: 3.5,
    width: "100%",
    borderRadius: 1,
    overflow: "hidden",
    marginBottom: 2,
    position: "relative",
  },
  chipsCol: {
    flex: 1,
    gap: 2,
    overflow: "hidden",
  },
  overflowPill: {
    borderRadius: 3,
    paddingHorizontal: 3,
    paddingVertical: 1,
    alignSelf: "flex-start",
  },
  overflowPillText: {
    fontSize: 8.5,
    fontWeight: "700",
  },
  weekBannersOverlay: {
    position: "absolute",
    left: 0,
    right: 0,
  },
  monthBannerHeight: {
    height: 19,
  },
  monthDropPreview: {
    position: "absolute",
    left: 2,
    right: 2,
    bottom: 2,
    borderWidth: 1.5,
    borderLeftWidth: 3,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  monthDropPreviewText: {
    fontSize: 8.5,
    fontWeight: "700",
  },
});
