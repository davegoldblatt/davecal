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
import {
  buildCommandCenterItems,
  type CommandCenterAction,
  type CommandCenterItem,
} from "@/client/keyboard/commands";
import {
  getShortcutsByCategory,
  SHORTCUT_CATEGORIES,
} from "@/client/keyboard/shortcuts";
import type { AccountRecord, CalendarViewMode } from "@/types/calendar";
import type { NativeThemeEdition, ThemeId } from "../theme/nativeTheme";

export interface CommandCenterSheetProps {
  open: boolean;
  theme: NativeThemeEdition;
  topInset: number;
  bottomInset: number;
  nowMs: number;
  timeZone: string;
  accounts: readonly AccountRecord[];
  viewMode: CalendarViewMode;
  nDays: number;
  activeThemeId: ThemeId;
  stepSignal?: { seq: number; direction: -1 | 1 };
  onClose: () => void;
  onExecuteAction: (action: CommandCenterAction) => void;
}

export function CommandCenterSheet({
  open,
  theme,
  topInset,
  bottomInset,
  nowMs,
  timeZone,
  accounts,
  viewMode,
  nDays,
  activeThemeId,
  stepSignal,
  onClose,
  onExecuteAction,
}: CommandCenterSheetProps) {
  const [query, setQuery] = useState("");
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

  const items = useMemo(
    () =>
      open
        ? buildCommandCenterItems(query, {
            accounts,
            viewMode,
            nDays,
            referenceDate: new Date(nowMs),
            timeZone,
            activeThemeId,
          })
        : [],
    [accounts, activeThemeId, nDays, nowMs, open, query, timeZone, viewMode],
  );

  useEffect(() => {
    rowLayoutsRef.current.clear();
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (activeIndex >= items.length && items.length > 0) {
      setActiveIndex(items.length - 1);
    }
  }, [activeIndex, items.length]);

  useEffect(() => {
    if (!open || !stepSignal || stepSignal.seq === lastStepSeqRef.current) {
      return;
    }
    lastStepSeqRef.current = stepSignal.seq;
    if (items.length === 0) return;
    setActiveIndex((prev) => {
      const next = (prev + stepSignal.direction + items.length) % items.length;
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
  }, [items.length, open, stepSignal]);

  if (!open) {
    return null;
  }

  const runItem = (item: CommandCenterItem) => {
    void Haptics.selectionAsync().catch(() => {});
    onClose();
    onExecuteAction(item.action);
  };

  return (
    <View
      testID="mobile-command-center-sheet"
      style={[
        styles.overlayRoot,
        {
          paddingTop: Math.max(topInset, 12) + 6,
          backgroundColor: theme.canvas.appBg,
        },
      ]}
    >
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
              styles.kbdBadge,
              {
                backgroundColor: theme.canvas.subtleBg,
                borderColor: theme.canvas.subtleBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.kbdText,
                {
                  color: theme.canvas.headerMuted,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              ⌘K
            </Text>
          </View>

          <TextInput
            ref={inputRef}
            testID="command-center-input"
            value={query}
            onChangeText={setQuery}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="go"
            onSubmitEditing={() => {
              const target = items[activeIndex];
              if (target) {
                runItem(target);
              }
            }}
            placeholder='Jump date ("next tuesday"), view, account, Solo, theme...'
            placeholderTextColor={theme.canvas.inputPlaceholder}
            style={[
              styles.input,
              {
                color: theme.canvas.headerInk,
                fontFamily: theme.typography.bodyFontFamily,
              },
            ]}
          />

          {query.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              style={[
                styles.clearPill,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text style={[styles.clearText, { color: theme.canvas.headerMuted }]}>
                Clear
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="close-command-center-btn"
            accessibilityRole="button"
            onPress={onClose}
            style={[
              styles.closeBtn,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text style={[styles.closeBtnText, { color: theme.canvas.headerInk }]}>
              Close
            </Text>
          </Pressable>
        </View>
      </View>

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
          styles.listContent,
          { paddingBottom: Math.max(bottomInset, 16) + 20 },
        ]}
      >
        {items.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text style={[styles.emptyText, { color: theme.canvas.panelMuted }]}>
              No matching commands or dates for “{query}”.
            </Text>
          </View>
        ) : (
          items.map((item, idx) => {
            const isActive = idx === activeIndex;
            const rowBg = isActive
              ? theme.canvas.selectedRowBg
              : theme.canvas.panelBg;
            const rowInk = isActive
              ? theme.canvas.selectedRowInk
              : theme.canvas.panelInk;
            const rowMuted = isActive
              ? theme.canvas.selectedRowInk
              : theme.canvas.panelMuted;

            return (
              <Pressable
                key={item.id}
                testID={`cmd-item-${item.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: isActive }}
                onLayout={(ev) => {
                  rowLayoutsRef.current.set(idx, {
                    y: ev.nativeEvent.layout.y,
                    height: ev.nativeEvent.layout.height,
                  });
                }}
                onPress={() => runItem(item)}
                style={[
                  styles.itemRow,
                  {
                    backgroundColor: rowBg,
                    borderColor: isActive
                      ? theme.canvas.selectedRowBorder
                      : theme.canvas.panelBorder,
                  },
                ]}
              >
                <View style={styles.itemLeft}>
                  {item.colorHex ? (
                    <View
                      style={[
                        styles.colorDot,
                        {
                          backgroundColor: item.colorHex,
                          borderColor: item.ringColorHex ?? item.colorHex,
                        },
                      ]}
                    />
                  ) : (
                    <View
                      style={[
                        styles.groupTag,
                        {
                          backgroundColor: theme.canvas.subtleBg,
                          borderColor: theme.canvas.subtleBorder,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.groupTagText,
                          {
                            color: rowMuted,
                            fontFamily: theme.typography.monoFontFamily,
                          },
                        ]}
                      >
                        {item.group}
                      </Text>
                    </View>
                  )}

                  <View style={styles.itemTextCol}>
                    <View style={styles.titleWithBadge}>
                      <Text
                        numberOfLines={1}
                        style={[styles.itemTitle, { color: rowInk }]}
                      >
                        {item.title}
                      </Text>
                      {item.badge ? (
                        <View
                          style={[
                            styles.itemBadge,
                            { backgroundColor: theme.canvas.subtleBg },
                          ]}
                        >
                          <Text style={[styles.itemBadgeText, { color: rowInk }]}>
                            {item.badge}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    {item.subtitle ? (
                      <Text
                        numberOfLines={1}
                        style={[styles.itemSubtitle, { color: rowMuted }]}
                      >
                        {item.subtitle}
                      </Text>
                    ) : null}
                  </View>
                </View>

                {item.shortcut && item.shortcut.length > 0 ? (
                  <View style={styles.shortcutCluster}>
                    {item.shortcut.map((k, kIdx) => (
                      <View
                        key={`${item.id}-k-${kIdx}`}
                        style={[
                          styles.shortcutCap,
                          {
                            backgroundColor: theme.canvas.subtleBg,
                            borderColor: theme.canvas.subtleBorder,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.shortcutCapText,
                            {
                              color: rowInk,
                              fontFamily: theme.typography.monoFontFamily,
                            },
                          ]}
                        >
                          {k}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </Pressable>
            );
          })
        )}
      </ScrollView>
    </View>
  );
}

export interface ShortcutHudSheetProps {
  open: boolean;
  theme: NativeThemeEdition;
  topInset: number;
  bottomInset: number;
  onClose: () => void;
}

export function ShortcutHudSheet({
  open,
  theme,
  topInset,
  bottomInset,
  onClose,
}: ShortcutHudSheetProps) {
  const grouped = useMemo(() => getShortcutsByCategory(), []);
  if (!open) {
    return null;
  }

  return (
    <View
      testID="mobile-shortcut-hud-sheet"
      style={[
        styles.overlayRoot,
        {
          paddingTop: Math.max(topInset, 12) + 6,
          backgroundColor: theme.canvas.appBg,
        },
      ]}
    >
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
          <View style={styles.itemTextCol}>
            <Text style={[styles.hudTitle, { color: theme.canvas.headerInk }]}>
              iPad & Hardware Keyboard Shortcuts
            </Text>
            <Text style={[styles.hudSubtitle, { color: theme.canvas.headerMuted }]}>
              Single-key shortcuts pause automatically while typing in text inputs.
            </Text>
          </View>

          <Pressable
            testID="close-shortcut-hud-btn"
            accessibilityRole="button"
            onPress={onClose}
            style={[
              styles.closeBtn,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text style={[styles.closeBtnText, { color: theme.canvas.headerInk }]}>
              Done
            </Text>
          </Pressable>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={[
          styles.listContent,
          { paddingBottom: Math.max(bottomInset, 16) + 20 },
        ]}
      >
        {SHORTCUT_CATEGORIES.map((category) => (
          <View
            key={category}
            style={[
              styles.hudSection,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
              },
            ]}
          >
            <Text style={[styles.hudCategory, { color: theme.canvas.panelMuted }]}>
              {category}
            </Text>
            {grouped[category].map((item) => (
              <View key={item.id} style={styles.hudRow}>
                <View style={styles.itemTextCol}>
                  <Text style={[styles.itemTitle, { color: theme.canvas.panelInk }]}>
                    {item.description}
                  </Text>
                  {item.note ? (
                    <Text
                      style={[styles.itemSubtitle, { color: theme.canvas.panelMuted }]}
                    >
                      {item.note}
                    </Text>
                  ) : null}
                </View>

                <View style={styles.shortcutCluster}>
                  {item.keys.map((k, idx) => (
                    <View
                      key={`${item.id}-${idx}`}
                      style={[
                        styles.shortcutCap,
                        {
                          backgroundColor: theme.canvas.subtleBg,
                          borderColor: theme.canvas.subtleBorder,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.shortcutCapText,
                          {
                            color: theme.canvas.panelInk,
                            fontFamily: theme.typography.monoFontFamily,
                          },
                        ]}
                      >
                        {k}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
            ))}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    ...StyleSheet.absoluteFill,
    zIndex: 70,
  },
  header: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  kbdBadge: {
    paddingHorizontal: 7,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  kbdText: {
    fontSize: 11,
    fontWeight: "700",
  },
  input: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 6,
  },
  clearPill: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  clearText: {
    fontSize: 11,
    fontWeight: "600",
  },
  closeBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  closeBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  listContent: {
    padding: 12,
    gap: 8,
  },
  emptyBox: {
    paddingVertical: 32,
    alignItems: "center",
  },
  emptyText: {
    fontSize: 13,
  },
  itemRow: {
    borderRadius: 11,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  itemLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    minWidth: 0,
  },
  colorDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 1.5,
  },
  groupTag: {
    paddingHorizontal: 6,
    paddingVertical: 2.5,
    borderRadius: 5,
    borderWidth: 1,
  },
  groupTagText: {
    fontSize: 9,
    fontWeight: "700",
    textTransform: "uppercase",
  },
  itemTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 1.5,
  },
  titleWithBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  itemTitle: {
    fontSize: 13,
    fontWeight: "700",
    flexShrink: 1,
  },
  itemBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 999,
  },
  itemBadgeText: {
    fontSize: 9.5,
    fontWeight: "700",
  },
  itemSubtitle: {
    fontSize: 11,
  },
  shortcutCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  shortcutCap: {
    paddingHorizontal: 6,
    paddingVertical: 2.5,
    borderRadius: 5,
    borderWidth: 1,
  },
  shortcutCapText: {
    fontSize: 10,
    fontWeight: "700",
  },
  hudTitle: {
    fontSize: 15,
    fontWeight: "700",
  },
  hudSubtitle: {
    fontSize: 11.5,
    marginTop: 2,
  },
  hudSection: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 9,
  },
  hudCategory: {
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 0.7,
    textTransform: "uppercase",
  },
  hudRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
});