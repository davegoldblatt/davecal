import React, { useMemo, useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import { DEFAULT_HOUR_HEIGHT_PX } from "@/client/layout";
import {
  COMMON_TIMEZONES,
  computeWorkingHourOverlap,
  formatDateKeyLabel,
  getTimezoneAbbreviation,
  isValidIanaTimeZone,
  MAX_DISPLAY_TIMEZONES,
  type WorkingHourOverlapResult,
  type WorkingHoursConfig,
} from "@/client/slots/timezones";
import {
  type NativeThemeEdition,
  resolveNativeHourBand,
} from "../theme/nativeTheme";

export function resolveMobileGutterColumnWidths(zoneCount: number): {
  secondaryColWidth: number;
  primaryColWidth: number;
  totalWidth: number;
} {
  const safeCount = Math.max(1, Math.min(MAX_DISPLAY_TIMEZONES, zoneCount));
  const secondaryColWidth = safeCount >= 4 ? 30 : 35;
  const primaryColWidth = safeCount >= 4 ? 40 : 44;
  return {
    secondaryColWidth,
    primaryColWidth,
    totalWidth: primaryColWidth + Math.max(0, safeCount - 1) * secondaryColWidth,
  };
}

function formatOverlapSummary(overlap: WorkingHourOverlapResult): string {
  if (!overlap.hasFullOverlap) return "0h";
  const hours = Math.floor(overlap.totalOverlapMinutes / 60);
  const mins = overlap.totalOverlapMinutes % 60;
  if (hours > 0 && mins > 0) return `${hours}h${mins}m`;
  if (hours > 0) return `${hours}h`;
  return `${mins}m`;
}

function formatShortRefDate(dateKey: string): string {
  const full = formatDateKeyLabel(dateKey);
  const commaIdx = full.indexOf(", ");
  return commaIdx >= 0 ? full.slice(commaIdx + 2) : full;
}

function formatDayDeltaBadge(dayDelta: number): string {
  return dayDelta > 0 ? `+${dayDelta}` : String(dayDelta);
}

export interface MobileTimezoneGutterHeaderProps {
  theme: NativeThemeEdition;
  timeZones: readonly string[];
  referenceDateYmd: string;
  overlap?: WorkingHourOverlapResult;
  workingHours?: Partial<WorkingHoursConfig>;
  onRemoveTimeZone?: (timeZone: string) => void;
  onOpenPicker?: () => void;
}

export function MobileTimezoneGutterHeader({
  theme,
  timeZones,
  referenceDateYmd,
  overlap: providedOverlap,
  workingHours,
  onRemoveTimeZone,
  onOpenPicker,
}: MobileTimezoneGutterHeaderProps) {
  const overlap = useMemo(
    () =>
      providedOverlap ??
      computeWorkingHourOverlap(timeZones, referenceDateYmd, workingHours),
    [providedOverlap, referenceDateYmd, timeZones, workingHours],
  );

  const activeZones = overlap.timeZones;
  const widths = resolveMobileGutterColumnWidths(activeZones.length);

  // Secondary timezones sit left of the primary timezone (nearest the day columns).
  const displayOrder = useMemo(() => {
    const secondaries = activeZones.slice(1).map((tz, i) => ({
      timeZone: tz,
      isPrimary: false,
      zoneIndex: i + 1,
    }));
    return [
      ...secondaries,
      { timeZone: activeZones[0], isPrimary: true, zoneIndex: 0 },
    ];
  }, [activeZones]);

  return (
    <View
      testID="mobile-tz-gutter-header"
      style={[
        styles.headerRoot,
        {
          width: widths.totalWidth,
          minHeight: theme.typography.stickyHeaderHeight,
          backgroundColor: theme.canvas.stickyDayHeaderBg,
        },
      ]}
    >
      <View style={styles.headerTopRow}>
        {activeZones.length > 1 ? (
          <View
            testID="mobile-tz-overlap-badge"
            style={[
              styles.overlapBadge,
              {
                backgroundColor: overlap.hasFullOverlap
                  ? theme.palette.slot.fill
                  : "transparent",
                borderColor: overlap.hasFullOverlap
                  ? theme.palette.slot.border
                  : theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.overlapBadgeText,
                {
                  color: overlap.hasFullOverlap
                    ? theme.palette.slot.ink
                    : theme.canvas.stickyDayHeaderMuted,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              {formatOverlapSummary(overlap)}
            </Text>
          </View>
        ) : (
          <Text
            numberOfLines={1}
            style={[
              styles.refDateText,
              { color: theme.canvas.stickyDayHeaderMuted },
            ]}
          >
            {formatShortRefDate(referenceDateYmd)}
          </Text>
        )}

        {onOpenPicker ? (
          <Pressable
            testID="open-tz-picker-btn"
            accessibilityRole="button"
            accessibilityLabel="Configure timezones"
            hitSlop={6}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onOpenPicker();
            }}
            style={[
              styles.plusTzBtn,
              { borderColor: theme.canvas.headerControlBorder },
            ]}
          >
            <Text
              style={[
                styles.plusTzText,
                {
                  color: theme.canvas.stickyDayHeaderInk,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              +TZ
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.zoneLabelsRow}>
        {displayOrder.map(({ timeZone, isPrimary }) => {
          const dayEndMs = Math.max(overlap.dayStartMs, overlap.dayEndMs - 1);
          const startAbbr = getTimezoneAbbreviation(
            timeZone,
            overlap.dayStartMs,
            "generic",
          );
          const endAbbr = getTimezoneAbbreviation(timeZone, dayEndMs, "generic");
          const abbr = startAbbr === endAbbr ? startAbbr : `${startAbbr}/${endAbbr}`;
          const colW = isPrimary ? widths.primaryColWidth : widths.secondaryColWidth;

          return (
            <Pressable
              key={timeZone}
              accessibilityRole={isPrimary ? "text" : "button"}
              accessibilityLabel={isPrimary ? timeZone : `Remove ${timeZone}`}
              disabled={isPrimary || !onRemoveTimeZone}
              onPress={
                !isPrimary && onRemoveTimeZone
                  ? () => {
                      void Haptics.selectionAsync().catch(() => {});
                      onRemoveTimeZone(timeZone);
                    }
                  : undefined
              }
              style={[styles.zoneHeaderCol, { width: colW }]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.zoneAbbrText,
                  {
                    color: isPrimary
                      ? theme.canvas.stickyDayHeaderInk
                      : theme.canvas.stickyDayHeaderMuted,
                    fontFamily: theme.typography.monoFontFamily,
                  },
                ]}
              >
                {abbr}
                {!isPrimary && onRemoveTimeZone ? "×" : ""}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export interface MobileTimezoneGutterBodyProps {
  theme: NativeThemeEdition;
  timeZones: readonly string[];
  referenceDateYmd: string;
  hourHeightPx?: number;
  overlap?: WorkingHourOverlapResult;
  workingHours?: Partial<WorkingHoursConfig>;
}

export function MobileTimezoneGutterBody({
  theme,
  timeZones,
  referenceDateYmd,
  hourHeightPx = DEFAULT_HOUR_HEIGHT_PX,
  overlap: providedOverlap,
  workingHours,
}: MobileTimezoneGutterBodyProps) {
  const overlap = useMemo(
    () =>
      providedOverlap ??
      computeWorkingHourOverlap(timeZones, referenceDateYmd, workingHours),
    [providedOverlap, referenceDateYmd, timeZones, workingHours],
  );

  const activeZones = overlap.timeZones;
  const widths = resolveMobileGutterColumnWidths(activeZones.length);
  const totalHeightPx = 24 * hourHeightPx;
  const showOverlapStrip = activeZones.length > 1;

  const columnOrder = useMemo(() => {
    const secondaries = activeZones.slice(1).map((_, idx) => idx + 1);
    return [...secondaries, 0];
  }, [activeZones]);

  const workingTint = theme.isLightCanvas
    ? "rgba(15, 23, 42, 0.045)"
    : "rgba(255, 255, 255, 0.045)";

  return (
    <View
      testID="mobile-tz-gutter-body"
      style={[
        styles.bodyRoot,
        {
          width: widths.totalWidth,
          height: totalHeightPx,
          backgroundColor: theme.canvas.gutterBg,
        },
      ]}
    >
      {/* Diurnal HourBand gutter fills when edition specifies hourBands */}
      {theme.hourBands.map((band) => (
        <View
          key={`gband-${band.startHour}`}
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: band.startHour * hourHeightPx,
            height: (band.endHour - band.startHour) * hourHeightPx,
            backgroundColor: band.gutterBg,
          }}
        />
      ))}

      {columnOrder.map((zoneIndex) => {
        const isPrimary = zoneIndex === 0;
        const tz = activeZones[zoneIndex];
        const colW = isPrimary ? widths.primaryColWidth : widths.secondaryColWidth;

        return (
          <View
            key={tz}
            style={[
              styles.gutterCol,
              {
                width: colW,
                borderRightWidth: isPrimary ? 0 : StyleSheet.hairlineWidth,
                borderRightColor: theme.canvas.gutterBorder,
              },
            ]}
          >
            {overlap.hourlyRows.map((row) => {
              const cell = row.zones[zoneIndex];
              if (!cell) return null;
              const rowTopPx = row.rowIndex * hourHeightPx;
              const band = resolveNativeHourBand(theme, row.rowIndex);
              const inkColor = cell.isWorkingHour
                ? (band?.gutterInk ?? theme.canvas.gutterInk)
                : (band?.gutterMuted ?? theme.canvas.gutterMuted);

              return (
                <React.Fragment key={row.rowIndex}>
                  {cell.workingFractions.map((frac, fIdx) => (
                    <View
                      key={`${row.rowIndex}-wk-${fIdx}`}
                      pointerEvents="none"
                      style={{
                        position: "absolute",
                        left: 0,
                        right: 0,
                        top: rowTopPx + frac.start * hourHeightPx,
                        height: Math.max(1, (frac.end - frac.start) * hourHeightPx),
                        backgroundColor: workingTint,
                      }}
                    />
                  ))}

                  {cell.localLabel ? (
                    <View
                      pointerEvents="none"
                      style={[
                        styles.hourLabelWrap,
                        {
                          top: row.rowIndex === 0 ? 3 : rowTopPx - 6,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.hourLabelText,
                          {
                            color: inkColor,
                            fontWeight: cell.isWorkingHour ? "700" : "500",
                            fontFamily: theme.typography.monoFontFamily,
                          },
                        ]}
                      >
                        {cell.localLabel}
                      </Text>
                      {!isPrimary && cell.dayDelta !== 0 ? (
                        <Text
                          style={[
                            styles.dayDeltaText,
                            { color: band?.gutterMuted ?? theme.canvas.gutterMuted },
                          ]}
                        >
                          {formatDayDeltaBadge(cell.dayDelta)}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </React.Fragment>
              );
            })}
          </View>
        );
      })}

      {/* Proportional Working-Hour Overlap Strip Across All Active Timezones */}
      {showOverlapStrip ? (
        <View pointerEvents="none" style={styles.overlapStripRail}>
          {overlap.hourlyRows.map((row) =>
            row.overlapFractions.map((frac, fIdx) => (
              <View
                key={`ov-${row.rowIndex}-${fIdx}`}
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: (row.rowIndex + frac.start) * hourHeightPx,
                  height: Math.max(2, (frac.end - frac.start) * hourHeightPx),
                  backgroundColor: theme.palette.slot.border,
                }}
              />
            )),
          )}
        </View>
      ) : null}
    </View>
  );
}

export interface TimezonePickerSheetProps {
  visible: boolean;
  theme: NativeThemeEdition;
  displayTimeZones: readonly string[];
  referenceDateYmd: string;
  onClose: () => void;
  onToggleTimeZone: (timeZone: string) => void;
  onAddCustomTimeZone: (timeZone: string) => void;
}

export function TimezonePickerSheet({
  visible,
  theme,
  displayTimeZones,
  referenceDateYmd,
  onClose,
  onToggleTimeZone,
  onAddCustomTimeZone,
}: TimezonePickerSheetProps) {
  const [customZone, setCustomZone] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);

  const overlap = useMemo(
    () => computeWorkingHourOverlap(displayTimeZones, referenceDateYmd),
    [displayTimeZones, referenceDateYmd],
  );
  const activeZones = overlap.timeZones;
  const isAtCapacity = activeZones.length >= MAX_DISPLAY_TIMEZONES;

  const handleAddCustom = () => {
    const trimmed = customZone.trim();
    if (!trimmed) return;
    if (!isValidIanaTimeZone(trimmed)) {
      setCustomError("Enter a valid IANA zone (e.g. Asia/Seoul or Europe/Zurich).");
      return;
    }
    if (isAtCapacity && !activeZones.includes(trimmed)) {
      setCustomError(`Maximum ${MAX_DISPLAY_TIMEZONES} active timezones reached.`);
      return;
    }
    setCustomError(null);
    void Haptics.selectionAsync().catch(() => {});
    onAddCustomTimeZone(trimmed);
    setCustomZone("");
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View style={[styles.sheetRoot, { backgroundColor: theme.canvas.appBg }]}>
        <View
          style={[
            styles.sheetHeader,
            {
              backgroundColor: theme.canvas.headerBg,
              borderBottomColor: theme.canvas.headerBorder,
            },
          ]}
        >
          <View>
            <Text style={[styles.sheetTitle, { color: theme.canvas.headerInk }]}>
              Secondary Timezones ({activeZones.length}/{MAX_DISPLAY_TIMEZONES})
            </Text>
            <Text style={[styles.sheetSubtitle, { color: theme.canvas.headerMuted }]}>
              9am–6pm working-hour overlap for {referenceDateYmd}:{" "}
              {overlap.hasFullOverlap
                ? `${formatOverlapSummary(overlap)} shared`
                : "0h shared"}
            </Text>
          </View>

          <Pressable
            testID="close-tz-picker-btn"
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
              Done
            </Text>
          </Pressable>
        </View>

        <ScrollView
          contentContainerStyle={styles.sheetContent}
          keyboardShouldPersistTaps="handled"
        >
          {/* Active Zone Chips */}
          <View
            style={[
              styles.panel,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
              },
            ]}
          >
            <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
              ACTIVE RULER COLUMNS (1–5 TIMEZONES)
            </Text>
            <View style={styles.activeChipsWrap}>
              {activeZones.map((tz, idx) => {
                const isPrimary = idx === 0;
                const abbr = getTimezoneAbbreviation(tz, overlap.dayStartMs, "generic");
                return (
                  <Pressable
                    key={tz}
                    accessibilityRole="button"
                    disabled={isPrimary}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      onToggleTimeZone(tz);
                    }}
                    style={[
                      styles.activeZoneChip,
                      {
                        backgroundColor: isPrimary
                          ? theme.canvas.activeTabBg
                          : theme.palette.slot.fill,
                        borderColor: isPrimary
                          ? theme.canvas.focusRing
                          : theme.palette.slot.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.activeZoneChipText,
                        {
                          color: isPrimary
                            ? theme.canvas.activeTabInk
                            : theme.palette.slot.ink,
                        },
                      ]}
                    >
                      {abbr} · {tz}
                      {isPrimary ? " (Primary)" : " ×"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Custom IANA Zone */}
          <View
            style={[
              styles.panel,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
              },
            ]}
          >
            <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
              ADD CUSTOM IANA TIMEZONE
            </Text>
            <View style={styles.customRow}>
              <TextInput
                testID="custom-tz-input"
                value={customZone}
                onChangeText={(txt) => {
                  setCustomZone(txt);
                  if (customError) setCustomError(null);
                }}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="e.g. Asia/Seoul or Europe/Zurich"
                placeholderTextColor={theme.canvas.inputPlaceholder}
                onSubmitEditing={handleAddCustom}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.canvas.inputBg,
                    color: theme.canvas.inputInk,
                    borderColor: theme.canvas.inputBorder,
                    fontFamily: theme.typography.monoFontFamily,
                  },
                ]}
              />
              <Pressable
                testID="add-custom-tz-btn"
                accessibilityRole="button"
                disabled={isAtCapacity}
                onPress={handleAddCustom}
                style={[
                  styles.addBtn,
                  {
                    backgroundColor: theme.canvas.ctaBg,
                    opacity: isAtCapacity ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={[styles.addBtnText, { color: theme.canvas.ctaInk }]}>
                  Add
                </Text>
              </Pressable>
            </View>
            {customError ? <Text style={styles.errorText}>{customError}</Text> : null}
          </View>

          {/* Curated Common Timezones */}
          <View
            style={[
              styles.panel,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
              },
            ]}
          >
            <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
              COMMON GLOBAL TIMEZONES
            </Text>
            {COMMON_TIMEZONES.map((opt) => {
              const isPrimary = activeZones[0] === opt.timeZone;
              const isSelected = activeZones.includes(opt.timeZone);
              const disabled = isPrimary || (!isSelected && isAtCapacity);
              return (
                <Pressable
                  key={opt.timeZone}
                  testID={`tz-option-${opt.timeZone}`}
                  accessibilityRole="button"
                  disabled={disabled}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    onToggleTimeZone(opt.timeZone);
                  }}
                  style={[
                    styles.optionRow,
                    {
                      backgroundColor: isSelected
                        ? theme.canvas.selectedRowBg
                        : theme.canvas.subtleBg,
                      borderColor: isSelected
                        ? theme.canvas.selectedRowBorder
                        : theme.canvas.subtleBorder,
                      opacity: disabled && !isSelected ? 0.45 : 1,
                    },
                  ]}
                >
                  <View style={styles.optionCopy}>
                    <Text
                      style={[
                        styles.optionLabel,
                        {
                          color: isSelected
                            ? theme.canvas.selectedRowInk
                            : theme.canvas.panelInk,
                        },
                      ]}
                    >
                      {opt.label} · {opt.region}
                    </Text>
                    <Text
                      style={[
                        styles.optionSub,
                        {
                          color: isSelected
                            ? theme.canvas.selectedRowInk
                            : theme.canvas.panelMuted,
                          fontFamily: theme.typography.monoFontFamily,
                        },
                      ]}
                    >
                      {opt.timeZone}
                    </Text>
                  </View>
                  <Text
                    style={[
                      styles.optionStatus,
                      {
                        color: isSelected
                          ? theme.canvas.selectedRowInk
                          : theme.canvas.ctaBg,
                      },
                    ]}
                  >
                    {isPrimary ? "Primary" : isSelected ? "Active" : "+ Add"}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  headerRoot: {
    justifyContent: "space-between",
    paddingTop: 4,
    paddingBottom: 4,
  },
  headerTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 3,
    gap: 2,
  },
  refDateText: {
    fontSize: 8.5,
    fontWeight: "600",
    flexShrink: 1,
  },
  overlapBadge: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 3.5,
    paddingVertical: 1,
  },
  overlapBadgeText: {
    fontSize: 8,
    fontWeight: "700",
  },
  plusTzBtn: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 3.5,
    paddingVertical: 1,
  },
  plusTzText: {
    fontSize: 8,
    fontWeight: "700",
  },
  zoneLabelsRow: {
    flexDirection: "row",
    alignItems: "flex-end",
  },
  zoneHeaderCol: {
    alignItems: "flex-end",
    paddingHorizontal: 3,
  },
  zoneAbbrText: {
    fontSize: 8.5,
    fontWeight: "700",
  },
  bodyRoot: {
    flexDirection: "row",
    position: "relative",
  },
  gutterCol: {
    position: "relative",
  },
  hourLabelWrap: {
    position: "absolute",
    right: 3,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 1,
  },
  hourLabelText: {
    fontSize: 9,
  },
  dayDeltaText: {
    fontSize: 7,
    fontWeight: "700",
    marginTop: -1,
  },
  overlapStripRail: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    width: 3,
  },
  sheetRoot: {
    flex: 1,
  },
  sheetHeader: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  sheetSubtitle: {
    fontSize: 11,
    marginTop: 2,
  },
  doneBtn: {
    paddingHorizontal: 13,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  doneBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  sheetContent: {
    padding: 16,
    gap: 14,
    paddingBottom: 40,
  },
  panel: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  eyebrow: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.7,
  },
  activeChipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  activeZoneChip: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  activeZoneChipText: {
    fontSize: 11,
    fontWeight: "700",
  },
  customRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  input: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 12,
  },
  addBtn: {
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  addBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  errorText: {
    color: "#FB7185",
    fontSize: 11,
    fontWeight: "600",
  },
  optionRow: {
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 11,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  optionCopy: {
    flex: 1,
  },
  optionLabel: {
    fontSize: 13,
    fontWeight: "600",
  },
  optionSub: {
    fontSize: 10.5,
    marginTop: 1,
  },
  optionStatus: {
    fontSize: 11,
    fontWeight: "700",
  },
});
