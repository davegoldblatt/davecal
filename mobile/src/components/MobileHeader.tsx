import React, { useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import {
  type DateHorizonRange,
  formatHorizonRangeTitle,
} from "@/client/layout";
import type { CalendarViewMode } from "@/types/calendar";
import {
  CANONICAL_ACCOUNT_COLOR_PALETTE,
  type NativeThemeEdition,
  resolveNativeAccountIndicator,
} from "../theme/nativeTheme";

export interface MobileHeaderProps {
  theme: NativeThemeEdition;
  topInset: number;
  range: DateHorizonRange;
  viewMode: CalendarViewMode;
  nDays: number;
  todayKey: string;
  anchorDateKey: string;
  isSyncing: boolean;
  hasSyncIssue: boolean;
  accountCount: number;
  timezoneGutterOpen: boolean;
  displayTimeZoneCount: number;
  isHorizonOutsideSyncWindow?: boolean;
  slotsActive?: boolean;
  onStepHorizon: (direction: -1 | 1) => void;
  onJumpToToday: () => void;
  onSelectViewMode: (mode: CalendarViewMode, nDays?: number) => void;
  onToggleTimezoneGutter: () => void;
  onOpenTimezonePicker: () => void;
  onSyncNow: () => void;
  onOpenThemePicker: () => void;
  onOpenSettings: () => void;
  onOpenSearch?: () => void;
  onOpenCommandCenter?: () => void;
  onToggleSlotsMode?: () => void;
}

const NDAY_OPTIONS = [2, 3, 4, 5, 6, 7] as const;

export function MobileHeader({
  theme,
  topInset,
  range,
  viewMode,
  nDays,
  todayKey,
  anchorDateKey,
  isSyncing,
  hasSyncIssue,
  accountCount,
  timezoneGutterOpen,
  displayTimeZoneCount,
  isHorizonOutsideSyncWindow = false,
  slotsActive = false,
  onStepHorizon,
  onJumpToToday,
  onSelectViewMode,
  onToggleTimezoneGutter,
  onOpenTimezonePicker,
  onSyncNow,
  onOpenThemePicker,
  onOpenSettings,
  onOpenSearch,
  onOpenCommandCenter,
  onToggleSlotsMode,
}: MobileHeaderProps) {
  const [nDayDrawerOpen, setNDayDrawerOpen] = useState(false);

  const title = formatHorizonRangeTitle(range);
  const isTodayVisible = range.days.some((d) => d.isToday);
  const isAtExactToday = anchorDateKey === todayKey && isTodayVisible;
  const themeSwatch = resolveNativeAccountIndicator(
    theme,
    CANONICAL_ACCOUNT_COLOR_PALETTE[0],
    theme.canvas.headerBg,
  );

  const selectView = (mode: CalendarViewMode, nextNDays?: number) => {
    void Haptics.selectionAsync().catch(() => {});
    onSelectViewMode(mode, nextNDays);
    if (mode !== "nday" || nextNDays === 3) {
      setNDayDrawerOpen(false);
    }
  };

  return (
    <View
      testID="davecal-ios-shell-ready"
      accessibilityLabel="davecal-ios-shell-ready"
      style={[
        styles.root,
        {
          paddingTop: Math.max(topInset, 10) + 6,
          backgroundColor: theme.topSafeAreaBg,
          borderBottomColor: theme.canvas.headerBorder,
        },
      ]}
    >
      {/* Row 1: Date Range Title + Step Chevrons + Today + Sync + Theme + Settings */}
      <View style={styles.topRow}>
        <View style={styles.titleCluster}>
          <Pressable
            testID="header-step-prev-btn"
            accessibilityRole="button"
            accessibilityLabel="Previous period"
            hitSlop={6}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onStepHorizon(-1);
            }}
            style={[
              styles.iconPill,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text style={[styles.chevronText, { color: theme.canvas.headerInk }]}>‹</Text>
          </Pressable>

          <Text
            testID="header-date-range-title"
            numberOfLines={1}
            style={[
              styles.dateTitle,
              {
                color: theme.canvas.headerInk,
                fontFamily: theme.typography.dateHeaderFontFamily,
              },
            ]}
          >
            {title}
          </Text>

          <Pressable
            testID="header-step-next-btn"
            accessibilityRole="button"
            accessibilityLabel="Next period"
            hitSlop={6}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onStepHorizon(1);
            }}
            style={[
              styles.iconPill,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text style={[styles.chevronText, { color: theme.canvas.headerInk }]}>›</Text>
          </Pressable>
        </View>

        <View style={styles.actionsCluster}>
          {onOpenSearch ? (
            <Pressable
              testID="header-open-search-btn"
              accessibilityRole="button"
              accessibilityLabel="Search events"
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                onOpenSearch();
              }}
              style={[
                styles.controlPill,
                {
                  backgroundColor: theme.canvas.headerControlBg,
                  borderColor: theme.canvas.headerControlBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.controlPillText,
                  {
                    color: theme.canvas.headerInk,
                    fontFamily: theme.typography.monoFontFamily,
                  },
                ]}
              >
                /
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="header-today-btn"
            accessibilityRole="button"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onJumpToToday();
            }}
            style={[
              styles.controlPill,
              {
                backgroundColor: isAtExactToday
                  ? theme.canvas.headerControlBg
                  : theme.canvas.ctaBg,
                borderColor: isAtExactToday
                  ? theme.canvas.headerControlBorder
                  : theme.canvas.ctaBg,
              },
            ]}
          >
            <Text
              style={[
                styles.controlPillText,
                {
                  color: isAtExactToday ? theme.canvas.headerInk : theme.canvas.ctaInk,
                  fontFamily: theme.typography.bodyFontFamily,
                },
              ]}
            >
              Today
            </Text>
          </Pressable>

          <Pressable
            testID="header-sync-now-btn"
            accessibilityRole="button"
            accessibilityLabel={isSyncing ? "Syncing calendars" : "Sync calendars"}
            disabled={isSyncing}
            onPress={onSyncNow}
            style={[
              styles.controlPill,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            {isSyncing ? (
              <ActivityIndicator size="small" color={theme.canvas.headerInk} />
            ) : (
              <View
                style={[
                  styles.syncDot,
                  {
                    backgroundColor: hasSyncIssue ? "#FB7185" : "#34D399",
                  },
                ]}
              />
            )}
            <Text
              style={[
                styles.controlPillText,
                {
                  color: theme.canvas.headerInk,
                  fontFamily: theme.typography.bodyFontFamily,
                },
              ]}
            >
              {isSyncing ? "Sync" : "Sync"}
            </Text>
          </Pressable>

          <Pressable
            testID="open-theme-picker-btn"
            accessibilityRole="button"
            accessibilityLabel={`Theme ${theme.code} ${theme.name}`}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onOpenThemePicker();
            }}
            style={[
              styles.controlPill,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <View
              style={[
                styles.swatchDot,
                {
                  backgroundColor: themeSwatch.coreBg,
                  borderColor: themeSwatch.ringColor,
                },
              ]}
            />
            <Text
              style={[
                styles.controlPillText,
                {
                  color: theme.canvas.headerInk,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              {theme.code}
            </Text>
          </Pressable>

          <Pressable
            testID="open-settings-btn"
            accessibilityRole="button"
            accessibilityLabel={`Connection settings (${accountCount} accounts)`}
            onPress={onOpenSettings}
            style={[
              styles.controlPill,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.controlPillText,
                {
                  color: theme.canvas.headerInk,
                  fontFamily: theme.typography.bodyFontFamily,
                },
              ]}
            >
              ⚙
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Row 2: View Switcher (Day, 3-Day, 2-7 N-Day, Week, Month) + Secondary TZ Gutter Toggle */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.switcherRow}
      >
        {(
          [
            { key: "day", label: "Day", active: viewMode === "day", onPress: () => selectView("day") },
            {
              key: "3day",
              label: "3-Day",
              active: viewMode === "nday" && nDays === 3 && !nDayDrawerOpen,
              onPress: () => selectView("nday", 3),
            },
            {
              key: "nday",
              label:
                viewMode === "nday" && nDays !== 3
                  ? `${nDays}-Day ▾`
                  : "2–7 Day ▾",
              active: (viewMode === "nday" && nDays !== 3) || nDayDrawerOpen,
              onPress: () => {
                void Haptics.selectionAsync().catch(() => {});
                if (viewMode !== "nday") {
                  onSelectViewMode("nday", nDays);
                  setNDayDrawerOpen(true);
                } else {
                  setNDayDrawerOpen((prev) => !prev);
                }
              },
            },
            { key: "week", label: "Week", active: viewMode === "week", onPress: () => selectView("week") },
            { key: "month", label: "Month", active: viewMode === "month", onPress: () => selectView("month") },
          ] as const
        ).map((tab) => (
          <Pressable
            key={tab.key}
            testID={`view-mode-btn-${tab.key}`}
            accessibilityRole="button"
            accessibilityState={{ selected: tab.active }}
            onPress={tab.onPress}
            style={[
              styles.viewTabPill,
              {
                backgroundColor: tab.active
                  ? theme.canvas.activeTabBg
                  : theme.canvas.headerControlBg,
                borderColor: tab.active
                  ? theme.canvas.focusRing
                  : theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.viewTabText,
                {
                  color: tab.active ? theme.canvas.activeTabInk : theme.canvas.headerInk,
                  fontFamily: theme.typography.bodyFontFamily,
                },
              ]}
            >
              {tab.label}
            </Text>
          </Pressable>
        ))}

        {viewMode !== "month" ? (
          <Pressable
            testID="toggle-tz-gutter-btn"
            accessibilityRole="button"
            accessibilityState={{ selected: timezoneGutterOpen }}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onToggleTimezoneGutter();
            }}
            onLongPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
              onOpenTimezonePicker();
            }}
            style={[
              styles.viewTabPill,
              {
                backgroundColor: timezoneGutterOpen
                  ? theme.palette.slot.fill
                  : theme.canvas.headerControlBg,
                borderColor: timezoneGutterOpen
                  ? theme.palette.slot.border
                  : theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.viewTabText,
                {
                  color: timezoneGutterOpen
                    ? theme.palette.slot.ink
                    : theme.canvas.headerMuted,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              {timezoneGutterOpen ? `${displayTimeZoneCount} TZ` : "+ TZ"}
            </Text>
          </Pressable>
        ) : null}

        {onToggleSlotsMode ? (
          <Pressable
            testID="header-toggle-slots-btn"
            accessibilityRole="button"
            accessibilityState={{ selected: slotsActive }}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onToggleSlotsMode();
            }}
            style={[
              styles.viewTabPill,
              {
                backgroundColor: slotsActive
                  ? theme.palette.slot.fill
                  : theme.canvas.headerControlBg,
                borderColor: slotsActive
                  ? theme.palette.slot.border
                  : theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.viewTabText,
                {
                  color: slotsActive
                    ? theme.palette.slot.ink
                    : theme.canvas.headerInk,
                  fontFamily: theme.typography.bodyFontFamily,
                },
              ]}
            >
              {slotsActive ? "Slots ✓" : "Slots"}
            </Text>
          </Pressable>
        ) : null}

        {onOpenCommandCenter ? (
          <Pressable
            testID="header-open-command-center-btn"
            accessibilityRole="button"
            accessibilityLabel="Open Command Center"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onOpenCommandCenter();
            }}
            style={[
              styles.viewTabPill,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.viewTabText,
                {
                  color: theme.canvas.headerInk,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              ⌘K
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>

      {/* Inline 2–7 N-Day Stepper Strip */}
      {nDayDrawerOpen ? (
        <View style={styles.nDayPickerRow}>
          <Text
            style={[
              styles.nDayLabel,
              {
                color: theme.canvas.headerMuted,
                fontFamily: theme.typography.monoFontFamily,
              },
            ]}
          >
            COLUMNS:
          </Text>
          {NDAY_OPTIONS.map((count) => {
            const selected = viewMode === "nday" && nDays === count;
            return (
              <Pressable
                key={count}
                testID={`nday-option-${count}`}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  onSelectViewMode("nday", count);
                  setNDayDrawerOpen(false);
                }}
                style={[
                  styles.nDayOptionPill,
                  {
                    backgroundColor: selected
                      ? theme.canvas.activeTabBg
                      : theme.canvas.headerControlBg,
                    borderColor: selected
                      ? theme.canvas.focusRing
                      : theme.canvas.headerControlBorder,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.viewTabText,
                    {
                      color: selected
                        ? theme.canvas.activeTabInk
                        : theme.canvas.headerInk,
                      fontFamily: theme.typography.monoFontFamily,
                    },
                  ]}
                >
                  {count}D
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Standalone Rolling Sync Window Coverage Notice (-90d .. +400d) */}
      {isHorizonOutsideSyncWindow ? (
        <View
          testID="outside-sync-window-banner"
          style={[
            styles.syncWindowNotice,
            {
              backgroundColor: theme.canvas.subtleBg,
              borderColor: theme.canvas.subtleBorder,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              styles.syncWindowNoticeText,
              {
                color: theme.canvas.headerMuted,
                fontFamily: theme.typography.bodyFontFamily,
              },
            ]}
          >
            Outside local synced range (−90d to +400d) — availability indicators hidden
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    paddingHorizontal: 12,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 7,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  titleCluster: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  dateTitle: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "700",
  },
  iconPill: {
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  chevronText: {
    fontSize: 16,
    fontWeight: "700",
    lineHeight: 18,
  },
  actionsCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  controlPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    minHeight: 28,
  },
  controlPillText: {
    fontSize: 11,
    fontWeight: "700",
  },
  syncDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  swatchDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  switcherRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  viewTabPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  viewTabText: {
    fontSize: 11,
    fontWeight: "700",
  },
  nDayPickerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingTop: 2,
  },
  nDayLabel: {
    fontSize: 9,
    fontWeight: "700",
    letterSpacing: 0.6,
  },
  nDayOptionPill: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: 1,
  },
  syncWindowNotice: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  syncWindowNoticeText: {
    fontSize: 10,
    fontWeight: "600",
  },
});
