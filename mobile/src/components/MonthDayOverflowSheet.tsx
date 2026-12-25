import React, { useEffect, useRef } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import { addMinutesToIso, gridSlotToIso, isBannerEvent } from "@/client/layout";
import { addDaysToDateKey, formatDateKeyLabel } from "@/client/slots/timezones";
import type { MergedCalendarEvent, TimeSlotRange } from "@/types/calendar";
import type { NativeThemeEdition } from "../theme/nativeTheme";
import { MobileEventCard } from "./MobileEventCard";

export interface MonthDayOverflowSheetProps {
  visible: boolean;
  theme: NativeThemeEdition;
  dateKey: string | null;
  timeZone: string;
  events: readonly MergedCalendarEvent[];
  accountColorById?: ReadonlyMap<string, string>;
  onClose: () => void;
  onSelectEvent: (event: MergedCalendarEvent) => void;
  onOpenQuickCreateDraft: (slotRange: TimeSlotRange, isAllDay: boolean) => void;
}

export function MonthDayOverflowSheet({
  visible,
  theme,
  dateKey,
  timeZone,
  events,
  accountColorById,
  onClose,
  onSelectEvent,
  onOpenQuickCreateDraft,
}: MonthDayOverflowSheetProps) {
  const lastDateKeyRef = useRef<string | null>(dateKey);
  if (dateKey !== null) {
    lastDateKeyRef.current = dateKey;
  }
  const pendingAfterDismissRef = useRef<(() => void) | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
    };
  }, []);

  const flushPendingAfterDismiss = () => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    const action = pendingAfterDismissRef.current;
    pendingAfterDismissRef.current = null;
    action?.();
  };

  const closeThenRun = (action: () => void) => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    pendingAfterDismissRef.current = action;
    onClose();
    fallbackTimerRef.current = setTimeout(() => {
      flushPendingAfterDismiss();
    }, 500);
  };

  const effectiveDateKey = dateKey ?? lastDateKeyRef.current;
  const label = effectiveDateKey ? formatDateKeyLabel(effectiveDateKey) : "";

  return (
    <Modal
      visible={visible && dateKey !== null}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
      onDismiss={flushPendingAfterDismiss}
    >
      <View style={[styles.root, { backgroundColor: theme.canvas.appBg }]}>
        <View
          style={[
            styles.header,
            {
              backgroundColor: theme.canvas.headerBg,
              borderBottomColor: theme.canvas.headerBorder,
            },
          ]}
        >
          <View style={styles.flexOne}>
            <Text style={[styles.title, { color: theme.canvas.headerInk }]}>
              {label}
            </Text>
            <Text style={[styles.subtitle, { color: theme.canvas.headerMuted }]}>
              {events.length} {events.length === 1 ? "event" : "events"} scheduled
            </Text>
          </View>

          <View style={styles.headerActions}>
            <Pressable
              testID="overflow-new-timed-btn"
              accessibilityRole="button"
              onPress={() => {
                if (!effectiveDateKey) return;
                void Haptics.selectionAsync().catch(() => {});
                const startIso = gridSlotToIso(effectiveDateKey, 9 * 60, timeZone);
                const endIso = addMinutesToIso(startIso, 30);
                closeThenRun(() => {
                  onOpenQuickCreateDraft({ startIso, endIso }, false);
                });
              }}
              style={[styles.ctaBtn, { backgroundColor: theme.canvas.ctaBg }]}
            >
              <Text style={[styles.ctaBtnText, { color: theme.canvas.ctaInk }]}>
                + Event
              </Text>
            </Pressable>

            <Pressable
              testID="overflow-new-allday-btn"
              accessibilityRole="button"
              onPress={() => {
                if (!effectiveDateKey) return;
                void Haptics.selectionAsync().catch(() => {});
                const targetDay = effectiveDateKey;
                closeThenRun(() => {
                  onOpenQuickCreateDraft(
                    { startIso: targetDay, endIso: addDaysToDateKey(targetDay, 1) },
                    true,
                  );
                });
              }}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.canvas.headerControlBg,
                  borderColor: theme.canvas.headerControlBorder,
                },
              ]}
            >
              <Text style={[styles.secondaryBtnText, { color: theme.canvas.headerInk }]}>
                + All-day
              </Text>
            </Pressable>

            <Pressable
              testID="close-month-overflow-btn"
              accessibilityRole="button"
              onPress={onClose}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.canvas.headerControlBg,
                  borderColor: theme.canvas.headerControlBorder,
                },
              ]}
            >
              <Text style={[styles.secondaryBtnText, { color: theme.canvas.headerInk }]}>
                Done
              </Text>
            </Pressable>
          </View>
        </View>

        <ScrollView contentContainerStyle={styles.content}>
          {events.length === 0 ? (
            <Text style={[styles.emptyText, { color: theme.canvas.panelMuted }]}>
              No events scheduled on {label}. Tap + Event above to create one.
            </Text>
          ) : (
            events.map((ev) => (
              <MobileEventCard
                key={`${ev.mergeKey}::${ev.primaryEventId}::overflow`}
                event={ev}
                timeZone={timeZone}
                variant={isBannerEvent(ev) ? "banner" : "timed"}
                theme={theme}
                accountColorById={accountColorById}
                heightPx={isBannerEvent(ev) ? undefined : 46}
                onPress={(tapped) => {
                  closeThenRun(() => {
                    onSelectEvent(tapped);
                  });
                }}
              />
            ))
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  flexOne: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  title: {
    fontSize: 16,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 11,
    marginTop: 2,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  ctaBtn: {
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  ctaBtnText: {
    fontSize: 11,
    fontWeight: "700",
  },
  secondaryBtn: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  secondaryBtnText: {
    fontSize: 11,
    fontWeight: "700",
  },
  content: {
    padding: 16,
    gap: 8,
    paddingBottom: 36,
  },
  emptyText: {
    fontSize: 13,
    lineHeight: 18,
  },
});
