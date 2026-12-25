import React from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import {
  CANONICAL_ACCOUNT_COLOR_PALETTE,
  GALLERY_NATIVE_THEME_EDITIONS,
  getNativeThemeEdition,
  type NativeThemeEdition,
  resolveNativeAccountIndicator,
  type ThemeId,
} from "../theme/nativeTheme";

export interface ThemeGallerySheetProps {
  open: boolean;
  theme: NativeThemeEdition;
  committedThemeId: ThemeId;
  pinnedThemeId: ThemeId;
  previewThemeId: ThemeId | null;
  bottomInset: number;
  onPreviewTheme: (themeId: ThemeId) => void;
  onApplyTheme: (themeId: ThemeId) => void;
  onCancel: () => void;
  onPinTheme: (themeId: ThemeId) => void;
  onSwapPinnedTheme: () => void;
}

export function ThemeGallerySheet({
  open,
  theme,
  committedThemeId,
  pinnedThemeId,
  previewThemeId,
  bottomInset,
  onPreviewTheme,
  onApplyTheme,
  onCancel,
  onPinTheme,
  onSwapPinnedTheme,
}: ThemeGallerySheetProps) {
  if (!open) {
    return null;
  }

  const activeChoiceId = previewThemeId ?? committedThemeId;
  const activeChoice = getNativeThemeEdition(activeChoiceId);
  const committedEdition = getNativeThemeEdition(committedThemeId);
  const pinnedEdition = getNativeThemeEdition(pinnedThemeId);

  return (
    <View testID="theme-gallery-sheet" style={styles.overlayWrap} pointerEvents="box-none">
      {/* Top translucent tap-to-cancel area leaves upper calendar grid visible for live preview */}
      <Pressable
        testID="theme-gallery-backdrop"
        accessibilityRole="button"
        accessibilityLabel="Cancel theme preview"
        onPress={onCancel}
        style={styles.topPreviewViewport}
      />

      <View
        style={[
          styles.sheetCard,
          {
            backgroundColor: theme.canvas.panelBg,
            borderTopColor: theme.canvas.panelBorder,
            paddingBottom: Math.max(bottomInset, 12) + 8,
          },
        ]}
      >
        {/* Gallery Header: Live Preview Status + Swap A↔B + Cancel + Apply */}
        <View
          style={[
            styles.header,
            { borderBottomColor: theme.canvas.subtleBorder },
          ]}
        >
          <View style={styles.headerCopy}>
            <Text style={[styles.heading, { color: theme.canvas.panelInk }]}>
              Chromatic Editions ({GALLERY_NATIVE_THEME_EDITIONS.length})
            </Text>
            <Text
              numberOfLines={1}
              style={[
                styles.subheading,
                {
                  color: theme.canvas.panelMuted,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              Preview: {activeChoice.code} · Active: {committedEdition.code} · Pin B:{" "}
              {pinnedEdition.code}
            </Text>
          </View>

          <View style={styles.headerActions}>
            <Pressable
              testID="swap-pinned-theme-btn"
              accessibilityRole="button"
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                onSwapPinnedTheme();
              }}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.secondaryBtnText,
                  {
                    color: theme.canvas.panelInk,
                    fontFamily: theme.typography.monoFontFamily,
                  },
                ]}
              >
                A↔B ({committedEdition.code}/{pinnedEdition.code})
              </Text>
            </Pressable>

            <Pressable
              testID="cancel-theme-sheet-btn"
              accessibilityRole="button"
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                onCancel();
              }}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text style={[styles.secondaryBtnText, { color: theme.canvas.panelInk }]}>
                Cancel
              </Text>
            </Pressable>

            <Pressable
              testID="apply-theme-sheet-btn"
              accessibilityRole="button"
              onPress={() => {
                void Haptics.notificationAsync(
                  Haptics.NotificationFeedbackType.Success,
                ).catch(() => {});
                onApplyTheme(activeChoice.id);
              }}
              style={[
                styles.applyBtn,
                { backgroundColor: theme.canvas.ctaBg },
              ]}
            >
              <Text style={[styles.applyBtnText, { color: theme.canvas.ctaInk }]}>
                Apply {activeChoice.code}
              </Text>
            </Pressable>
          </View>
        </View>

        {/* 12 Chromatic Edition Cards */}
        <ScrollView contentContainerStyle={styles.cardsList}>
          {GALLERY_NATIVE_THEME_EDITIONS.map((edition) => {
            const isPreviewed = edition.id === activeChoice.id;
            const isCommitted = edition.id === committedThemeId;
            const isPinned = edition.id === pinnedThemeId;
            const swatch = resolveNativeAccountIndicator(
              edition,
              CANONICAL_ACCOUNT_COLOR_PALETTE[0],
              edition.canvas.panelBg,
            );

            return (
              <View
                key={edition.id}
                style={[
                  styles.editionCard,
                  {
                    backgroundColor: edition.canvas.appBg,
                    borderColor: isPreviewed
                      ? edition.canvas.focusRing
                      : edition.canvas.panelBorder,
                    borderWidth: isPreviewed ? 2 : 1,
                  },
                ]}
              >
                <Pressable
                  testID={`theme-pill-${edition.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isPreviewed }}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    onPreviewTheme(edition.id);
                  }}
                  style={styles.editionTapArea}
                >
                  <View
                    style={[
                      styles.editionHeaderBand,
                      {
                        backgroundColor: edition.canvas.headerBg,
                        borderBottomColor: edition.canvas.headerBorder,
                      },
                    ]}
                  >
                    <View style={styles.editionTitleCluster}>
                      <View
                        style={[
                          styles.swatchDot,
                          {
                            backgroundColor: swatch.coreBg,
                            borderColor: swatch.ringColor,
                          },
                        ]}
                      />
                      <Text
                        style={[
                          styles.editionCode,
                          {
                            color: edition.canvas.headerInk,
                            fontFamily: edition.typography.monoFontFamily,
                          },
                        ]}
                      >
                        {edition.code}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.editionName,
                          { color: edition.canvas.headerInk },
                        ]}
                      >
                        {edition.name}
                      </Text>
                    </View>

                    <View style={styles.tagsCluster}>
                      {edition.recommended ? (
                        <View
                          style={[
                            styles.badgePill,
                            { backgroundColor: edition.canvas.ctaBg },
                          ]}
                        >
                          <Text
                            style={[
                              styles.badgeText,
                              { color: edition.canvas.ctaInk },
                            ]}
                          >
                            Recommended
                          </Text>
                        </View>
                      ) : null}
                      {isCommitted ? (
                        <View
                          style={[
                            styles.badgePill,
                            { backgroundColor: edition.canvas.activeTabBg },
                          ]}
                        >
                          <Text
                            style={[
                              styles.badgeText,
                              { color: edition.canvas.activeTabInk },
                            ]}
                          >
                            Active A
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </View>

                  <View style={styles.editionBody}>
                    <Text
                      numberOfLines={2}
                      style={[
                        styles.editionSubtitle,
                        { color: edition.canvas.appMuted },
                      ]}
                    >
                      {edition.subtitle}
                    </Text>

                    {/* 8 Composite Palette Chords */}
                    <View style={styles.chordsStrip}>
                      {edition.palette.chords.map((chord, idx) => (
                        <View
                          key={`${edition.id}-chord-${idx}`}
                          style={[
                            styles.chordChip,
                            {
                              backgroundColor: chord.fill,
                              borderColor: chord.perimeter,
                              borderLeftColor: chord.edge,
                            },
                          ]}
                        />
                      ))}
                    </View>
                  </View>
                </Pressable>

                <View
                  style={[
                    styles.editionFooter,
                    {
                      backgroundColor: edition.canvas.panelBg,
                      borderTopColor: edition.canvas.subtleBorder,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.canvasModeText,
                      { color: edition.canvas.panelMuted },
                    ]}
                  >
                    {edition.isLightCanvas ? "Light canvas" : "Dark canvas"}
                    {isPreviewed && !isCommitted ? " · Live previewing" : ""}
                  </Text>

                  <Pressable
                    testID={`pin-theme-btn-${edition.id}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isPinned }}
                    onPress={() => {
                      void Haptics.impactAsync(
                        Haptics.ImpactFeedbackStyle.Light,
                      ).catch(() => {});
                      onPinTheme(edition.id);
                    }}
                    style={[
                      styles.pinBtn,
                      {
                        backgroundColor: isPinned
                          ? edition.canvas.ctaBg
                          : edition.canvas.subtleBg,
                        borderColor: isPinned
                          ? edition.canvas.ctaBg
                          : edition.canvas.subtleBorder,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.pinBtnText,
                        {
                          color: isPinned
                            ? edition.canvas.ctaInk
                            : edition.canvas.panelInk,
                        },
                      ]}
                    >
                      {isPinned ? "Pinned B ✓" : "Pin as B"}
                    </Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayWrap: {
    ...StyleSheet.absoluteFill,
    zIndex: 65,
    justifyContent: "flex-end",
  },
  topPreviewViewport: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.18)",
  },
  sheetCard: {
    maxHeight: "62%",
    borderTopWidth: 1.5,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    overflow: "hidden",
  },
  header: {
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  headerCopy: {
    gap: 2,
  },
  heading: {
    fontSize: 15,
    fontWeight: "700",
  },
  subheading: {
    fontSize: 11,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  secondaryBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  secondaryBtnText: {
    fontSize: 11.5,
    fontWeight: "700",
  },
  applyBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  applyBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  cardsList: {
    padding: 12,
    gap: 10,
  },
  editionCard: {
    borderRadius: 12,
    overflow: "hidden",
  },
  editionTapArea: {
    gap: 0,
  },
  editionHeaderBand: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  editionTitleCluster: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  swatchDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 1.5,
  },
  editionCode: {
    fontSize: 11.5,
    fontWeight: "800",
  },
  editionName: {
    flex: 1,
    fontSize: 13,
    fontWeight: "700",
  },
  tagsCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  badgePill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  badgeText: {
    fontSize: 9,
    fontWeight: "800",
    textTransform: "uppercase",
  },
  editionBody: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 7,
  },
  editionSubtitle: {
    fontSize: 11.5,
    lineHeight: 15,
  },
  chordsStrip: {
    flexDirection: "row",
    gap: 4,
  },
  chordChip: {
    flex: 1,
    height: 14,
    borderRadius: 3,
    borderWidth: 1,
    borderLeftWidth: 3,
  },
  editionFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  canvasModeText: {
    fontSize: 10.5,
    fontWeight: "600",
  },
  pinBtn: {
    paddingHorizontal: 8,
    paddingVertical: 3.5,
    borderRadius: 6,
    borderWidth: 1,
  },
  pinBtnText: {
    fontSize: 10.5,
    fontWeight: "700",
  },
});