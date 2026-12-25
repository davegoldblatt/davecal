import React, { useMemo } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import {
  formatVariantEventTime,
  getDistinctAccountDots,
  hexToRgba,
  normalizeHexColor,
  resolveDiurnalPipColor,
  sanitizeExternalUrl,
} from "@/client/layout";
import { QUICK_CREATE_GHOST_MERGE_KEY } from "@/client/theme/variants";
import type { MergedCalendarEvent } from "@/types/calendar";
import type { EventCardTouchResponderProps } from "../hooks/useTouchEventDrag";
import {
  type NativeThemeEdition,
  resolveNativeAccountChord,
} from "../theme/nativeTheme";

export interface MobileEventCardProps {
  event: MergedCalendarEvent;
  timeZone: string;
  variant: "timed" | "banner" | "month-chip";
  theme: NativeThemeEdition;
  accountColorById?: ReadonlyMap<string, string>;
  heightPx?: number;
  continuesBefore?: boolean;
  continuesAfter?: boolean;
  isSelected?: boolean;
  isDraggingSource?: boolean;
  style?: StyleProp<ViewStyle>;
  touchResponderProps?: EventCardTouchResponderProps;
  onPress?: (event: MergedCalendarEvent) => void;
  testID?: string;
}

const HATCH_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;
const HALFTONE_ROWS = [0, 1, 2, 3] as const;
const HALFTONE_COLS = [0, 1, 2, 3, 4, 5, 6, 7] as const;

function NativeCardTexture({
  pattern,
  stripeColor,
}: {
  pattern: "diagonal-hatch" | "riso-halftone" | "silk-weave";
  stripeColor: string;
}) {
  if (pattern === "riso-halftone") {
    return (
      <View pointerEvents="none" style={styles.textureOverlay}>
        {HALFTONE_ROWS.map((r) => (
          <View key={r} style={styles.halftoneRow}>
            {HALFTONE_COLS.map((c) => (
              <View
                key={c}
                style={[styles.halftoneDot, { backgroundColor: stripeColor }]}
              />
            ))}
          </View>
        ))}
      </View>
    );
  }

  const angle = pattern === "silk-weave" ? "-35deg" : "-45deg";
  return (
    <View pointerEvents="none" style={styles.textureOverlay}>
      {HATCH_INDICES.map((idx) => (
        <View
          key={idx}
          style={[
            styles.hatchStripe,
            {
              left: idx * 14 - 24,
              backgroundColor: stripeColor,
              transform: [{ rotate: angle }],
            },
          ]}
        />
      ))}
    </View>
  );
}

export function MobileEventCard({
  event,
  timeZone,
  variant,
  theme,
  accountColorById,
  heightPx,
  continuesBefore = false,
  continuesAfter = false,
  isSelected = false,
  isDraggingSource = false,
  style,
  touchResponderProps,
  onPress,
  testID,
}: MobileEventCardProps) {
  const isClassic = theme.renderMode === "classic-translucent";
  const isGhost = event.mergeKey === QUICK_CREATE_GHOST_MERGE_KEY;

  const rawPrimaryHex = normalizeHexColor(
    accountColorById?.get(event.primaryAccountId) ?? event.primaryColorHex,
  );
  const accountChord = useMemo(
    () =>
      resolveNativeAccountChord(theme, {
        accountId: event.primaryAccountId,
        fallbackColorHex: rawPrimaryHex,
        accountColorById,
      }),
    [accountColorById, event.primaryAccountId, rawPrimaryHex, theme],
  );

  const isDeclined = event.isDeclinedAll || event.status === "cancelled";
  const isTentative = !isDeclined && (event.isTentativeOnly || isGhost);
  const isMuted = !isDeclined && event.isMutedOnly;

  const isMicroTimed = variant === "timed" && heightPx !== undefined && heightPx < 20;
  const isCompactTimed = variant === "timed" && heightPx !== undefined && heightPx < 36;

  const activeSurface = isDraggingSource
    ? theme.palette.draggingSource
    : isDeclined
      ? theme.palette.declined
      : isMuted
        ? theme.palette.muted
        : accountChord;

  const dotSurfaceHex = isClassic ? "#121621" : activeSurface.fill;
  const accountDots = useMemo(
    () => getDistinctAccountDots(event, theme.spec, dotSurfaceHex, accountColorById),
    [accountColorById, dotSurfaceHex, event, theme.spec],
  );
  const hasMultiAccounts = accountDots.length > 1;
  const hasVideo = Boolean(sanitizeExternalUrl(event.conferenceUrl));
  const startLabel = event.isAllDay
    ? ""
    : formatVariantEventTime(
        event.startIso,
        timeZone,
        theme.typography.use24HourLabels,
      );

  const baseRadius =
    variant === "month-chip" && isClassic ? 4 : theme.cuff.borderRadius;
  const leftRadius = variant === "banner" && continuesBefore ? 0 : baseRadius;
  const rightRadius = variant === "banner" && continuesAfter ? 0 : baseRadius;

  const backgroundColor = isClassic
    ? hexToRgba(
        rawPrimaryHex,
        isDraggingSource
          ? 0.08
          : isDeclined
            ? 0.07
            : isMuted
              ? 0.09
              : isTentative
                ? 0.13
                : 0.2,
      )
    : activeSurface.fill;

  const borderColor = isSelected
    ? theme.canvas.focusRing
    : isClassic
      ? hexToRgba(rawPrimaryHex, isDeclined ? 0.22 : isMuted ? 0.26 : 0.42)
      : activeSurface.perimeter;

  const inkColor = isClassic
    ? isDeclined
      ? "#9CA3AF"
      : isMuted
        ? "#D1D5DB"
        : "#F3F4F6"
    : activeSurface.ink;

  const metaColor = isClassic ? "rgba(209, 213, 219, 0.88)" : activeSurface.metaInk;
  const badgeBg = isClassic ? "rgba(255, 255, 255, 0.12)" : accountChord.badgeBg;
  const badgeInk = isClassic ? "#E5E7EB" : accountChord.badgeInk;
  const leadingEdgeColor = isClassic ? rawPrimaryHex : accountChord.edge;

  const showTexture = isDeclined || isTentative || isDraggingSource;
  const stripeColor = isClassic
    ? "rgba(255, 255, 255, 0.07)"
    : activeSurface.hatchFill;

  const hasDualKasaneHem =
    !isClassic &&
    !isDeclined &&
    !isMuted &&
    !isCompactTimed &&
    (theme.cuff.style === "kasane-dual" || theme.cuff.style === "turrell-filament");

  const cardContainerStyle: ViewStyle = {
    backgroundColor,
    borderColor,
    borderWidth: isSelected ? 1.5 : theme.cuff.perimeterWidth,
    borderStyle: isTentative || isDraggingSource ? "dashed" : "solid",
    borderTopLeftRadius: leftRadius,
    borderBottomLeftRadius: leftRadius,
    borderTopRightRadius: rightRadius,
    borderBottomRightRadius: rightRadius,
    opacity: isDraggingSource && isClassic ? 0.42 : 1,
    ...(isMicroTimed ? {} : theme.cardShadow),
  };

  const renderPips = (maxDots: number, dotSize: number) => {
    if (!hasMultiAccounts) return null;
    return (
      <View style={styles.pipsRow}>
        {accountDots.slice(0, maxDots).map((dot) => (
          <View
            key={dot.accountId}
            style={{
              width: dotSize,
              height: dotSize,
              borderRadius: dotSize / 2,
              backgroundColor: dot.coreBg,
              borderWidth: 1,
              borderColor: dot.ringColor,
            }}
          />
        ))}
      </View>
    );
  };

  const renderCuff = () => (
    <>
      <View
        pointerEvents="none"
        style={{
          width: variant === "month-chip" ? 2.5 : theme.cuff.leadingBarWidth,
          backgroundColor: leadingEdgeColor,
        }}
      />
      {!isClassic &&
      !isDeclined &&
      !isMuted &&
      theme.cuff.hasSecondaryLining &&
      variant !== "month-chip" ? (
        <View
          pointerEvents="none"
          style={{
            width: theme.cuff.secondaryLiningWidth,
            backgroundColor: accountChord.lining,
          }}
        />
      ) : null}
    </>
  );

  const renderInnerContent = () => {
    if (variant === "banner") {
      return (
        <View style={styles.bannerBody}>
          {hasDualKasaneHem ? (
            <View
              pointerEvents="none"
              style={[styles.topHem, { backgroundColor: accountChord.lining }]}
            />
          ) : null}
          <View style={styles.rowFlexMin}>
            {continuesBefore ? (
              <Text style={[styles.arrowGlyph, { color: metaColor }]}>◀</Text>
            ) : null}
            {isTentative ? (
              <View style={[styles.tinyBadge, { backgroundColor: badgeBg }]}>
                <Text style={[styles.tinyBadgeText, { color: badgeInk }]}>?</Text>
              </View>
            ) : null}
            <Text
              numberOfLines={1}
              style={[
                styles.bannerTitle,
                {
                  color: inkColor,
                  fontFamily: theme.typography.bodyFontFamily,
                  textDecorationLine: isDeclined ? "line-through" : "none",
                },
              ]}
            >
              {event.title || "(No title)"}
            </Text>
          </View>
          <View style={styles.trailingCluster}>
            {hasVideo ? (
              <View style={[styles.tinyBadge, { backgroundColor: badgeBg }]}>
                <Text style={[styles.tinyBadgeText, { color: badgeInk }]}>VC</Text>
              </View>
            ) : null}
            {renderPips(3, 5.5)}
            {continuesAfter ? (
              <Text style={[styles.arrowGlyph, { color: metaColor }]}>▶</Text>
            ) : null}
          </View>
        </View>
      );
    }

    if (variant === "month-chip") {
      const showDiurnalPip =
        !isClassic &&
        !event.isAllDay &&
        theme.availability.monthDaySummary === "diurnal-pips";
      const diurnalPip = showDiurnalPip
        ? resolveDiurnalPipColor(event.startIso, timeZone)
        : null;

      return (
        <View style={styles.monthChipBody}>
          <View style={styles.rowFlexMin}>
            {diurnalPip ? (
              <View
                style={[styles.diurnalPip, { backgroundColor: diurnalPip.color }]}
              />
            ) : null}
            {startLabel ? (
              <Text
                numberOfLines={1}
                style={[
                  styles.monthTimeText,
                  {
                    color: metaColor,
                    fontFamily: theme.typography.monoFontFamily,
                  },
                ]}
              >
                {startLabel}
              </Text>
            ) : null}
            <Text
              numberOfLines={1}
              style={[
                styles.monthTitleText,
                {
                  color: inkColor,
                  fontFamily: theme.typography.bodyFontFamily,
                  textDecorationLine: isDeclined ? "line-through" : "none",
                },
              ]}
            >
              {event.title || "(No title)"}
            </Text>
          </View>
          {renderPips(2, 5)}
        </View>
      );
    }

    if (isMicroTimed) {
      return (
        <View style={styles.microTimedBody}>
          <Text
            numberOfLines={1}
            style={[
              styles.microTitleText,
              {
                color: inkColor,
                fontFamily: theme.typography.bodyFontFamily,
                textDecorationLine: isDeclined ? "line-through" : "none",
              },
            ]}
          >
            {event.title || "(No title)"}
          </Text>
          {renderPips(2, 5)}
        </View>
      );
    }

    return (
      <View style={styles.timedBody}>
        {hasDualKasaneHem ? (
          <View
            pointerEvents="none"
            style={[styles.topHem, { backgroundColor: accountChord.lining }]}
          />
        ) : null}
        <View style={styles.timedHeaderRow}>
          <View style={styles.rowFlexMin}>
            {isTentative ? (
              <View style={[styles.tinyBadge, { backgroundColor: badgeBg }]}>
                <Text style={[styles.tinyBadgeText, { color: badgeInk }]}>?</Text>
              </View>
            ) : null}
            <Text
              numberOfLines={isCompactTimed ? 1 : 2}
              style={[
                styles.timedTitleText,
                {
                  color: inkColor,
                  fontFamily: theme.typography.bodyFontFamily,
                  textDecorationLine: isDeclined ? "line-through" : "none",
                },
              ]}
            >
              {event.title || "(No title)"}
            </Text>
          </View>
          {isCompactTimed ? renderPips(2, 5.5) : null}
        </View>

        {!isCompactTimed ? (
          <View style={styles.timedMetaRow}>
            <Text
              numberOfLines={1}
              style={[
                styles.timedMetaText,
                {
                  color: metaColor,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              {startLabel}
              {event.location ? ` · ${event.location}` : ""}
            </Text>
            <View style={styles.trailingCluster}>
              {hasVideo ? (
                <View style={[styles.tinyBadge, { backgroundColor: badgeBg }]}>
                  <Text
                    style={[
                      styles.tinyBadgeText,
                      { color: isClassic ? "#6EE7B7" : badgeInk },
                    ]}
                  >
                    VC
                  </Text>
                </View>
              ) : null}
              {hasMultiAccounts ? (
                renderPips(3, 6)
              ) : event.primaryShortLabel ? (
                <View style={[styles.tinyBadge, { backgroundColor: badgeBg }]}>
                  <Text
                    numberOfLines={1}
                    style={[styles.tinyBadgeText, { color: badgeInk }]}
                  >
                    {event.primaryShortLabel}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
        ) : null}
      </View>
    );
  };

  const resolvedTestId =
    testID ?? `mobile-event-card-${variant}-${event.primaryEventId}`;

  if (touchResponderProps) {
    return (
      <View
        testID={resolvedTestId}
        accessibilityRole="button"
        accessibilityLabel={event.title || "(No title)"}
        style={[
          styles.baseCard,
          variant === "banner"
            ? styles.bannerHeight
            : variant === "month-chip"
              ? styles.monthChipHeight
              : null,
          cardContainerStyle,
          style,
        ]}
        {...(touchResponderProps as unknown as Record<string, unknown>)}
      >
        {showTexture ? (
          <NativeCardTexture
            pattern={theme.tentativePattern}
            stripeColor={stripeColor}
          />
        ) : null}
        {renderCuff()}
        {renderInnerContent()}
      </View>
    );
  }

  return (
    <Pressable
      testID={resolvedTestId}
      accessibilityRole="button"
      accessibilityLabel={event.title || "(No title)"}
      onPress={onPress ? () => onPress(event) : undefined}
      style={[
        styles.baseCard,
        variant === "banner"
          ? styles.bannerHeight
          : variant === "month-chip"
            ? styles.monthChipHeight
            : null,
        cardContainerStyle,
        style,
      ]}
    >
      {showTexture ? (
        <NativeCardTexture
          pattern={theme.tentativePattern}
          stripeColor={stripeColor}
        />
      ) : null}
      {renderCuff()}
      {renderInnerContent()}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  baseCard: {
    flexDirection: "row",
    overflow: "hidden",
  },
  bannerHeight: {
    height: 22,
  },
  monthChipHeight: {
    height: 18,
  },
  textureOverlay: {
    ...StyleSheet.absoluteFill,
    overflow: "hidden",
  },
  hatchStripe: {
    position: "absolute",
    top: -40,
    width: 5,
    height: 220,
  },
  halftoneRow: {
    flexDirection: "row",
    justifyContent: "space-around",
    paddingVertical: 3,
  },
  halftoneDot: {
    width: 2.5,
    height: 2.5,
    borderRadius: 1.25,
  },
  topHem: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: 2,
  },
  bannerBody: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 5,
    gap: 4,
  },
  monthChipBody: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 3.5,
    gap: 3,
  },
  microTimedBody: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
    gap: 3,
  },
  timedBody: {
    flex: 1,
    paddingHorizontal: 5,
    paddingVertical: 2.5,
    justifyContent: "flex-start",
    gap: 2,
  },
  timedHeaderRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 3,
  },
  timedMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 3,
  },
  rowFlexMin: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    minWidth: 0,
  },
  trailingCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  pipsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  diurnalPip: {
    width: 3,
    height: 8,
    borderRadius: 1,
  },
  arrowGlyph: {
    fontSize: 8,
    fontWeight: "700",
  },
  tinyBadge: {
    borderRadius: 3,
    paddingHorizontal: 3.5,
    paddingVertical: 0.5,
    maxWidth: 48,
  },
  tinyBadgeText: {
    fontSize: 8.5,
    fontWeight: "800",
  },
  bannerTitle: {
    flex: 1,
    fontSize: 10.5,
    fontWeight: "700",
  },
  monthTimeText: {
    fontSize: 8.5,
    fontWeight: "600",
  },
  monthTitleText: {
    flex: 1,
    fontSize: 9.5,
    fontWeight: "700",
  },
  microTitleText: {
    flex: 1,
    fontSize: 9.5,
    fontWeight: "700",
  },
  timedTitleText: {
    flex: 1,
    fontSize: 10.5,
    fontWeight: "700",
    lineHeight: 13,
  },
  timedMetaText: {
    flex: 1,
    fontSize: 9,
    fontWeight: "600",
  },
});
