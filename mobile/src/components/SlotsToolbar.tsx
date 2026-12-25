import React from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import { getTimezoneAbbreviation, MAX_DISPLAY_TIMEZONES } from "@/client/slots/timezones";
import type { MobileSlotsSession } from "../hooks/useMobileSlotsSession";
import { formatSlotChipLabel } from "../state/slotsHelpers";
import type { NativeThemeEdition } from "../theme/nativeTheme";

export interface SlotsToolbarProps {
  session: MobileSlotsSession;
  theme: NativeThemeEdition;
  bottomInset: number;
  nowMs: number;
  onOpenTimezonePicker: () => void;
  onRemoveTimeZone: (timeZone: string) => void;
}

export function SlotsToolbar({
  session,
  theme,
  bottomInset,
  nowMs,
  onOpenTimezonePicker,
  onRemoveTimeZone,
}: SlotsToolbarProps) {
  if (!session.active) {
    return null;
  }

  const slotCount = session.effectiveSlots.length;
  const hasText = session.formattedText.trim().length > 0;
  const canExport = hasText && session.syncCoverage.verified;

  return (
    <View
      testID="mobile-slots-toolbar"
      style={[
        styles.root,
        {
          paddingBottom: Math.max(bottomInset, 10) + 6,
          backgroundColor: theme.canvas.panelBg,
          borderTopColor: theme.canvas.panelBorder,
        },
      ]}
    >
      {/* Top Bar: Title + DST Fall-Back Toggle + Auto-Copy + Done */}
      <View style={styles.topRow}>
        <View style={styles.titleRow}>
          <View
            style={[
              styles.modeBadge,
              {
                backgroundColor: theme.palette.slot.fill,
                borderColor: theme.palette.slot.border,
              },
            ]}
          >
            <Text
              style={[
                styles.modeBadgeText,
                {
                  color: theme.palette.slot.ink,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              SLOTS · {slotCount}
            </Text>
          </View>
          <Text
            numberOfLines={1}
            style={[styles.hintText, { color: theme.canvas.panelMuted }]}
          >
            Tap for 30m or hold & drag across days
          </Text>
        </View>

        <Pressable
          testID="slots-exit-btn"
          accessibilityRole="button"
          onPress={session.exit}
          style={[
            styles.exitBtn,
            {
              backgroundColor: theme.canvas.subtleBg,
              borderColor: theme.canvas.subtleBorder,
            },
          ]}
        >
          <Text style={[styles.exitBtnText, { color: theme.canvas.panelInk }]}>
            Done
          </Text>
        </Pressable>
      </View>

      {/* DST Fall-Back Occurrence Choice (Visible on 25-hour Fall-Back Horizons) */}
      {session.hasFallBackDay ? (
        <View
          testID="slots-dst-fallback-row"
          style={[
            styles.dstRow,
            {
              backgroundColor: theme.canvas.subtleBg,
              borderColor: theme.canvas.subtleBorder,
            },
          ]}
        >
          <Text style={[styles.dstLabel, { color: theme.canvas.panelMuted }]}>
            DST repeated hour:
          </Text>
          <View style={styles.dstButtons}>
            {(
              [
                { value: "earlier", label: "1st (Daylight)" },
                { value: "later", label: "2nd (Standard)" },
              ] as const
            ).map((opt) => {
              const selected = session.fallBackOccurrence === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  testID={`slots-dst-${opt.value}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    session.setFallBackOccurrence(opt.value);
                  }}
                  style={[
                    styles.dstChoicePill,
                    {
                      backgroundColor: selected
                        ? theme.canvas.activeTabBg
                        : theme.canvas.panelBg,
                      borderColor: selected
                        ? theme.canvas.focusRing
                        : theme.canvas.panelBorder,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.dstChoiceText,
                      {
                        color: selected
                          ? theme.canvas.activeTabInk
                          : theme.canvas.panelInk,
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Sync Coverage Guard Warning */}
      {!session.syncCoverage.verified && session.syncCoverage.reason ? (
        <View testID="slots-sync-coverage-warning" style={styles.warningBox}>
          <Text style={styles.warningText}>{session.syncCoverage.reason}</Text>
        </View>
      ) : null}

      {/* 1–5 Active Timezone Chips + Picker Trigger + Auto-Copy Toggle */}
      <View style={styles.tzAndAutoRow}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tzChipsStrip}
        >
          {session.displayTimeZones.map((tz, idx) => {
            const isPrimary = idx === 0;
            const abbr = getTimezoneAbbreviation(tz, nowMs, "generic");
            return (
              <Pressable
                key={tz}
                accessibilityRole="button"
                disabled={isPrimary}
                onPress={() => {
                  if (!isPrimary) {
                    void Haptics.selectionAsync().catch(() => {});
                    onRemoveTimeZone(tz);
                  }
                }}
                style={[
                  styles.tzChip,
                  {
                    backgroundColor: isPrimary
                      ? theme.canvas.subtleBg
                      : theme.palette.slot.fill,
                    borderColor: isPrimary
                      ? theme.canvas.subtleBorder
                      : theme.palette.slot.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.tzChipText,
                    {
                      color: isPrimary
                        ? theme.canvas.panelInk
                        : theme.palette.slot.ink,
                      fontFamily: theme.typography.monoFontFamily,
                    },
                  ]}
                >
                  {abbr}
                  {!isPrimary ? " ×" : ""}
                </Text>
              </Pressable>
            );
          })}

          <Pressable
            testID="slots-open-tz-picker-btn"
            accessibilityRole="button"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onOpenTimezonePicker();
            }}
            style={[
              styles.tzChip,
              {
                backgroundColor: theme.canvas.subtleBg,
                borderColor: theme.canvas.subtleBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.tzChipText,
                {
                  color: theme.canvas.ctaBg,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              {session.displayTimeZones.length < MAX_DISPLAY_TIMEZONES
                ? `+ TZ (${session.displayTimeZones.length}/${MAX_DISPLAY_TIMEZONES})`
                : `TZ (${MAX_DISPLAY_TIMEZONES}/${MAX_DISPLAY_TIMEZONES})`}
            </Text>
          </Pressable>
        </ScrollView>

        <View style={styles.autoCopyWrap}>
          <Text style={[styles.autoCopyLabel, { color: theme.canvas.panelMuted }]}>
            Auto-copy
          </Text>
          <Switch
            testID="slots-auto-copy-switch"
            value={session.autoCopyEnabled}
            onValueChange={(next) => session.setAutoCopyEnabled(next)}
          />
        </View>
      </View>

      {/* Individual Selected Slot Chips (1-Tap Removal) */}
      {slotCount > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.slotChipsStrip}
        >
          {session.effectiveSlots.map((slot) => {
            const key = `${slot.startIso}-${slot.endIso}`;
            const label = formatSlotChipLabel(slot, session.primaryTimeZone);
            return (
              <Pressable
                key={key}
                testID={`slots-remove-chip-${key}`}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${label}`}
                onPress={() => session.removeSlot(slot)}
                style={[
                  styles.slotItemChip,
                  {
                    backgroundColor: theme.canvas.subtleBg,
                    borderColor: theme.canvas.subtleBorder,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.slotItemText,
                    {
                      color: theme.canvas.panelInk,
                      fontFamily: theme.typography.monoFontFamily,
                    },
                  ]}
                >
                  {label} ×
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Live Formatted Plain-Text Preview */}
      {hasText ? (
        <ScrollView
          style={[
            styles.previewBox,
            {
              backgroundColor: theme.canvas.subtleBg,
              borderColor: theme.canvas.subtleBorder,
            },
          ]}
        >
          <Text
            selectable
            testID="slots-formatted-preview"
            style={[
              styles.previewText,
              {
                color: theme.canvas.panelInk,
                fontFamily: theme.typography.monoFontFamily,
              },
            ]}
          >
            {session.formattedText}
          </Text>
        </ScrollView>
      ) : null}

      {/* Bottom Actions: Clear All + Copy Slots + Native Share */}
      <View style={styles.actionsRow}>
        <Pressable
          testID="slots-clear-all-btn"
          accessibilityRole="button"
          disabled={slotCount === 0}
          onPress={session.clearSlots}
          style={[
            styles.secondaryBtn,
            {
              backgroundColor: theme.canvas.subtleBg,
              borderColor: theme.canvas.subtleBorder,
              opacity: slotCount === 0 ? 0.45 : 1,
            },
          ]}
        >
          <Text style={[styles.secondaryBtnText, { color: theme.canvas.panelInk }]}>
            Clear All
          </Text>
        </Pressable>

        <Pressable
          testID="slots-copy-btn"
          accessibilityRole="button"
          disabled={!canExport}
          onPress={() => {
            void session.copyNow();
          }}
          style={[
            styles.primaryBtn,
            {
              backgroundColor: theme.canvas.ctaBg,
              opacity: canExport ? 1 : 0.45,
            },
          ]}
        >
          <Text style={[styles.primaryBtnText, { color: theme.canvas.ctaInk }]}>
            {session.clipboardStatus === "copied" ? "Copied ✓" : "Copy Slots"}
          </Text>
        </Pressable>

        <Pressable
          testID="slots-share-btn"
          accessibilityRole="button"
          disabled={!canExport}
          onPress={() => {
            void session.shareNow();
          }}
          style={[
            styles.secondaryBtn,
            {
              backgroundColor: theme.canvas.subtleBg,
              borderColor: theme.canvas.subtleBorder,
              opacity: canExport ? 1 : 0.45,
            },
          ]}
        >
          <Text style={[styles.secondaryBtnText, { color: theme.canvas.panelInk }]}>
            Share ↗
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingTop: 10,
    gap: 8,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  titleRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
  },
  modeBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
  },
  modeBadgeText: {
    fontSize: 10.5,
    fontWeight: "800",
  },
  hintText: {
    flex: 1,
    fontSize: 11.5,
  },
  exitBtn: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  exitBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  dstRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 8,
  },
  dstLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  dstButtons: {
    flexDirection: "row",
    gap: 6,
  },
  dstChoicePill: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  dstChoiceText: {
    fontSize: 10.5,
    fontWeight: "700",
  },
  warningBox: {
    backgroundColor: "rgba(225, 29, 72, 0.16)",
    borderColor: "rgba(244, 63, 94, 0.55)",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  warningText: {
    color: "#FDA4AF",
    fontSize: 11,
    fontWeight: "600",
  },
  tzAndAutoRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  tzChipsStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  tzChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  tzChipText: {
    fontSize: 10.5,
    fontWeight: "700",
  },
  autoCopyWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  autoCopyLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  slotChipsStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  slotItemChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    maxWidth: 240,
  },
  slotItemText: {
    fontSize: 10,
    fontWeight: "600",
  },
  previewBox: {
    maxHeight: 72,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  previewText: {
    fontSize: 11,
    lineHeight: 16,
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  secondaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  primaryBtn: {
    flex: 1,
    paddingVertical: 9,
    paddingHorizontal: 14,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 12.5,
    fontWeight: "700",
  },
});