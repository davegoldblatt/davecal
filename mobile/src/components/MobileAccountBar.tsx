import React, { useMemo } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import {
  isAccountVisible,
  resolveSoloAccountId,
  sortAccountsDeterministically,
} from "@/client/accounts/visibility";
import { buildAccountColorMap } from "@/client/theme/variants";
import type { AccountRecord } from "@/types/calendar";
import {
  type NativeThemeEdition,
  resolveNativeAccountChord,
  resolveNativeAccountIndicator,
} from "../theme/nativeTheme";

export interface MobileAccountBarProps {
  theme: NativeThemeEdition;
  accounts: readonly AccountRecord[];
  soloAccountId: string | null;
  recoveryBannerMessage: string | null;
  onToggleAccount: (accountId: string) => void;
  onSoloAccount: (accountId: string) => void;
  onShowAllAccounts: () => void;
  onOpenAccountSettings: (account: AccountRecord) => void;
  onAddAccount: () => void;
  onReconnectAccount: (account: AccountRecord) => void;
  onOpenConnectionSettings: () => void;
}

export function MobileAccountBar({
  theme,
  accounts,
  soloAccountId,
  recoveryBannerMessage,
  onToggleAccount,
  onSoloAccount,
  onShowAllAccounts,
  onOpenAccountSettings,
  onAddAccount,
  onReconnectAccount,
  onOpenConnectionSettings,
}: MobileAccountBarProps) {
  const orderedAccounts = useMemo(
    () => sortAccountsDeterministically(accounts),
    [accounts],
  );
  const effectiveSoloId = useMemo(
    () => resolveSoloAccountId(orderedAccounts, soloAccountId),
    [orderedAccounts, soloAccountId],
  );
  const accountColorById = useMemo(
    () => buildAccountColorMap(orderedAccounts),
    [orderedAccounts],
  );

  const allAccountsActive =
    effectiveSoloId === null &&
    orderedAccounts.length > 0 &&
    orderedAccounts.every((a) => a.enabled);

  const erroredAccounts = useMemo(
    () => orderedAccounts.filter((a) => Boolean(a.syncError && a.syncError.trim())),
    [orderedAccounts],
  );

  return (
    <View
      style={[
        styles.root,
        {
          backgroundColor: theme.canvas.accountBarBg,
          borderBottomColor: theme.canvas.headerBorder,
        },
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.strip}
      >
        {orderedAccounts.length > 0 ? (
          <Pressable
            testID="account-bar-show-all-btn"
            accessibilityRole="button"
            accessibilityState={{ selected: allAccountsActive }}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              onShowAllAccounts();
            }}
            style={[
              styles.allPill,
              {
                backgroundColor: allAccountsActive
                  ? theme.canvas.activeTabBg
                  : theme.canvas.accountControlBg,
                borderColor: allAccountsActive
                  ? theme.canvas.focusRing
                  : theme.canvas.accountControlBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.allPillText,
                {
                  color: allAccountsActive
                    ? theme.canvas.activeTabInk
                    : theme.canvas.accountBarInk,
                  fontFamily: theme.typography.bodyFontFamily,
                },
              ]}
            >
              All
            </Text>
          </Pressable>
        ) : null}

        {orderedAccounts.map((account) => {
          const visible = isAccountVisible(account, effectiveSoloId);
          const isSoloed = effectiveSoloId === account.id;
          const chord = resolveNativeAccountChord(theme, {
            accountId: account.id,
            accountColorById,
            fallbackColorHex: account.colorHex,
          });
          const indicator = resolveNativeAccountIndicator(
            theme,
            account.colorHex,
            theme.canvas.accountBarBg,
          );
          const hasError = Boolean(account.syncError && account.syncError.trim());
          const label = account.shortLabel || account.displayName || account.email;

          return (
            <View
              key={account.id}
              style={[
                styles.accountCompoundPill,
                {
                  backgroundColor: visible
                    ? chord.fill
                    : theme.canvas.accountControlBg,
                  borderColor: hasError
                    ? "rgba(244, 63, 94, 0.72)"
                    : isSoloed
                      ? indicator.ringColor
                      : visible
                        ? chord.perimeter
                        : theme.canvas.accountControlBorder,
                  borderWidth: isSoloed ? 1.5 : 1,
                  opacity: visible ? 1 : 0.56,
                },
              ]}
            >
              <Pressable
                testID={`account-pill-${account.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: visible }}
                accessibilityLabel={`${label}${isSoloed ? ", solo active" : ""}`}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  onToggleAccount(account.id);
                }}
                onLongPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
                  onSoloAccount(account.id);
                }}
                delayLongPress={260}
                style={styles.accountMainTap}
              >
                <View
                  style={[
                    styles.accountDot,
                    {
                      backgroundColor: visible ? indicator.coreBg : "transparent",
                      borderColor: indicator.ringColor,
                    },
                  ]}
                />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.accountLabel,
                    {
                      color: visible ? chord.ink : theme.canvas.accountBarMuted,
                      fontFamily: theme.typography.bodyFontFamily,
                    },
                  ]}
                >
                  {label}
                </Text>
                {isSoloed ? (
                  <View
                    style={[
                      styles.soloBadge,
                      {
                        backgroundColor: indicator.badgeBg,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.soloBadgeText,
                        {
                          color: indicator.badgeInk,
                          fontFamily: theme.typography.monoFontFamily,
                        },
                      ]}
                    >
                      SOLO
                    </Text>
                  </View>
                ) : null}
                {hasError ? <View style={styles.errorDot} /> : null}
              </Pressable>

              <Pressable
                testID={`account-solo-btn-${account.id}`}
                accessibilityRole="button"
                accessibilityLabel={`Solo ${label}`}
                hitSlop={4}
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  onSoloAccount(account.id);
                }}
                style={[
                  styles.soloTrigger,
                  {
                    borderLeftColor: visible
                      ? chord.perimeter
                      : theme.canvas.accountControlBorder,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.soloTriggerText,
                    {
                      color: isSoloed
                        ? chord.ink
                        : visible
                          ? chord.metaInk
                          : theme.canvas.accountBarMuted,
                      fontFamily: theme.typography.monoFontFamily,
                    },
                  ]}
                >
                  S
                </Text>
              </Pressable>

              <Pressable
                testID={`account-settings-btn-${account.id}`}
                accessibilityRole="button"
                accessibilityLabel={`Settings for ${label}`}
                hitSlop={4}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  onOpenAccountSettings(account);
                }}
                style={[
                  styles.chevronTrigger,
                  {
                    borderLeftColor: visible
                      ? chord.perimeter
                      : theme.canvas.accountControlBorder,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.chevronText,
                    {
                      color: visible ? chord.metaInk : theme.canvas.accountBarMuted,
                    },
                  ]}
                >
                  ▾
                </Text>
              </Pressable>
            </View>
          );
        })}

        <Pressable
          testID="account-bar-add-btn"
          accessibilityRole="button"
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {});
            onAddAccount();
          }}
          style={[
            styles.addPill,
            {
              backgroundColor: theme.canvas.accountControlBg,
              borderColor: theme.canvas.accountControlBorder,
            },
          ]}
        >
          <Text
            style={[
              styles.addPillText,
              {
                color: theme.canvas.accountBarInk,
                fontFamily: theme.typography.bodyFontFamily,
              },
            ]}
          >
            + Account
          </Text>
        </Pressable>
      </ScrollView>

      {/* 1-Tap Expired Account / Credential Reconnect Banner */}
      {erroredAccounts.length > 0 || recoveryBannerMessage ? (
        <View
          testID="credential-recovery-banner"
          style={styles.reconnectBanner}
        >
          <View style={styles.reconnectCopyCol}>
            <Text style={styles.reconnectTitle}>
              {erroredAccounts.length === 1
                ? `SYNC PAUSED · ${erroredAccounts[0].shortLabel || erroredAccounts[0].email}`
                : erroredAccounts.length > 1
                  ? `SYNC PAUSED · ${erroredAccounts.length} ACCOUNTS`
                  : "CREDENTIAL ATTENTION REQUIRED"}
            </Text>
            <Text numberOfLines={2} style={styles.reconnectBody}>
              {erroredAccounts.length === 1
                ? erroredAccounts[0].syncError
                : recoveryBannerMessage ?? "Reconnect expired Google account credentials to resume."}
            </Text>
          </View>

          <View style={styles.reconnectActionsWrap}>
            {erroredAccounts.length > 0 ? (
              erroredAccounts.map((acct) => (
                <Pressable
                  key={acct.id}
                  testID={`banner-reconnect-${acct.id}`}
                  accessibilityRole="button"
                  onPress={() => onReconnectAccount(acct)}
                  style={styles.reconnectBtn}
                >
                  <Text style={styles.reconnectBtnText}>
                    Reconnect {acct.shortLabel || acct.email.split("@")[0]}
                  </Text>
                </Pressable>
              ))
            ) : (
              <Pressable
                testID="banner-open-settings-btn"
                accessibilityRole="button"
                onPress={onOpenConnectionSettings}
                style={styles.reconnectBtn}
              >
                <Text style={styles.reconnectBtnText}>Settings</Text>
              </Pressable>
            )}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
    gap: 6,
  },
  strip: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    gap: 7,
  },
  allPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
  },
  allPillText: {
    fontSize: 11,
    fontWeight: "700",
  },
  accountCompoundPill: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 8,
    overflow: "hidden",
  },
  accountMainTap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 5,
    maxWidth: 150,
  },
  accountDot: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
    borderWidth: 1.5,
  },
  accountLabel: {
    fontSize: 11,
    fontWeight: "700",
    flexShrink: 1,
  },
  soloBadge: {
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  soloBadgeText: {
    fontSize: 8.5,
    fontWeight: "800",
    letterSpacing: 0.4,
  },
  errorDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: "#FB7185",
  },
  soloTrigger: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 6,
    paddingVertical: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  soloTriggerText: {
    fontSize: 10,
    fontWeight: "800",
  },
  chevronTrigger: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 6,
    paddingVertical: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  chevronText: {
    fontSize: 10,
    fontWeight: "700",
  },
  addPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
  },
  addPillText: {
    fontSize: 11,
    fontWeight: "700",
  },
  reconnectBanner: {
    marginHorizontal: 12,
    backgroundColor: "rgba(225, 29, 72, 0.16)",
    borderColor: "rgba(244, 63, 94, 0.55)",
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  reconnectCopyCol: {
    flex: 1,
    gap: 2,
  },
  reconnectTitle: {
    color: "#FDA4AF",
    fontSize: 9.5,
    fontWeight: "800",
    letterSpacing: 0.6,
  },
  reconnectBody: {
    color: "#FFE4E6",
    fontSize: 11,
    lineHeight: 14,
  },
  reconnectActionsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
  },
  reconnectBtn: {
    backgroundColor: "#E11D48",
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 6,
  },
  reconnectBtnText: {
    color: "#FFFFFF",
    fontSize: 11,
    fontWeight: "700",
  },
});
