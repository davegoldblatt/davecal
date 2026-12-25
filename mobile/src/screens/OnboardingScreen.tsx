import React, { useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import type { NativeThemeEdition } from "../theme/nativeTheme";

export interface OnboardingScreenProps {
  theme: NativeThemeEdition;
  bundleIdentifier: string;
  bundledClientId: string | null;
  savedClientId: string | null;
  bottomInset: number;
  onConnectStandalone: (params: {
    overrideClientId: string | null;
    useBundledClient: boolean;
  }) => Promise<void>;
  onConnectCloud: (serverUrl: string, ownerSecret: string) => Promise<void>;
}

export function OnboardingScreen({
  theme,
  bundleIdentifier,
  bundledClientId,
  savedClientId,
  bottomInset,
  onConnectStandalone,
  onConnectCloud,
}: OnboardingScreenProps) {
  const [selectedTab, setSelectedTab] = useState<"standalone" | "cloud">("standalone");
  const [customClientId, setCustomClientId] = useState(savedClientId ?? "");
  const [showCustomClientOverride, setShowCustomClientOverride] = useState(
    Boolean(savedClientId) || !bundledClientId,
  );
  const [cloudUrl, setCloudUrl] = useState("");
  const [ownerSecret, setOwnerSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedBundleId, setCopiedBundleId] = useState(false);

  const handleCopyBundleId = async () => {
    try {
      await Clipboard.setStringAsync(bundleIdentifier);
      setCopiedBundleId(true);
      setTimeout(() => setCopiedBundleId(false), 2000);
    } catch {
      // Ignore clipboard unavailability on headless simulator.
    }
  };

  const handleStandaloneSubmit = async () => {
    setErrorMessage(null);
    setBusy(true);
    try {
      const useBundledClient = Boolean(bundledClientId) && !showCustomClientOverride;
      const overrideClientId = useBundledClient ? null : customClientId.trim() || null;
      await onConnectStandalone({ overrideClientId, useBundledClient });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed connecting Google account.");
    } finally {
      setBusy(false);
    }
  };

  const handleCloudSubmit = async () => {
    setErrorMessage(null);
    setBusy(true);
    try {
      await onConnectCloud(cloudUrl, ownerSecret);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed connecting Cloud server.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView
      testID="davecal-onboarding-screen"
      style={styles.scroll}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[
        styles.container,
        { paddingBottom: Math.max(bottomInset, 16) + 24 },
      ]}
    >
      <View
        style={[
          styles.card,
          {
            backgroundColor: theme.canvas.panelBg,
            borderColor: theme.canvas.panelBorder,
          },
        ]}
      >
        <Text
          style={[
            styles.eyebrow,
            {
              color: theme.canvas.panelMuted,
              fontFamily: theme.typography.monoFontFamily,
            },
          ]}
        >
          DUAL-MODE CONNECTION SETUP
        </Text>
        <Text
          style={[
            styles.title,
            {
              color: theme.canvas.panelInk,
              fontFamily: theme.typography.bodyFontFamily,
            },
          ]}
        >
          Choose how davecal connects
        </Text>
        <Text
          style={[
            styles.subtitle,
            {
              color: theme.canvas.panelMuted,
              fontFamily: theme.typography.bodyFontFamily,
            },
          ]}
        >
          Connect directly to Google on-device via OAuth 2.0 + PKCE, or pair with your self-hosted
          davecal Cloud server.
        </Text>

        {/* Mode Tabs */}
        <View
          style={[
            styles.tabRow,
            {
              backgroundColor: theme.canvas.subtleBg,
              borderColor: theme.canvas.subtleBorder,
            },
          ]}
        >
          <Pressable
            testID="onboarding-tab-standalone"
            accessibilityRole="button"
            disabled={busy}
            onPress={() => {
              setSelectedTab("standalone");
              setErrorMessage(null);
            }}
            style={[
              styles.tabButton,
              selectedTab === "standalone" && {
                backgroundColor: theme.canvas.activeTabBg,
              },
            ]}
          >
            <Text
              style={[
                styles.tabLabel,
                {
                  color:
                    selectedTab === "standalone"
                      ? theme.canvas.activeTabInk
                      : theme.canvas.panelMuted,
                  fontFamily: theme.typography.bodyFontFamily,
                },
              ]}
            >
              On-Device PKCE
            </Text>
          </Pressable>

          <Pressable
            testID="onboarding-tab-cloud"
            accessibilityRole="button"
            disabled={busy}
            onPress={() => {
              setSelectedTab("cloud");
              setErrorMessage(null);
            }}
            style={[
              styles.tabButton,
              selectedTab === "cloud" && {
                backgroundColor: theme.canvas.activeTabBg,
              },
            ]}
          >
            <Text
              style={[
                styles.tabLabel,
                {
                  color:
                    selectedTab === "cloud"
                      ? theme.canvas.activeTabInk
                      : theme.canvas.panelMuted,
                  fontFamily: theme.typography.bodyFontFamily,
                },
              ]}
            >
              Self-Hosted Cloud
            </Text>
          </Pressable>
        </View>

        {selectedTab === "standalone" ? (
          <View style={styles.section}>
            <View
              style={[
                styles.infoBox,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                },
              ]}
            >
              <View style={styles.bundleRow}>
                <View style={styles.bundleTextCol}>
                  <Text style={[styles.fieldLabel, { color: theme.canvas.panelMuted }]}>
                    iOS BUNDLE ID (FOR GOOGLE CLOUD CONSOLE)
                  </Text>
                  <Text
                    style={[
                      styles.monoValue,
                      {
                        color: theme.canvas.panelInk,
                        fontFamily: theme.typography.monoFontFamily,
                      },
                    ]}
                  >
                    {bundleIdentifier}
                  </Text>
                </View>
                <Pressable
                  testID="copy-bundle-id-btn"
                  accessibilityRole="button"
                  onPress={handleCopyBundleId}
                  style={[
                    styles.smallPill,
                    {
                      backgroundColor: theme.canvas.headerControlBg,
                      borderColor: theme.canvas.headerControlBorder,
                    },
                  ]}
                >
                  <Text style={[styles.smallPillText, { color: theme.canvas.headerInk }]}>
                    {copiedBundleId ? "Copied" : "Copy"}
                  </Text>
                </Pressable>
              </View>
              <Text style={[styles.helperNote, { color: theme.canvas.panelMuted }]}>
                Create an iOS OAuth Client ID (never Web/Desktop — no client_secret is used). If
                your Google OAuth Consent Screen is in Testing mode, refresh tokens expire every 7
                days until published to In production.
              </Text>
            </View>

            {bundledClientId && !showCustomClientOverride ? (
              <View style={styles.bundledRow}>
                <Text style={[styles.helperNote, { color: theme.canvas.panelInk }]}>
                  Bundled iOS Google Client ID detected.
                </Text>
                <Pressable
                  onPress={() => setShowCustomClientOverride(true)}
                  accessibilityRole="button"
                >
                  <Text style={[styles.linkText, { color: theme.canvas.ctaBg }]}>
                    Use custom BYO Client ID instead
                  </Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.canvas.panelMuted }]}>
                  GOOGLE iOS OAUTH CLIENT ID
                </Text>
                <TextInput
                  testID="standalone-client-id-input"
                  value={customClientId}
                  onChangeText={setCustomClientId}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!busy}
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
                {bundledClientId ? (
                  <Pressable
                    onPress={() => {
                      setCustomClientId("");
                      setShowCustomClientOverride(false);
                    }}
                    accessibilityRole="button"
                  >
                    <Text style={[styles.linkText, { color: theme.canvas.panelMuted }]}>
                      Revert to bundled iOS Client ID
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            )}

            {errorMessage ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{errorMessage}</Text>
              </View>
            ) : null}

            <Pressable
              testID="connect-standalone-google-btn"
              accessibilityRole="button"
              disabled={busy}
              onPress={handleStandaloneSubmit}
              style={[
                styles.primaryButton,
                {
                  backgroundColor: theme.canvas.ctaBg,
                  opacity: busy ? 0.7 : 1,
                },
              ]}
            >
              {busy ? (
                <ActivityIndicator color={theme.canvas.ctaInk} />
              ) : (
                <Text style={[styles.primaryButtonText, { color: theme.canvas.ctaInk }]}>
                  Connect Google Account (PKCE)
                </Text>
              )}
            </Pressable>
          </View>
        ) : (
          <View style={styles.section}>
            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: theme.canvas.panelMuted }]}>
                CANONICAL SERVER ORIGIN
              </Text>
              <TextInput
                testID="cloud-origin-input"
                value={cloudUrl}
                onChangeText={(nextUrl) => {
                  setCloudUrl(nextUrl);
                  if (ownerSecret.length > 0) {
                    setOwnerSecret("");
                  }
                }}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                editable={!busy}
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
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: theme.canvas.panelMuted }]}>
                OWNER SECRET (STORED IN iOS KEYCHAIN ONLY)
              </Text>
              <TextInput
                testID="cloud-owner-secret-input"
                value={ownerSecret}
                onChangeText={setOwnerSecret}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                editable={!busy}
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

            {errorMessage ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{errorMessage}</Text>
              </View>
            ) : null}

            <Pressable
              testID="connect-cloud-server-btn"
              accessibilityRole="button"
              disabled={busy}
              onPress={handleCloudSubmit}
              style={[
                styles.primaryButton,
                {
                  backgroundColor: theme.canvas.ctaBg,
                  opacity: busy ? 0.7 : 1,
                },
              ]}
            >
              {busy ? (
                <ActivityIndicator color={theme.canvas.ctaInk} />
              ) : (
                <Text style={[styles.primaryButtonText, { color: theme.canvas.ctaInk }]}>
                  Verify & Connect Cloud Server
                </Text>
              )}
            </Pressable>
          </View>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  container: {
    padding: 16,
    gap: 14,
  },
  card: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  eyebrow: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.9,
  },
  title: {
    fontSize: 20,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 19,
  },
  tabRow: {
    flexDirection: "row",
    borderRadius: 10,
    borderWidth: 1,
    padding: 3,
    gap: 4,
  },
  tabButton: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 8,
    alignItems: "center",
  },
  tabLabel: {
    fontSize: 13,
    fontWeight: "700",
  },
  section: {
    gap: 12,
    marginTop: 2,
  },
  infoBox: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  bundleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  bundleTextCol: {
    flex: 1,
    gap: 2,
  },
  monoValue: {
    fontSize: 12,
    fontWeight: "600",
  },
  smallPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  smallPillText: {
    fontSize: 11,
    fontWeight: "700",
  },
  helperNote: {
    fontSize: 12,
    lineHeight: 17,
  },
  bundledRow: {
    gap: 4,
  },
  linkText: {
    fontSize: 12,
    fontWeight: "600",
  },
  fieldGroup: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.7,
  },
  input: {
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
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
    lineHeight: 17,
    fontWeight: "600",
  },
  primaryButton: {
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
  },
  primaryButtonText: {
    fontSize: 14,
    fontWeight: "700",
  },
});
