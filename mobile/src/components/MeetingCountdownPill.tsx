import React, { useState } from "react";
import {
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import type { MenuBarSnapshot, TrayAgendaItem } from "@/client/agenda/meetingAgenda";
import { detectConferenceProvider } from "@/client/layout/safeLinks";
import {
  type NativeThemeEdition,
  resolveNativeAccountIndicator,
} from "../theme/nativeTheme";

export interface MeetingCountdownPillProps {
  theme: NativeThemeEdition;
  snapshot: MenuBarSnapshot;
  pillJoinTargets: readonly TrayAgendaItem[];
  bottomInset: number;
  openSheetSignal?: number;
  onFocusAgendaItem: (item: TrayAgendaItem) => void;
  onFeedback?: (message: string, isError?: boolean) => void;
}

export function MeetingCountdownPill({
  theme,
  snapshot,
  pillJoinTargets,
  bottomInset,
  openSheetSignal,
  onFocusAgendaItem,
  onFeedback,
}: MeetingCountdownPillProps) {
  const [agendaSheetOpen, setAgendaSheetOpen] = useState(false);
  const [sheetMode, setSheetMode] = useState<"conflicts" | "agenda">("agenda");
  const lastSignalRef = React.useRef(openSheetSignal ?? 0);

  React.useEffect(() => {
    if (openSheetSignal && openSheetSignal !== lastSignalRef.current) {
      lastSignalRef.current = openSheetSignal;
      setSheetMode(pillJoinTargets.length > 1 ? "conflicts" : "agenda");
      setAgendaSheetOpen(true);
    }
  }, [openSheetSignal, pillJoinTargets.length]);

  const primaryDisplayItem = snapshot.activeEvent ?? snapshot.nextEvent;
  if (!snapshot.trayTitle || !primaryDisplayItem) {
    return null;
  }

  const indicator = resolveNativeAccountIndicator(
    theme,
    primaryDisplayItem.primaryColorHex,
    theme.canvas.panelBg,
  );

  const openVerifiedCall = (url: string) => {
    void Haptics.selectionAsync().catch(() => {});
    void Linking.openURL(url).catch(() => {
      onFeedback?.("Unable to open video meeting link.", true);
    });
  };

  const handlePressJoin = () => {
    if (pillJoinTargets.length === 1 && pillJoinTargets[0].conferenceUrl) {
      openVerifiedCall(pillJoinTargets[0].conferenceUrl);
      return;
    }
    if (pillJoinTargets.length > 1) {
      void Haptics.selectionAsync().catch(() => {});
      setSheetMode("conflicts");
      setAgendaSheetOpen(true);
    }
  };

  const displayedSheetItems = React.useMemo(() => {
    if (sheetMode === "conflicts" && pillJoinTargets.length > 1) {
      return pillJoinTargets;
    }
    const combined: TrayAgendaItem[] = [];
    const seen = new Set<string>();
    for (const item of [...snapshot.conflictingEvents, ...snapshot.agendaItems]) {
      if (!seen.has(item.occurrenceKey)) {
        seen.add(item.occurrenceKey);
        combined.push(item);
      }
    }
    return combined;
  }, [
    pillJoinTargets,
    sheetMode,
    snapshot.agendaItems,
    snapshot.conflictingEvents,
  ]);

  return (
    <>
      <View
        testID="meeting-countdown-pill"
        style={[
          styles.pillBar,
          {
            backgroundColor: theme.canvas.panelBg,
            borderBottomColor: theme.canvas.headerBorder,
          },
        ]}
      >
        <Pressable
          testID="meeting-countdown-open-agenda-btn"
          accessibilityRole="button"
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {});
            setSheetMode("agenda");
            setAgendaSheetOpen(true);
          }}
          style={styles.pillInfoArea}
        >
          <View
            style={[
              styles.statusDot,
              {
                backgroundColor: snapshot.activeEvent
                  ? "#34D399"
                  : indicator.coreBg,
                borderColor: snapshot.activeEvent
                  ? "#10B981"
                  : indicator.ringColor,
              },
            ]}
          />
          <Text
            numberOfLines={1}
            style={[
              styles.countdownText,
              {
                color: theme.canvas.panelInk,
                fontFamily: theme.typography.bodyFontFamily,
              },
            ]}
          >
            {snapshot.trayTitle}
          </Text>
          {snapshot.conflictingEvents.length > 1 ? (
            <View
              style={[
                styles.conflictBadge,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.conflictBadgeText,
                  {
                    color: theme.canvas.panelMuted,
                    fontFamily: theme.typography.monoFontFamily,
                  },
                ]}
              >
                {snapshot.conflictingEvents.length} overlapping
              </Text>
            </View>
          ) : null}
        </Pressable>

        {pillJoinTargets.length > 0 ? (
          <Pressable
            testID="meeting-countdown-join-btn"
            accessibilityRole="button"
            onPress={handlePressJoin}
            style={[styles.joinBtn, { backgroundColor: theme.canvas.ctaBg }]}
          >
            <Text style={[styles.joinBtnText, { color: theme.canvas.ctaInk }]}>
              {pillJoinTargets.length > 1
                ? `Join (${pillJoinTargets.length}) ▾`
                : `Join ${detectConferenceProvider(pillJoinTargets[0].conferenceUrl)} ↗`}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Conflict Call Picker & Today's Upcoming Invited Agenda Sheet */}
      <Modal
        visible={agendaSheetOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setAgendaSheetOpen(false)}
      >
        <View style={styles.backdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close agenda sheet"
            onPress={() => setAgendaSheetOpen(false)}
            style={StyleSheet.absoluteFill}
          />

          <View
            testID="meeting-agenda-conflict-sheet"
            style={[
              styles.sheetCard,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
                marginBottom: Math.max(bottomInset, 14),
              },
            ]}
          >
            <View style={styles.sheetHeader}>
              <View style={styles.flexOne}>
                <Text style={[styles.sheetTitle, { color: theme.canvas.panelInk }]}>
                  {sheetMode === "conflicts" && pillJoinTargets.length > 1
                    ? "Choose Overlapping Video Call"
                    : "Active & Upcoming Schedule"}
                </Text>
                <Text
                  numberOfLines={1}
                  style={[styles.sheetSub, { color: theme.canvas.panelMuted }]}
                >
                  {snapshot.tooltip}
                </Text>
              </View>

              <Pressable
                testID="close-meeting-agenda-sheet-btn"
                accessibilityRole="button"
                onPress={() => setAgendaSheetOpen(false)}
                style={[
                  styles.closePill,
                  {
                    backgroundColor: theme.canvas.subtleBg,
                    borderColor: theme.canvas.subtleBorder,
                  },
                ]}
              >
                <Text style={[styles.closePillText, { color: theme.canvas.panelInk }]}>
                  Done
                </Text>
              </Pressable>
            </View>

            <ScrollView style={styles.agendaScroll} contentContainerStyle={styles.agendaList}>
              {displayedSheetItems.map((item) => {
                const itemInd = resolveNativeAccountIndicator(
                  theme,
                  item.primaryColorHex,
                  theme.canvas.subtleBg,
                );
                return (
                  <View
                    key={item.occurrenceKey}
                    style={[
                      styles.agendaRow,
                      {
                        backgroundColor: theme.canvas.subtleBg,
                        borderColor: item.isActive
                          ? theme.canvas.focusRing
                          : theme.canvas.subtleBorder,
                      },
                    ]}
                  >
                    <Pressable
                      testID={`agenda-focus-${item.mergeKey}`}
                      accessibilityRole="button"
                      onPress={() => {
                        setAgendaSheetOpen(false);
                        onFocusAgendaItem(item);
                      }}
                      style={styles.agendaInfoCol}
                    >
                      <View style={styles.agendaTitleRow}>
                        <View
                          style={[
                            styles.statusDot,
                            {
                              backgroundColor: itemInd.coreBg,
                              borderColor: itemInd.ringColor,
                            },
                          ]}
                        />
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.agendaItemTitle,
                            { color: theme.canvas.panelInk },
                          ]}
                        >
                          {item.title}
                        </Text>
                      </View>
                      <Text
                        style={[
                          styles.agendaItemMeta,
                          {
                            color: theme.canvas.panelMuted,
                            fontFamily: theme.typography.monoFontFamily,
                          },
                        ]}
                      >
                        {item.isActive ? "NOW · " : ""}
                        {item.timeLabel} · {item.primaryShortLabel}
                      </Text>
                    </Pressable>

                    {item.conferenceUrl ? (
                      <Pressable
                        testID={`agenda-join-${item.mergeKey}`}
                        accessibilityRole="button"
                        onPress={() => {
                          setAgendaSheetOpen(false);
                          openVerifiedCall(item.conferenceUrl!);
                        }}
                        style={[
                          styles.joinBtn,
                          { backgroundColor: theme.canvas.ctaBg },
                        ]}
                      >
                        <Text
                          style={[styles.joinBtnText, { color: theme.canvas.ctaInk }]}
                        >
                          Join ↗
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  flexOne: {
    flex: 1,
  },
  pillBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  pillInfoArea: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    minWidth: 0,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  countdownText: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "700",
  },
  conflictBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: 1,
  },
  conflictBadgeText: {
    fontSize: 9.5,
    fontWeight: "700",
  },
  joinBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  joinBtnText: {
    fontSize: 11,
    fontWeight: "800",
  },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.54)",
    justifyContent: "flex-end",
    paddingHorizontal: 12,
  },
  sheetCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 14,
    maxHeight: "70%",
    gap: 10,
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  sheetTitle: {
    fontSize: 15,
    fontWeight: "700",
  },
  sheetSub: {
    fontSize: 11.5,
    marginTop: 2,
  },
  closePill: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  closePillText: {
    fontSize: 12,
    fontWeight: "700",
  },
  agendaScroll: {
    maxHeight: 360,
  },
  agendaList: {
    gap: 7,
  },
  agendaRow: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  agendaInfoCol: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  agendaTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  agendaItemTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: "700",
  },
  agendaItemMeta: {
    fontSize: 10.5,
    paddingLeft: 14,
  },
});