import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import type { AccountRecord } from "@/types/calendar";
import type { ConnectionSwitchSignal } from "../storage/connectionController";
import type { ConnectionTarget } from "../storage/migrations";
import {
  type NativeThemeEdition,
  resolveNativeAccountIndicator,
} from "../theme/nativeTheme";

export interface SettingsModalProps {
  visible: boolean;
  theme: NativeThemeEdition;
  bundleIdentifier: string;
  activeTarget: ConnectionTarget;
  accounts: readonly AccountRecord[];
  savedStandaloneClientId: string | null;
  bundledStandaloneClientId: string | null;
  preMeetingAlertLeadMinutes?: number;
  notificationPermissionStatus?: "granted" | "denied" | "undetermined";
  onRequestNotificationPermission?: () => Promise<void>;
  onClose: () => void;
  onSetAlertLeadMinutes?: (minutes: number) => Promise<void>;
  onAddAccount: (overrideClientId?: string | null) => Promise<void>;
  onReconnectAccount: (account: AccountRecord) => Promise<void>;
  onToggleAccountEnabled: (accountId: string, enabled: boolean) => Promise<void>;
  onRemoveAccount: (accountId: string) => Promise<void>;
  onRefreshCloud: () => Promise<void>;
  onSwitchToStandalone: (
    overrideClientId: string | null,
    signal: ConnectionSwitchSignal,
  ) => Promise<void>;
  onSwitchToCloud: (
    serverUrl: string,
    ownerSecret: string,
    signal: ConnectionSwitchSignal,
  ) => Promise<void>;
  onDisconnect: () => Promise<void>;
}

export function SettingsModal({
  visible,
  theme,
  bundleIdentifier,
  activeTarget,
  accounts,
  savedStandaloneClientId,
  bundledStandaloneClientId,
  preMeetingAlertLeadMinutes = 1,
  notificationPermissionStatus,
  onRequestNotificationPermission,
  onClose,
  onSetAlertLeadMinutes,
  onAddAccount,
  onReconnectAccount,
  onToggleAccountEnabled,
  onRemoveAccount,
  onRefreshCloud,
  onSwitchToStandalone,
  onSwitchToCloud,
  onDisconnect,
}: SettingsModalProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackInfo, setFeedbackInfo] = useState<string | null>(null);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [targetMode, setTargetMode] = useState<"standalone" | "cloud">(
    activeTarget.mode === "standalone" ? "cloud" : "standalone",
  );
  const [clientIdDraft, setClientIdDraft] = useState(savedStandaloneClientId ?? "");
  const [cloudUrlDraft, setCloudUrlDraft] = useState(
    activeTarget.mode === "cloud" ? activeTarget.origin : "",
  );
  const [cloudSecretDraft, setCloudSecretDraft] = useState("");

  const switchAbortRef = useRef<{ aborted: boolean } | null>(null);

  useEffect(() => {
    if (!visible) {
      setCloudSecretDraft("");
      setSwitcherOpen(false);
      setFeedbackError(null);
      setFeedbackInfo(null);
    }
  }, [visible]);

  const runGuarded = async (label: string, task: () => Promise<void>) => {
    setFeedbackError(null);
    setFeedbackInfo(null);
    setBusyAction(label);
    try {
      await task();
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : "Operation failed.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCloseModal = () => {
    setCloudSecretDraft("");
    setSwitcherOpen(false);
    onClose();
  };

  const handleCancelSwitch = () => {
    if (switchAbortRef.current) {
      switchAbortRef.current.aborted = true;
      switchAbortRef.current = null;
    }
    setCloudSecretDraft("");
    setBusyAction(null);
    setSwitcherOpen(false);
    setFeedbackError(null);
    setFeedbackInfo("Mode switch cancelled. Active connection and credentials remain unchanged.");
  };

  const handleCommitSwitch = async () => {
    const signal = { aborted: false };
    switchAbortRef.current = signal;
    setFeedbackError(null);
    setFeedbackInfo(null);
    setBusyAction("switch");

    try {
      if (targetMode === "cloud") {
        await onSwitchToCloud(cloudUrlDraft, cloudSecretDraft, signal);
        setCloudSecretDraft("");
        setSwitcherOpen(false);
        setFeedbackInfo("Switched to Cloud connection.");
      } else {
        await onSwitchToStandalone(clientIdDraft.trim() || null, signal);
        setSwitcherOpen(false);
        setFeedbackInfo("Switched to On-Device PKCE connection.");
      }
    } catch (err) {
      if (!signal.aborted) {
        setFeedbackError(
          err instanceof Error
            ? `${err.message} (Previous connection preserved.)`
            : "Mode switch failed; previous connection preserved.",
        );
      }
    } finally {
      if (switchAbortRef.current === signal) {
        switchAbortRef.current = null;
        setBusyAction(null);
      }
    }
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={handleCloseModal}>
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
          <View>
            <Text style={[styles.headerTitle, { color: theme.canvas.headerInk }]}>
              Accounts & Connection
            </Text>
            <Text style={[styles.headerSub, { color: theme.canvas.headerMuted }]}>
              {activeTarget.mode === "standalone"
                ? "On-Device Google OAuth 2.0 + PKCE"
                : `Self-Hosted Cloud · ${activeTarget.origin}`}
            </Text>
          </View>
          <Pressable
            testID="close-settings-btn"
            accessibilityRole="button"
            onPress={handleCloseModal}
            style={[
              styles.closeBtn,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text style={[styles.closeBtnText, { color: theme.canvas.headerInk }]}>Done</Text>
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          {feedbackError ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{feedbackError}</Text>
            </View>
          ) : null}
          {feedbackInfo ? (
            <View
              style={[
                styles.infoBanner,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text style={[styles.infoBannerText, { color: theme.canvas.panelInk }]}>
                {feedbackInfo}
              </Text>
            </View>
          ) : null}

          {/* Connected Accounts */}
          <View
            style={[
              styles.panel,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
              },
            ]}
          >
            <View style={styles.panelHeaderRow}>
              <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
                CONNECTED ACCOUNTS ({accounts.length})
              </Text>
              {activeTarget.mode === "cloud" ? (
                <Pressable
                  testID="refresh-cloud-accounts-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={() =>
                    runGuarded("refresh-cloud", async () => {
                      await onRefreshCloud();
                      setFeedbackInfo("Refreshed Cloud accounts and snapshot.");
                    })
                  }
                >
                  <Text style={[styles.linkText, { color: theme.canvas.ctaBg }]}>
                    Refresh Now
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {accounts.length === 0 ? (
              <Text style={[styles.emptyText, { color: theme.canvas.panelMuted }]}>
                No Google accounts connected yet. Tap below to add your first account.
              </Text>
            ) : (
              accounts.map((account) => {
                const swatch = resolveNativeAccountIndicator(
                  theme,
                  account.colorHex,
                  theme.canvas.panelBg,
                );
                return (
                  <View
                    key={account.id}
                    style={[
                      styles.accountRow,
                      {
                        backgroundColor: theme.canvas.subtleBg,
                        borderColor: theme.canvas.subtleBorder,
                      },
                    ]}
                  >
                    <View style={styles.accountTopRow}>
                      <View
                        style={[
                          styles.swatch,
                          {
                            backgroundColor: swatch.coreBg,
                            borderColor: swatch.ringColor,
                          },
                        ]}
                      />
                      <View style={styles.accountMetaCol}>
                        <Text style={[styles.accountEmail, { color: theme.canvas.panelInk }]}>
                          {account.email}
                        </Text>
                        <Text style={[styles.accountSub, { color: theme.canvas.panelMuted }]}>
                          {(account.provider ?? "google").toUpperCase()} · {account.shortLabel}
                        </Text>
                      </View>
                      <Switch
                        value={account.enabled}
                        disabled={busyAction !== null}
                        onValueChange={(nextVal) => {
                          void runGuarded(`toggle-${account.id}`, () =>
                            onToggleAccountEnabled(account.id, nextVal),
                          );
                        }}
                      />
                    </View>

                    {account.syncError ? (
                      <Text style={styles.accountError}>{account.syncError}</Text>
                    ) : null}

                    <View style={styles.accountActions}>
                      <Pressable
                        testID={`reconnect-account-${account.id}`}
                        accessibilityRole="button"
                        disabled={busyAction !== null}
                        onPress={() =>
                          runGuarded(`reconnect-${account.id}`, () => onReconnectAccount(account))
                        }
                        style={[
                          styles.secondaryBtn,
                          { borderColor: theme.canvas.headerControlBorder },
                        ]}
                      >
                        <Text style={[styles.secondaryBtnText, { color: theme.canvas.panelInk }]}>
                          Reconnect
                        </Text>
                      </Pressable>

                      <Pressable
                        testID={`remove-account-${account.id}`}
                        accessibilityRole="button"
                        disabled={busyAction !== null}
                        onPress={() =>
                          runGuarded(`remove-${account.id}`, () => onRemoveAccount(account.id))
                        }
                        style={[styles.secondaryBtn, styles.dangerBorder]}
                      >
                        <Text style={styles.dangerText}>Remove</Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })
            )}

            <Pressable
              testID="add-google-account-btn"
              accessibilityRole="button"
              disabled={busyAction !== null}
              onPress={() =>
                runGuarded("add-account", () =>
                  onAddAccount(
                    activeTarget.mode === "standalone" ? clientIdDraft.trim() || null : null,
                  ),
                )
              }
              style={[styles.primaryBtn, { backgroundColor: theme.canvas.ctaBg }]}
            >
              {busyAction === "add-account" ? (
                <ActivityIndicator color={theme.canvas.ctaInk} />
              ) : (
                <Text style={[styles.primaryBtnText, { color: theme.canvas.ctaInk }]}>
                  {activeTarget.mode === "standalone"
                    ? "+ Add Google Account (PKCE)"
                    : "+ Add Google Account (Browser Handoff)"}
                </Text>
              )}
            </Pressable>
          </View>

          {/* Pre-Meeting Alert Lead Time */}
          {onSetAlertLeadMinutes ? (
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
                PRE-MEETING ALERT LEAD TIME
              </Text>
              <View style={styles.switchLauncherRow}>
                {(
                  [
                    { mins: 0, label: "Off" },
                    { mins: 1, label: "1m" },
                    { mins: 5, label: "5m" },
                    { mins: 10, label: "10m" },
                    { mins: 15, label: "15m" },
                    { mins: 30, label: "30m" },
                  ] as const
                ).map((opt) => {
                  const selected = preMeetingAlertLeadMinutes === opt.mins;
                  return (
                    <Pressable
                      key={opt.mins}
                      testID={`alert-lead-opt-${opt.mins}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      disabled={busyAction !== null}
                      onPress={() =>
                        runGuarded(`alert-lead-${opt.mins}`, () =>
                          onSetAlertLeadMinutes(opt.mins),
                        )
                      }
                      style={[
                        styles.secondaryBtn,
                        {
                          backgroundColor: selected
                            ? theme.canvas.selectedRowBg
                            : theme.canvas.subtleBg,
                          borderColor: selected
                            ? theme.canvas.focusRing
                            : theme.canvas.subtleBorder,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.secondaryBtnText,
                          {
                            color: selected
                              ? theme.canvas.selectedRowInk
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
              {preMeetingAlertLeadMinutes > 0 &&
              notificationPermissionStatus === "denied" ? (
                <View testID="settings-notifications-denied-banner" style={styles.errorBox}>
                  <Text style={styles.errorText}>
                    iOS Notifications are currently turned off for davecal. Enable Notifications in iOS Settings to receive pre-meeting alerts.
                  </Text>
                  <Pressable
                    testID="settings-open-ios-notifications-btn"
                    accessibilityRole="button"
                    onPress={() => {
                      void Linking.openSettings().catch(() => {});
                    }}
                    style={[
                      styles.secondaryBtn,
                      { borderColor: "rgba(244, 63, 94, 0.55)", marginTop: 8 },
                    ]}
                  >
                    <Text style={styles.dangerText}>Open iOS Settings ↗</Text>
                  </Pressable>
                </View>
              ) : preMeetingAlertLeadMinutes > 0 &&
                notificationPermissionStatus === "undetermined" &&
                onRequestNotificationPermission ? (
                <Pressable
                  testID="settings-request-notifications-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={() =>
                    runGuarded("req-notif", onRequestNotificationPermission)
                  }
                  style={[
                    styles.secondaryBtn,
                    { borderColor: theme.canvas.headerControlBorder },
                  ]}
                >
                  <Text
                    style={[
                      styles.secondaryBtnText,
                      { color: theme.canvas.panelInk },
                    ]}
                  >
                    Allow Pre-Meeting Notifications
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {/* Safe Connection Mode Switcher */}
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
              CONNECTION MODE SWITCHER (ISOLATED DATABASES)
            </Text>
            <Text style={[styles.helperText, { color: theme.canvas.panelMuted }]}>
              Standalone and each Cloud origin use isolated SQLite databases and Keychain keys.
              Cancelling a switch leaves your active connection untouched.
            </Text>

            {!switcherOpen ? (
              <View style={styles.switchLauncherRow}>
                <Pressable
                  testID="open-mode-switcher-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={() => {
                    setTargetMode(activeTarget.mode === "standalone" ? "cloud" : "standalone");
                    setSwitcherOpen(true);
                  }}
                  style={[
                    styles.secondaryBtn,
                    { borderColor: theme.canvas.headerControlBorder },
                  ]}
                >
                  <Text style={[styles.secondaryBtnText, { color: theme.canvas.panelInk }]}>
                    {activeTarget.mode === "standalone"
                      ? "Switch to Self-Hosted Cloud..."
                      : "Switch Mode or Rotate Secret..."}
                  </Text>
                </Pressable>

                <Pressable
                  testID="disconnect-connection-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={() => runGuarded("disconnect", onDisconnect)}
                  style={[styles.secondaryBtn, styles.dangerBorder]}
                >
                  <Text style={styles.dangerText}>Return to Setup</Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.switcherBody}>
                <View style={styles.modeToggleRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setTargetMode("standalone")}
                    style={[
                      styles.modeOption,
                      {
                        borderColor:
                          targetMode === "standalone"
                            ? theme.canvas.focusRing
                            : theme.canvas.subtleBorder,
                      },
                    ]}
                  >
                    <Text style={[styles.secondaryBtnText, { color: theme.canvas.panelInk }]}>
                      On-Device PKCE
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setTargetMode("cloud")}
                    style={[
                      styles.modeOption,
                      {
                        borderColor:
                          targetMode === "cloud"
                            ? theme.canvas.focusRing
                            : theme.canvas.subtleBorder,
                      },
                    ]}
                  >
                    <Text style={[styles.secondaryBtnText, { color: theme.canvas.panelInk }]}>
                      Self-Hosted Cloud
                    </Text>
                  </Pressable>
                </View>

                {targetMode === "standalone" ? (
                  <View style={styles.fieldGroup}>
                    <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
                      iOS CLIENT ID ({bundledStandaloneClientId ? "OPTIONAL OVERRIDE" : "REQUIRED"} ·
                      BUNDLE {bundleIdentifier})
                    </Text>
                    <TextInput
                      value={clientIdDraft}
                      onChangeText={setClientIdDraft}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder="<project-id>.apps.googleusercontent.com"
                      placeholderTextColor={theme.canvas.inputPlaceholder}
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
                  </View>
                ) : (
                  <View style={styles.fieldGroup}>
                    <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
                      CANONICAL CLOUD ORIGIN
                    </Text>
                    <TextInput
                      value={cloudUrlDraft}
                      onChangeText={(nextUrl) => {
                        setCloudUrlDraft(nextUrl);
                        if (cloudSecretDraft.length > 0) {
                          setCloudSecretDraft("");
                        }
                      }}
                      autoCapitalize="none"
                      autoCorrect={false}
                      keyboardType="url"
                      placeholder="https://calendar.example.com"
                      placeholderTextColor={theme.canvas.inputPlaceholder}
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
                    <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
                      OWNER SECRET
                    </Text>
                    <TextInput
                      value={cloudSecretDraft}
                      onChangeText={setCloudSecretDraft}
                      autoCapitalize="none"
                      autoCorrect={false}
                      secureTextEntry
                      placeholder="20+ character DAVECAL_OWNER_SECRET"
                      placeholderTextColor={theme.canvas.inputPlaceholder}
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
                  </View>
                )}

                <View style={styles.switchLauncherRow}>
                  <Pressable
                    testID="commit-mode-switch-btn"
                    accessibilityRole="button"
                    disabled={busyAction === "switch"}
                    onPress={handleCommitSwitch}
                    style={[
                      styles.primaryBtn,
                      styles.flexOne,
                      { backgroundColor: theme.canvas.ctaBg },
                    ]}
                  >
                    {busyAction === "switch" ? (
                      <ActivityIndicator color={theme.canvas.ctaInk} />
                    ) : (
                      <Text style={[styles.primaryBtnText, { color: theme.canvas.ctaInk }]}>
                        Verify & Switch
                      </Text>
                    )}
                  </Pressable>

                  <Pressable
                    testID="cancel-mode-switch-btn"
                    accessibilityRole="button"
                    onPress={handleCancelSwitch}
                    style={[
                      styles.secondaryBtn,
                      { borderColor: theme.canvas.headerControlBorder },
                    ]}
                  >
                    <Text style={[styles.secondaryBtnText, { color: theme.canvas.panelInk }]}>
                      Cancel
                    </Text>
                  </Pressable>
                </View>
              </View>
            )}

            {activeTarget.mode === "cloud" ? (
              <Text style={[styles.footnote, { color: theme.canvas.panelMuted }]}>
                Note: Disconnecting removes the Bearer Owner Secret from iOS Keychain; any browser
                cookie created during OAuth handoff remains separate in Safari until it expires.
              </Text>
            ) : null}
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
  header: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: "700",
  },
  headerSub: {
    fontSize: 12,
    marginTop: 2,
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
  content: {
    padding: 16,
    gap: 14,
    paddingBottom: 36,
  },
  panel: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 12,
  },
  panelHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  eyebrow: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.8,
  },
  linkText: {
    fontSize: 12,
    fontWeight: "700",
  },
  emptyText: {
    fontSize: 13,
    lineHeight: 18,
  },
  accountRow: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 11,
    gap: 8,
  },
  accountTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  swatch: {
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 1.5,
  },
  accountMetaCol: {
    flex: 1,
  },
  accountEmail: {
    fontSize: 14,
    fontWeight: "600",
  },
  accountSub: {
    fontSize: 11,
    marginTop: 1,
  },
  accountError: {
    color: "#FB7185",
    fontSize: 12,
    lineHeight: 16,
  },
  accountActions: {
    flexDirection: "row",
    gap: 8,
  },
  primaryBtn: {
    borderRadius: 9,
    paddingVertical: 11,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 42,
  },
  primaryBtnText: {
    fontSize: 13,
    fontWeight: "700",
  },
  secondaryBtn: {
    borderRadius: 8,
    borderWidth: 1,
    paddingVertical: 8,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  dangerBorder: {
    borderColor: "rgba(225, 29, 72, 0.5)",
  },
  dangerText: {
    color: "#FB7185",
    fontSize: 12,
    fontWeight: "700",
  },
  helperText: {
    fontSize: 12,
    lineHeight: 17,
  },
  switchLauncherRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  switcherBody: {
    gap: 10,
  },
  modeToggleRow: {
    flexDirection: "row",
    gap: 8,
  },
  modeOption: {
    flex: 1,
    borderWidth: 1.5,
    borderRadius: 8,
    paddingVertical: 9,
    alignItems: "center",
  },
  fieldGroup: {
    gap: 6,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 11,
    paddingVertical: 9,
    fontSize: 12,
  },
  flexOne: {
    flex: 1,
  },
  footnote: {
    fontSize: 11,
    lineHeight: 15,
  },
  errorBox: {
    backgroundColor: "rgba(225, 29, 72, 0.14)",
    borderColor: "rgba(225, 29, 72, 0.45)",
    borderWidth: 1,
    borderRadius: 9,
    padding: 10,
  },
  errorText: {
    color: "#FB7185",
    fontSize: 12,
    fontWeight: "600",
  },
  infoBanner: {
    borderWidth: 1,
    borderRadius: 9,
    padding: 10,
  },
  infoBannerText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
