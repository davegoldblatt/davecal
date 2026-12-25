import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import type {
  AccountRecord,
  PatchAccountRequest,
  SubCalendarRecord,
} from "@/types/calendar";
import { getCalendarAccessCapabilities } from "../engine/permissions";
import {
  CANONICAL_ACCOUNT_COLOR_PALETTE,
  type NativeThemeEdition,
  resolveNativeAccountChord,
  resolveNativeAccountIndicator,
} from "../theme/nativeTheme";

export interface AccountSettingsSheetProps {
  visible: boolean;
  theme: NativeThemeEdition;
  account: AccountRecord | null;
  calendars: readonly SubCalendarRecord[];
  isSoloed: boolean;
  onClose: () => void;
  onSoloAccount: (accountId: string) => void;
  onPatchAccount: (accountId: string, patch: PatchAccountRequest) => Promise<void>;
  onReconnectAccount: (account: AccountRecord) => Promise<void>;
  onDisconnectAccount: (accountId: string) => Promise<void>;
}

function sortAccountSubCalendars(
  calendars: readonly SubCalendarRecord[],
  accountId: string,
): SubCalendarRecord[] {
  return calendars
    .filter((c) => c.accountId === accountId)
    .sort((a, b) => {
      if (a.primary !== b.primary) return a.primary ? -1 : 1;
      if (a.summary !== b.summary) return a.summary < b.summary ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

export function AccountSettingsSheet({
  visible,
  theme,
  account,
  calendars,
  isSoloed,
  onClose,
  onSoloAccount,
  onPatchAccount,
  onReconnectAccount,
  onDisconnectAccount,
}: AccountSettingsSheetProps) {
  const [labelDraft, setLabelDraft] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);

  const accountId = account?.id ?? null;
  const currentShortLabel = account?.shortLabel ?? "";

  useEffect(() => {
    setLabelDraft(currentShortLabel);
    setErrorMessage(null);
    setConfirmingDisconnect(false);
    setBusyKey(null);
  }, [accountId, currentShortLabel, visible]);

  const subCalendars = useMemo(
    () => (account ? sortAccountSubCalendars(calendars, account.id) : []),
    [account, calendars],
  );

  if (!account) {
    return null;
  }

  const runAction = async (key: string, task: () => Promise<void>) => {
    setErrorMessage(null);
    setBusyKey(key);
    try {
      await task();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed saving account change.");
    } finally {
      setBusyKey(null);
    }
  };

  const commitShortLabel = () => {
    const trimmed = labelDraft.trim().slice(0, 24);
    if (!trimmed) {
      setLabelDraft(account.shortLabel);
      return;
    }
    if (trimmed === account.shortLabel) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    void runAction("short-label", () =>
      onPatchAccount(account.id, { shortLabel: trimmed }),
    );
  };

  const activeHexUpper = account.colorHex.trim().toUpperCase();
  const indicator = resolveNativeAccountIndicator(
    theme,
    account.colorHex,
    theme.canvas.panelBg,
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View style={[styles.root, { backgroundColor: theme.canvas.appBg }]}>
        {/* Header */}
        <View
          style={[
            styles.header,
            {
              backgroundColor: theme.canvas.headerBg,
              borderBottomColor: theme.canvas.headerBorder,
            },
          ]}
        >
          <View style={styles.headerMeta}>
            <View
              style={[
                styles.headerDot,
                {
                  backgroundColor: indicator.coreBg,
                  borderColor: indicator.ringColor,
                },
              ]}
            />
            <View style={styles.flexOne}>
              <Text
                numberOfLines={1}
                style={[styles.headerTitle, { color: theme.canvas.headerInk }]}
              >
                {account.displayName || account.shortLabel || account.email}
              </Text>
              <Text
                numberOfLines={1}
                style={[styles.headerSubtitle, { color: theme.canvas.headerMuted }]}
              >
                {account.email} · {(account.provider ?? "google").toUpperCase()}
              </Text>
            </View>
          </View>

          <Pressable
            testID="close-account-sheet-btn"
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
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          {errorMessage ? (
            <View style={styles.errorBanner}>
              <Text style={styles.errorBannerText}>{errorMessage}</Text>
            </View>
          ) : null}

          {/* Expired Credential Alert */}
          {account.syncError ? (
            <View style={styles.syncErrorCard}>
              <Text style={styles.syncErrorTitle}>SYNC PAUSED FOR THIS ACCOUNT</Text>
              <Text style={styles.syncErrorBody}>{account.syncError}</Text>
              <Pressable
                testID={`sheet-reconnect-${account.id}`}
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={() =>
                  runAction("reconnect", () => onReconnectAccount(account))
                }
                style={styles.reconnectCta}
              >
                {busyKey === "reconnect" ? (
                  <ActivityIndicator color="#FFFFFF" />
                ) : (
                  <Text style={styles.reconnectCtaText}>
                    Reconnect Google Account
                  </Text>
                )}
              </Pressable>
            </View>
          ) : null}

          {/* Visibility & Solo Controls */}
          <View
            style={[
              styles.panel,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
              },
            ]}
          >
            <View style={styles.rowBetween}>
              <View style={styles.flexOne}>
                <Text style={[styles.fieldTitle, { color: theme.canvas.panelInk }]}>
                  Show Account Events
                </Text>
                <Text style={[styles.fieldHint, { color: theme.canvas.panelMuted }]}>
                  Include this account in merged views
                </Text>
              </View>
              <Switch
                testID={`sheet-enable-switch-${account.id}`}
                value={account.enabled}
                disabled={busyKey !== null}
                onValueChange={(nextEnabled) => {
                  void Haptics.selectionAsync().catch(() => {});
                  void runAction("enabled", () =>
                    onPatchAccount(account.id, { enabled: nextEnabled }),
                  );
                }}
              />
            </View>

            <Pressable
              testID={`sheet-solo-btn-${account.id}`}
              accessibilityRole="button"
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                onSoloAccount(account.id);
              }}
              style={[
                styles.soloActionBtn,
                {
                  backgroundColor: isSoloed
                    ? theme.canvas.activeTabBg
                    : theme.canvas.subtleBg,
                  borderColor: isSoloed
                    ? theme.canvas.focusRing
                    : theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.soloActionText,
                  {
                    color: isSoloed
                      ? theme.canvas.activeTabInk
                      : theme.canvas.panelInk,
                  },
                ]}
              >
                {isSoloed ? "Exit Solo View (Show Enabled)" : "Solo Only This Account"}
              </Text>
            </Pressable>
          </View>

          {/* Editable Short Label */}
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
              SHORT LABEL (BADGES & PILLS)
            </Text>
            <View style={styles.labelInputRow}>
              <TextInput
                testID={`sheet-short-label-input-${account.id}`}
                value={labelDraft}
                maxLength={24}
                onChangeText={setLabelDraft}
                onBlur={commitShortLabel}
                onSubmitEditing={commitShortLabel}
                placeholder="e.g. WRK or Personal"
                placeholderTextColor={theme.canvas.inputPlaceholder}
                style={[
                  styles.input,
                  styles.flexOne,
                  {
                    backgroundColor: theme.canvas.inputBg,
                    color: theme.canvas.inputInk,
                    borderColor: theme.canvas.inputBorder,
                    fontFamily: theme.typography.bodyFontFamily,
                  },
                ]}
              />
              <Pressable
                testID={`sheet-save-label-btn-${account.id}`}
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={commitShortLabel}
                style={[
                  styles.saveBtn,
                  {
                    backgroundColor: theme.canvas.ctaBg,
                  },
                ]}
              >
                <Text style={[styles.saveBtnText, { color: theme.canvas.ctaInk }]}>
                  Save
                </Text>
              </Pressable>
            </View>
          </View>

          {/* 8-Color Canonical Palette Picker */}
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
              SIGNATURE CHORD COLOR (8 PALETTE SLOTS)
            </Text>
            <View style={styles.paletteGrid}>
              {CANONICAL_ACCOUNT_COLOR_PALETTE.map((hex, index) => {
                const selected = activeHexUpper === hex.toUpperCase();
                const chord = resolveNativeAccountChord(theme, {
                  fallbackColorHex: hex,
                });
                const isClassic = theme.renderMode === "classic-translucent";
                return (
                  <Pressable
                    key={hex}
                    testID={`sheet-color-slot-${index}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={`Select color ${chord.name}`}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      void runAction(`color-${hex}`, () =>
                        onPatchAccount(account.id, { colorHex: hex }),
                      );
                    }}
                    style={[
                      styles.colorSwatch,
                      {
                        backgroundColor: isClassic ? hex : chord.fill,
                        borderColor: selected
                          ? theme.canvas.focusRing
                          : isClassic
                            ? "rgba(255,255,255,0.28)"
                            : chord.perimeter,
                        borderWidth: selected ? 2.5 : 1.5,
                      },
                    ]}
                  >
                    {!isClassic ? (
                      <View
                        style={[
                          styles.colorInnerDot,
                          {
                            backgroundColor: chord.edge,
                            borderColor:
                              chord.lining !== chord.edge ? chord.lining : chord.ink,
                          },
                        ]}
                      />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Sub-Calendars: Visible & Muted Toggles */}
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
              SUB-CALENDARS ({subCalendars.length})
            </Text>
            {subCalendars.length === 0 ? (
              <Text style={[styles.fieldHint, { color: theme.canvas.panelMuted }]}>
                No sub-calendars synced yet. Pull down on the grid or tap Sync.
              </Text>
            ) : (
              subCalendars.map((cal) => {
                const writable = getCalendarAccessCapabilities(cal.accessRole).canWriteOrdinary;
                return (
                  <View
                    key={cal.id}
                    style={[
                      styles.subCalRow,
                      {
                        backgroundColor: theme.canvas.subtleBg,
                        borderColor: theme.canvas.subtleBorder,
                      },
                    ]}
                  >
                    <View style={styles.flexOne}>
                      <Text
                        numberOfLines={1}
                        style={[styles.subCalTitle, { color: theme.canvas.panelInk }]}
                      >
                        {cal.summary}
                      </Text>
                      <Text
                        style={[styles.subCalMeta, { color: theme.canvas.panelMuted }]}
                      >
                        {cal.primary ? "Primary" : writable ? "Writable" : "Read-only"}
                        {cal.muted ? " · Muted" : ""}
                        {!cal.visible ? " · Hidden" : ""}
                      </Text>
                    </View>

                    <View style={styles.subCalToggles}>
                      <Pressable
                        testID={`subcal-visible-${cal.id}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: cal.visible }}
                        onPress={() => {
                          void Haptics.selectionAsync().catch(() => {});
                          void runAction(`vis-${cal.id}`, () =>
                            onPatchAccount(account.id, {
                              calendars: [{ id: cal.id, visible: !cal.visible }],
                            }),
                          );
                        }}
                        style={[
                          styles.toggleChip,
                          {
                            backgroundColor: cal.visible
                              ? theme.canvas.activeTabBg
                              : "transparent",
                            borderColor: cal.visible
                              ? theme.canvas.focusRing
                              : theme.canvas.subtleBorder,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.toggleChipText,
                            {
                              color: cal.visible
                                ? theme.canvas.activeTabInk
                                : theme.canvas.panelMuted,
                            },
                          ]}
                        >
                          {cal.visible ? "Visible" : "Hidden"}
                        </Text>
                      </Pressable>

                      <Pressable
                        testID={`subcal-muted-${cal.id}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: cal.muted }}
                        onPress={() => {
                          void Haptics.selectionAsync().catch(() => {});
                          void runAction(`mute-${cal.id}`, () =>
                            onPatchAccount(account.id, {
                              calendars: [{ id: cal.id, muted: !cal.muted }],
                            }),
                          );
                        }}
                        style={[
                          styles.toggleChip,
                          {
                            backgroundColor: cal.muted
                              ? theme.palette.muted.fill
                              : "transparent",
                            borderColor: cal.muted
                              ? theme.palette.muted.perimeter
                              : theme.canvas.subtleBorder,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.toggleChipText,
                            {
                              color: cal.muted
                                ? theme.palette.muted.ink
                                : theme.canvas.panelMuted,
                            },
                          ]}
                        >
                          {cal.muted ? "Muted" : "Mute"}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })
            )}
          </View>

          {/* Disconnect Account */}
          <View
            style={[
              styles.panel,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: "rgba(244, 63, 94, 0.35)",
              },
            ]}
          >
            <Text style={[styles.eyebrow, { color: "#FB7185" }]}>
              DISCONNECT ACCOUNT
            </Text>
            <Text style={[styles.fieldHint, { color: theme.canvas.panelMuted }]}>
              Removes this account and its cached events from this connection.
            </Text>

            {!confirmingDisconnect ? (
              <Pressable
                testID={`sheet-disconnect-trigger-${account.id}`}
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={() => {
                  void Haptics.notificationAsync(
                    Haptics.NotificationFeedbackType.Warning,
                  ).catch(() => {});
                  setConfirmingDisconnect(true);
                }}
                style={styles.disconnectOutlineBtn}
              >
                <Text style={styles.disconnectOutlineText}>
                  Disconnect {account.email}
                </Text>
              </Pressable>
            ) : (
              <View style={styles.confirmRow}>
                <Pressable
                  testID={`sheet-disconnect-confirm-${account.id}`}
                  accessibilityRole="button"
                  disabled={busyKey !== null}
                  onPress={() =>
                    runAction("disconnect", async () => {
                      await onDisconnectAccount(account.id);
                      onClose();
                    })
                  }
                  style={styles.disconnectConfirmBtn}
                >
                  {busyKey === "disconnect" ? (
                    <ActivityIndicator color="#FFFFFF" />
                  ) : (
                    <Text style={styles.disconnectConfirmText}>
                      Confirm Disconnect
                    </Text>
                  )}
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setConfirmingDisconnect(false)}
                  style={[
                    styles.cancelConfirmBtn,
                    { borderColor: theme.canvas.subtleBorder },
                  ]}
                >
                  <Text
                    style={[styles.cancelConfirmText, { color: theme.canvas.panelInk }]}
                  >
                    Cancel
                  </Text>
                </Pressable>
              </View>
            )}
          </View>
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
    gap: 12,
  },
  headerMeta: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  headerDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 2,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  headerSubtitle: {
    fontSize: 11,
    marginTop: 1,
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
  content: {
    padding: 16,
    gap: 14,
    paddingBottom: 40,
  },
  errorBanner: {
    backgroundColor: "rgba(225, 29, 72, 0.16)",
    borderColor: "rgba(244, 63, 94, 0.55)",
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
  },
  errorBannerText: {
    color: "#FDA4AF",
    fontSize: 12,
    fontWeight: "600",
  },
  syncErrorCard: {
    backgroundColor: "rgba(225, 29, 72, 0.16)",
    borderColor: "rgba(244, 63, 94, 0.6)",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 6,
  },
  syncErrorTitle: {
    color: "#FDA4AF",
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 0.7,
  },
  syncErrorBody: {
    color: "#FFE4E6",
    fontSize: 12,
    lineHeight: 16,
  },
  reconnectCta: {
    marginTop: 4,
    backgroundColor: "#E11D48",
    borderRadius: 8,
    paddingVertical: 9,
    alignItems: "center",
  },
  reconnectCtaText: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "700",
  },
  panel: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  eyebrow: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.7,
  },
  fieldTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  fieldHint: {
    fontSize: 11,
    lineHeight: 15,
  },
  soloActionBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 8,
    alignItems: "center",
  },
  soloActionText: {
    fontSize: 12,
    fontWeight: "700",
  },
  labelInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
    fontSize: 13,
  },
  saveBtn: {
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  saveBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  paletteGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  colorSwatch: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  colorInnerDot: {
    width: 13,
    height: 13,
    borderRadius: 6.5,
    borderWidth: 1.5,
  },
  subCalRow: {
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  subCalTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  subCalMeta: {
    fontSize: 10.5,
    marginTop: 1,
  },
  subCalToggles: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  toggleChip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  toggleChipText: {
    fontSize: 10.5,
    fontWeight: "700",
  },
  disconnectOutlineBtn: {
    borderWidth: 1,
    borderColor: "rgba(244, 63, 94, 0.6)",
    borderRadius: 8,
    paddingVertical: 9,
    alignItems: "center",
  },
  disconnectOutlineText: {
    color: "#FB7185",
    fontSize: 12,
    fontWeight: "700",
  },
  confirmRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  disconnectConfirmBtn: {
    flex: 1,
    backgroundColor: "#E11D48",
    borderRadius: 8,
    paddingVertical: 9,
    alignItems: "center",
  },
  disconnectConfirmText: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "700",
  },
  cancelConfirmBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  cancelConfirmText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
