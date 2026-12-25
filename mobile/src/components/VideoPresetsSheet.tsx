import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import {
  detectConferenceProvider,
  normalizeHttpsConferenceUrl,
} from "@/client/layout/safeLinks";
import {
  type AutoVideoCallPolicy,
  MAX_CONFERENCE_URL_LENGTH,
  type QuickCreateVideoSelection,
  removeVideoCallPreset,
  upsertVideoCallPreset,
  type VideoCallPreferences,
} from "@/client/video/videoCallPreferences";
import type { NativeThemeEdition } from "../theme/nativeTheme";

export interface VideoPresetsSheetProps {
  visible: boolean;
  theme: NativeThemeEdition;
  videoPrefs: VideoCallPreferences;
  activeSelection: QuickCreateVideoSelection;
  onSelectVideo: (selection: QuickCreateVideoSelection) => void;
  onSavePreferences: (nextPrefs: VideoCallPreferences) => Promise<void>;
  onClose: () => void;
}

const AUTO_POLICIES: ReadonlyArray<{
  id: AutoVideoCallPolicy;
  label: string;
  hint: string;
}> = [
  { id: "guests", label: "With guests", hint: "Auto-add when 1+ guests invited" },
  { id: "always", label: "Always", hint: "Auto-add on every new event" },
  { id: "manual", label: "Manual", hint: "Only when toggled or typed (+meet)" },
];

export function VideoPresetsSheet({
  visible,
  theme,
  videoPrefs,
  activeSelection,
  onSelectVideo,
  onSavePreferences,
  onClose,
}: VideoPresetsSheetProps) {
  const [customUrl, setCustomUrl] = useState("");
  const [customLabel, setCustomLabel] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setErrorMessage(null);
      setBusyKey(null);
      setCustomUrl(
        activeSelection.mode === "custom_url" ? activeSelection.url : "",
      );
      setCustomLabel(
        activeSelection.mode === "custom_url" ? (activeSelection.label ?? "") : "",
      );
    }
  }, [activeSelection, visible]);

  const runPersist = async (key: string, nextPrefs: VideoCallPreferences): Promise<boolean> => {
    setErrorMessage(null);
    setBusyKey(key);
    try {
      await onSavePreferences(nextPrefs);
      return true;
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed saving video call preferences.",
      );
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleApplyCustomUrl = async (saveAsPreset: boolean) => {
    const normalized = normalizeHttpsConferenceUrl(customUrl);
    if (!normalized) {
      setErrorMessage("Enter a valid https:// video call link (Zoom, Teams, Webex, etc.).");
      return;
    }
    if (normalized.length > MAX_CONFERENCE_URL_LENGTH) {
      setErrorMessage(
        "Custom video call link exceeds Google Calendar's 1,024-character limit.",
      );
      return;
    }

    const label = customLabel.trim() || undefined;
    if (!saveAsPreset) {
      void Haptics.selectionAsync().catch(() => {});
      setErrorMessage(null);
      onSelectVideo({
        mode: "custom_url",
        url: normalized,
        ...(label ? { label } : {}),
      });
      onClose();
      return;
    }

    const upserted = upsertVideoCallPreset(videoPrefs, {
      url: normalized,
      label,
      makePreferred: videoPrefs.presets.length === 0,
    });
    if (!upserted.ok) {
      setErrorMessage(upserted.error);
      return;
    }

    const ok = await runPersist("save-preset", upserted.prefs);
    if (ok) {
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success,
      ).catch(() => {});
      onSelectVideo({
        mode: "custom_url",
        url: upserted.preset.url,
        label: upserted.preset.label,
      });
      setCustomUrl("");
      setCustomLabel("");
      onClose();
    }
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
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
            <Text style={[styles.headerTitle, { color: theme.canvas.headerInk }]}>
              Video Call & Saved Rooms
            </Text>
            <Text style={[styles.headerSub, { color: theme.canvas.headerMuted }]}>
              Google Meet, Zoom, Teams, Webex & personal room presets
            </Text>
          </View>
          <Pressable
            testID="close-video-presets-btn"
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
            <View testID="video-presets-error" style={styles.errorBanner}>
              <Text style={styles.errorText}>{errorMessage}</Text>
            </View>
          ) : null}

          {/* Video Call for This Event */}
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
              VIDEO CALL FOR THIS EVENT
            </Text>

            <Pressable
              testID="video-preset-option-none"
              accessibilityRole="button"
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                onSelectVideo({ mode: "none" });
                onClose();
              }}
              style={[
                styles.optionRow,
                {
                  backgroundColor:
                    activeSelection.mode === "none"
                      ? theme.canvas.selectedRowBg
                      : theme.canvas.subtleBg,
                  borderColor:
                    activeSelection.mode === "none"
                      ? theme.canvas.selectedRowBorder
                      : theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.optionTitle,
                  {
                    color:
                      activeSelection.mode === "none"
                        ? theme.canvas.selectedRowInk
                        : theme.canvas.panelInk,
                  },
                ]}
              >
                No video call
              </Text>
              {activeSelection.mode === "none" ? (
                <Text
                  style={[
                    styles.checkText,
                    { color: theme.canvas.selectedRowInk },
                  ]}
                >
                  ✓
                </Text>
              ) : null}
            </Pressable>

            <View style={styles.providerRowWrap}>
              <Pressable
                testID="video-preset-option-meet"
                accessibilityRole="button"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  onSelectVideo({ mode: "google_meet" });
                  onClose();
                }}
                style={[
                  styles.optionRow,
                  styles.flexOne,
                  {
                    backgroundColor:
                      activeSelection.mode === "google_meet"
                        ? theme.palette.slot.fill
                        : theme.canvas.subtleBg,
                    borderColor:
                      activeSelection.mode === "google_meet"
                        ? theme.palette.slot.border
                        : theme.canvas.subtleBorder,
                  },
                ]}
              >
                <View style={styles.flexOne}>
                  <Text
                    style={[
                      styles.optionTitle,
                      {
                        color:
                          activeSelection.mode === "google_meet"
                            ? theme.palette.slot.ink
                            : theme.canvas.panelInk,
                      },
                    ]}
                  >
                    Google Meet
                  </Text>
                  <Text
                    style={[
                      styles.optionSub,
                      {
                        color:
                          activeSelection.mode === "google_meet"
                            ? theme.palette.slot.ink
                            : theme.canvas.panelMuted,
                      },
                    ]}
                  >
                    Auto-generates a unique Meet room
                  </Text>
                </View>
                {activeSelection.mode === "google_meet" ? (
                  <Text style={[styles.checkText, { color: theme.palette.slot.ink }]}>
                    ✓
                  </Text>
                ) : null}
              </Pressable>

              <Pressable
                testID="video-default-meet-btn"
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  void runPersist("pref-meet", {
                    ...videoPrefs,
                    preferredProvider: "google_meet",
                  });
                }}
                style={[
                  styles.defaultBadgeBtn,
                  {
                    backgroundColor:
                      videoPrefs.preferredProvider === "google_meet"
                        ? theme.canvas.selectedRowBg
                        : theme.canvas.subtleBg,
                    borderColor:
                      videoPrefs.preferredProvider === "google_meet"
                        ? theme.canvas.selectedRowBorder
                        : theme.canvas.subtleBorder,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.defaultBadgeText,
                    {
                      color:
                        videoPrefs.preferredProvider === "google_meet"
                          ? theme.canvas.selectedRowInk
                          : theme.canvas.panelMuted,
                    },
                  ]}
                >
                  {videoPrefs.preferredProvider === "google_meet"
                    ? "Default"
                    : "Set default"}
                </Text>
              </Pressable>
            </View>

            {videoPrefs.presets.map((preset) => {
              const selected =
                activeSelection.mode === "custom_url" &&
                activeSelection.url === preset.url;
              const isDefault =
                videoPrefs.preferredProvider === `preset:${preset.id}`;

              return (
                <View key={preset.id} style={styles.providerRowWrap}>
                  <Pressable
                    testID={`video-saved-preset-${preset.id}`}
                    accessibilityRole="button"
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      onSelectVideo({
                        mode: "custom_url",
                        url: preset.url,
                        label: preset.label,
                      });
                      onClose();
                    }}
                    style={[
                      styles.optionRow,
                      styles.flexOne,
                      {
                        backgroundColor: selected
                          ? theme.palette.slot.fill
                          : theme.canvas.subtleBg,
                        borderColor: selected
                          ? theme.palette.slot.border
                          : theme.canvas.subtleBorder,
                      },
                    ]}
                  >
                    <View style={styles.flexOne}>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.optionTitle,
                          {
                            color: selected
                              ? theme.palette.slot.ink
                              : theme.canvas.panelInk,
                          },
                        ]}
                      >
                        {preset.label} · {preset.provider}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.optionSub,
                          {
                            color: selected
                              ? theme.palette.slot.ink
                              : theme.canvas.panelMuted,
                            fontFamily: theme.typography.monoFontFamily,
                          },
                        ]}
                      >
                        {preset.url.replace(/^https:\/\//i, "")}
                      </Text>
                    </View>
                    {selected ? (
                      <Text
                        style={[styles.checkText, { color: theme.palette.slot.ink }]}
                      >
                        ✓
                      </Text>
                    ) : null}
                  </Pressable>

                  <Pressable
                    testID={`video-default-preset-${preset.id}`}
                    accessibilityRole="button"
                    disabled={busyKey !== null}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      void runPersist(`pref-${preset.id}`, {
                        ...videoPrefs,
                        preferredProvider: `preset:${preset.id}`,
                      });
                    }}
                    style={[
                      styles.defaultBadgeBtn,
                      {
                        backgroundColor: isDefault
                          ? theme.canvas.selectedRowBg
                          : theme.canvas.subtleBg,
                        borderColor: isDefault
                          ? theme.canvas.selectedRowBorder
                          : theme.canvas.subtleBorder,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.defaultBadgeText,
                        {
                          color: isDefault
                            ? theme.canvas.selectedRowInk
                            : theme.canvas.panelMuted,
                        },
                      ]}
                    >
                      {isDefault ? "Default" : "Set default"}
                    </Text>
                  </Pressable>

                  <Pressable
                    testID={`video-remove-preset-${preset.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${preset.label}`}
                    disabled={busyKey !== null}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      void runPersist(
                        `rm-${preset.id}`,
                        removeVideoCallPreset(videoPrefs, preset.id),
                      );
                    }}
                    style={[
                      styles.removeBtn,
                      {
                        backgroundColor: theme.canvas.subtleBg,
                        borderColor: theme.canvas.subtleBorder,
                      },
                    ]}
                  >
                    <Text style={[styles.removeBtnText, { color: theme.canvas.panelMuted }]}>
                      ×
                    </Text>
                  </Pressable>
                </View>
              );
            })}
          </View>

          {/* Add / Use Custom Zoom, Teams, Webex or Personal Room URL */}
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
              <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
                CUSTOM ROOM LINK (UP TO 10 SAVED PRESETS)
              </Text>
              {normalizeHttpsConferenceUrl(customUrl) ? (
                <Text style={[styles.detectedProvider, { color: theme.canvas.panelInk }]}>
                  {detectConferenceProvider(customUrl)}
                </Text>
              ) : null}
            </View>

            <TextInput
              testID="video-custom-url-input"
              value={customUrl}
              onChangeText={(txt) => {
                setCustomUrl(txt);
                if (errorMessage) setErrorMessage(null);
              }}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              placeholder="https://zoom.us/j/... or Teams / Webex URL"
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

            <TextInput
              testID="video-custom-label-input"
              value={customLabel}
              maxLength={48}
              onChangeText={setCustomLabel}
              placeholder="Room label (optional, e.g. Personal Zoom)"
              placeholderTextColor={theme.canvas.inputPlaceholder}
              style={[
                styles.input,
                {
                  backgroundColor: theme.canvas.inputBg,
                  color: theme.canvas.inputInk,
                  borderColor: theme.canvas.inputBorder,
                  fontFamily: theme.typography.bodyFontFamily,
                },
              ]}
            />

            <View style={styles.customActionsRow}>
              <Pressable
                testID="video-use-custom-link-btn"
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={() => {
                  void handleApplyCustomUrl(false);
                }}
                style={[
                  styles.secondaryActionBtn,
                  {
                    backgroundColor: theme.canvas.subtleBg,
                    borderColor: theme.canvas.subtleBorder,
                  },
                ]}
              >
                <Text style={[styles.secondaryActionText, { color: theme.canvas.panelInk }]}>
                  Use for This Event
                </Text>
              </Pressable>

              <Pressable
                testID="video-save-room-preset-btn"
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={() => {
                  void handleApplyCustomUrl(true);
                }}
                style={[
                  styles.primaryActionBtn,
                  { backgroundColor: theme.canvas.ctaBg },
                ]}
              >
                {busyKey === "save-preset" ? (
                  <ActivityIndicator size="small" color={theme.canvas.ctaInk} />
                ) : (
                  <Text style={[styles.primaryActionText, { color: theme.canvas.ctaInk }]}>
                    Save Room Preset
                  </Text>
                )}
              </Pressable>
            </View>
          </View>

          {/* Default Auto-Add Policy */}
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
              DEFAULT AUTO-ADD VIDEO CALL POLICY
            </Text>

            {AUTO_POLICIES.map((opt) => {
              const active = videoPrefs.autoAddPolicy === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  testID={`video-auto-policy-${opt.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  disabled={busyKey !== null}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    void runPersist(`policy-${opt.id}`, {
                      ...videoPrefs,
                      autoAddPolicy: opt.id,
                    });
                  }}
                  style={[
                    styles.optionRow,
                    {
                      backgroundColor: active
                        ? theme.canvas.selectedRowBg
                        : theme.canvas.subtleBg,
                      borderColor: active
                        ? theme.canvas.selectedRowBorder
                        : theme.canvas.subtleBorder,
                    },
                  ]}
                >
                  <View style={styles.flexOne}>
                    <Text
                      style={[
                        styles.optionTitle,
                        {
                          color: active
                            ? theme.canvas.selectedRowInk
                            : theme.canvas.panelInk,
                        },
                      ]}
                    >
                      {opt.label}
                    </Text>
                    <Text
                      style={[
                        styles.optionSub,
                        {
                          color: active
                            ? theme.canvas.selectedRowInk
                            : theme.canvas.panelMuted,
                        },
                      ]}
                    >
                      {opt.hint}
                    </Text>
                  </View>
                  {active ? (
                    <Text
                      style={[
                        styles.checkText,
                        { color: theme.canvas.selectedRowInk },
                      ]}
                    >
                      ✓
                    </Text>
                  ) : null}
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
  headerTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  headerSub: {
    fontSize: 11.5,
    marginTop: 2,
  },
  doneBtn: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 13,
    paddingVertical: 6,
  },
  doneBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  content: {
    padding: 16,
    gap: 14,
    paddingBottom: 36,
  },
  errorBanner: {
    backgroundColor: "rgba(225, 29, 72, 0.16)",
    borderColor: "rgba(244, 63, 94, 0.55)",
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
  },
  errorText: {
    color: "#FDA4AF",
    fontSize: 12,
    fontWeight: "600",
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
    gap: 8,
  },
  eyebrow: {
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 0.7,
  },
  detectedProvider: {
    fontSize: 11,
    fontWeight: "700",
  },
  providerRowWrap: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: 6,
  },
  optionRow: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  optionTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  optionSub: {
    fontSize: 10.5,
    marginTop: 2,
  },
  checkText: {
    fontSize: 13,
    fontWeight: "800",
  },
  defaultBadgeBtn: {
    borderRadius: 9,
    borderWidth: 1,
    paddingHorizontal: 9,
    justifyContent: "center",
    alignItems: "center",
  },
  defaultBadgeText: {
    fontSize: 10.5,
    fontWeight: "700",
  },
  removeBtn: {
    borderRadius: 9,
    borderWidth: 1,
    width: 32,
    justifyContent: "center",
    alignItems: "center",
  },
  removeBtnText: {
    fontSize: 16,
    fontWeight: "700",
  },
  input: {
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 11,
    paddingVertical: 9,
    fontSize: 12.5,
  },
  customActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  secondaryActionBtn: {
    flex: 1,
    borderRadius: 9,
    borderWidth: 1,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryActionText: {
    fontSize: 12,
    fontWeight: "700",
  },
  primaryActionBtn: {
    flex: 1,
    borderRadius: 9,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 38,
  },
  primaryActionText: {
    fontSize: 12,
    fontWeight: "700",
  },
});
