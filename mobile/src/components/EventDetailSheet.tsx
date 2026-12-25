import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { computeEventMergeKey } from "@/client/accounts/mergeEvents";
import {
  detectConferenceProvider,
  formatEventTimeRange,
  normalizeHexColor,
  sanitizeExternalUrl,
  tokenizeSafeDescription,
} from "@/client/layout/safeLinks";
import type { VideoCallPreferences } from "@/client/video/videoCallPreferences";
import {
  getParticipationKey,
  resolveActiveParticipation,
} from "@/client/workspace/participations";
import {
  createEditFormState,
  type EditEventFormState,
  resolveSingleRsvpParticipantIndex,
} from "@/client/workspace/workspaceHelpers";
import type {
  AccountRecord,
  AttendeeRecord,
  CalendarEventRecord,
  MergedAccountParticipation,
  MergedCalendarEvent,
  ResponseStatus,
  SubCalendarRecord,
  UpdateEventRequest,
} from "@/types/calendar";
import {
  didLoseCachedEventVisibility,
  getCalendarAccessCapabilities,
} from "../engine/permissions";
import {
  computeAttendeeRsvpBreakdown,
  formatRsvpStatusLabel,
  getAttendeeGlyph,
  type MobileRsvpChoice,
} from "../state/sheetHelpers";
import {
  type NativeThemeEdition,
  resolveNativeAccountChord,
  resolveNativeAccountIndicator,
} from "../theme/nativeTheme";
import { EventEditSheetContent } from "./EventEditSheet";

export { computeAttendeeRsvpBreakdown, type MobileRsvpChoice };

export interface EventDetailExternalIntentSignal {
  readonly seq: number;
  readonly kind: "edit" | "arm-delete";
}

export interface EventDetailSheetContentProps {
  theme: NativeThemeEdition;
  event: MergedCalendarEvent;
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  events: readonly CalendarEventRecord[];
  accountColorById?: ReadonlyMap<string, string>;
  timeZone: string;
  selectedParticipationKey: string | null;
  isExplicitParticipationPin: boolean;
  armDeleteSignal?: number;
  onSelectParticipation: (key: string, isExplicit: boolean) => void;
  onOpenEdit: (
    participation: MergedAccountParticipation,
    rawRecord: CalendarEventRecord,
  ) => void;
  onRsvp: (
    participation: MergedAccountParticipation,
    choice: MobileRsvpChoice,
  ) => Promise<void>;
  onDelete: (
    participation: MergedAccountParticipation,
    options: {
      scope: "single" | "following";
      expectedEtag: string | null;
      expectedChangeSeq: string;
    },
  ) => Promise<void>;
  onClose: () => void;
  onFeedback?: (message: string, isError?: boolean) => void;
  onSheetReady?: (metrics: { width: number; height: number }) => void;
}

export function EventDetailSheetContent({
  theme,
  event,
  accounts,
  calendars,
  events,
  accountColorById,
  timeZone,
  selectedParticipationKey,
  isExplicitParticipationPin,
  armDeleteSignal,
  onSelectParticipation,
  onOpenEdit,
  onRsvp,
  onDelete,
  onClose,
  onFeedback,
  onSheetReady,
}: EventDetailSheetContentProps) {
  const [showAllAttendees, setShowAllAttendees] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [deleteConfirmBaseline, setDeleteConfirmBaseline] = useState<{
    participationKey: string;
    etag: string | null;
    changeSeq: string;
    isRecurring: boolean;
  } | null>(null);

  useEffect(() => {
    setShowAllAttendees(false);
    setCopiedLink(false);
    setBusyAction(null);
    setErrorMessage(null);
    setDeleteConfirmBaseline(null);
  }, [event.mergeKey]);

  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );
  const calendarById = useMemo(
    () => new Map(calendars.map((c) => [c.id, c])),
    [calendars],
  );
  const eventById = useMemo(
    () => new Map(events.map((e) => [e.id, e])),
    [events],
  );

  // Fail closed (`null`) whenever an explicitly pinned copy disappeared on background sync!
  const effectiveLookupKey = isExplicitParticipationPin
    ? selectedParticipationKey
    : null;
  const activeParticipation = useMemo(
    () => resolveActiveParticipation(event, effectiveLookupKey),
    [effectiveLookupKey, event],
  );
  const activeParticipationKey = activeParticipation
    ? getParticipationKey(activeParticipation)
    : null;
  const isPinnedCopyStale =
    isExplicitParticipationPin &&
    selectedParticipationKey !== null &&
    activeParticipation === null;

  // Reset pending delete confirmation if the active participation changes.
  useEffect(() => {
    if (
      deleteConfirmBaseline &&
      deleteConfirmBaseline.participationKey !== activeParticipationKey
    ) {
      setDeleteConfirmBaseline(null);
    }
  }, [activeParticipationKey, deleteConfirmBaseline]);

  // Selected raw record is the sole authority for sensitive detail rendering (never cross-account merged fields!).
  const activeRecord = activeParticipation
    ? (eventById.get(activeParticipation.eventId) ?? null)
    : null;
  const activeAccount = activeParticipation
    ? (accountById.get(activeParticipation.accountId) ?? null)
    : null;
  const activeCalendar = activeParticipation
    ? (calendarById.get(activeParticipation.subCalendarId) ?? null)
    : null;

  const liveAccessRole =
    activeCalendar?.accessRole ?? activeParticipation?.accessRole ?? "none";
  const accessCaps = getCalendarAccessCapabilities(liveAccessRole);
  const isOptimisticPending = Boolean(
    activeParticipation?.eventId.startsWith("optimistic-"),
  );
  const isAccountEnabled = Boolean(activeAccount?.enabled);

  const canModifySelectedCopy =
    Boolean(activeParticipation) &&
    Boolean(activeRecord) &&
    !isOptimisticPending &&
    isAccountEnabled &&
    accessCaps.canWriteOrdinary;

  const canRsvpSelectedCopy =
    canModifySelectedCopy &&
    Boolean(activeAccount) &&
    Boolean(activeRecord) &&
    resolveSingleRsvpParticipantIndex(
      activeRecord!.attendees,
      activeAccount!.email,
      activeCalendar?.googleCalendarId,
    ) !== -1;

  // Display fields strictly from `activeRecord` when selected; hide details when a pinned copy vanished.
  const displayTitle = isPinnedCopyStale
    ? "Selected copy unavailable"
    : (activeRecord?.title ?? event.title) || "(No title)";
  const displayTimingEvent: MergedCalendarEvent = activeRecord
    ? {
        ...event,
        startIso: activeRecord.startIso,
        endIso: activeRecord.endIso,
        isAllDay: activeRecord.isAllDay,
      }
    : event;
  const displayLocation =
    !isPinnedCopyStale && accessCaps.canReadOrdinaryDetails
      ? (activeRecord?.location ?? null)
      : null;
  const displayDescription =
    !isPinnedCopyStale && accessCaps.canReadOrdinaryDetails
      ? (activeRecord?.description ?? null)
      : null;
  const safeConferenceUrl =
    !isPinnedCopyStale && accessCaps.canReadOrdinaryDetails
      ? sanitizeExternalUrl(activeRecord?.conferenceUrl ?? null)
      : null;
  const safeHtmlLink =
    !isPinnedCopyStale && accessCaps.canReadOrdinaryDetails
      ? sanitizeExternalUrl(activeRecord?.htmlLink ?? null)
      : null;
  const conferenceProvider = detectConferenceProvider(safeConferenceUrl);
  const descriptionLines = useMemo(
    () => tokenizeSafeDescription(displayDescription),
    [displayDescription],
  );

  const displayOrganizerEmail =
    !isPinnedCopyStale && accessCaps.canReadOrdinaryDetails
      ? (activeRecord?.organizerEmail ?? null)
      : null;
  const displayAttendees = useMemo(
    () =>
      !isPinnedCopyStale && accessCaps.canReadOrdinaryDetails
        ? (activeRecord?.attendees ?? [])
        : [],
    [accessCaps.canReadOrdinaryDetails, activeRecord?.attendees, isPinnedCopyStale],
  );
  const breakdown = useMemo(
    () => computeAttendeeRsvpBreakdown(displayAttendees),
    [displayAttendees],
  );
  const visibleAttendees = showAllAttendees
    ? displayAttendees
    : displayAttendees.slice(0, 8);
  const hiddenAttendeeCount = Math.max(
    0,
    displayAttendees.length - visibleAttendees.length,
  );

  const isSelectedRecurring = Boolean(activeRecord?.recurringEventId);
  const lastArmDeleteSeqRef = useRef(armDeleteSignal ?? 0);

  useEffect(() => {
    if (!armDeleteSignal || armDeleteSignal === lastArmDeleteSeqRef.current) {
      return;
    }
    lastArmDeleteSeqRef.current = armDeleteSignal;
    if (canModifySelectedCopy && activeParticipation && activeRecord) {
      setErrorMessage(null);
      setDeleteConfirmBaseline({
        participationKey: getParticipationKey(activeParticipation),
        etag: activeRecord.etag,
        changeSeq: activeRecord.changeSeq,
        isRecurring: isSelectedRecurring,
      });
    } else {
      setErrorMessage("Selected calendar copy is read-only or unavailable.");
    }
  }, [
    activeParticipation,
    activeRecord,
    armDeleteSignal,
    canModifySelectedCopy,
    isSelectedRecurring,
  ]);
  const isDeclined =
    activeRecord?.selfResponseStatus === "declined" || event.isDeclinedAll;

  const activeHex = normalizeHexColor(
    activeAccount?.colorHex ??
      activeParticipation?.colorHex ??
      event.primaryColorHex,
  );
  const activeChord = resolveNativeAccountChord(theme, {
    accountId: activeParticipation?.accountId ?? event.primaryAccountId,
    accountColorById,
    fallbackColorHex: activeHex,
  });

  const copiesPerAccount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of event.participations) {
      counts.set(p.accountId, (counts.get(p.accountId) ?? 0) + 1);
    }
    return counts;
  }, [event.participations]);

  const handleLayout = (ev: LayoutChangeEvent) => {
    const { width, height } = ev.nativeEvent.layout;
    if (width > 0 && height > 0) {
      onSheetReady?.({ width: Math.round(width), height: Math.round(height) });
    }
  };

  return (
    <View
      testID="event-detail-sheet"
      onLayout={handleLayout}
      style={[styles.root, { backgroundColor: theme.canvas.appBg }]}
    >
      {/* Top Color Accent + Header */}
      <View
        style={[
          styles.header,
          {
            backgroundColor: theme.canvas.headerBg,
            borderBottomColor: theme.canvas.headerBorder,
            borderTopColor: activeChord.edge,
          },
        ]}
      >
        <View style={styles.flexOne}>
          <View style={styles.badgesRow}>
            {isDeclined ? (
              <View style={styles.declinedTag}>
                <Text style={styles.declinedTagText}>DECLINED</Text>
              </View>
            ) : null}
            {isSelectedRecurring ? (
              <View
                style={[
                  styles.metaTag,
                  {
                    backgroundColor: theme.canvas.subtleBg,
                    borderColor: theme.canvas.subtleBorder,
                  },
                ]}
              >
                <Text style={[styles.metaTagText, { color: theme.canvas.headerInk }]}>
                  RECURRING
                </Text>
              </View>
            ) : null}
            {activeParticipation?.isMutedCalendar ? (
              <View
                style={[
                  styles.metaTag,
                  {
                    backgroundColor: theme.canvas.subtleBg,
                    borderColor: theme.canvas.subtleBorder,
                  },
                ]}
              >
                <Text
                  style={[styles.metaTagText, { color: theme.canvas.headerMuted }]}
                >
                  MUTED
                </Text>
              </View>
            ) : null}
          </View>

          <Text
            style={[
              styles.title,
              {
                color: theme.canvas.headerInk,
                textDecorationLine: isDeclined ? "line-through" : "none",
              },
            ]}
          >
            {displayTitle}
          </Text>
          <Text
            style={[
              styles.timeSubcopy,
              {
                color: theme.canvas.headerMuted,
                fontFamily: theme.typography.monoFontFamily,
              },
            ]}
          >
            {formatEventTimeRange(displayTimingEvent, timeZone)}
          </Text>
        </View>

        <View style={styles.headerActions}>
          {canModifySelectedCopy && activeParticipation && activeRecord ? (
            <Pressable
              testID="detail-open-edit-btn"
              accessibilityRole="button"
              disabled={busyAction !== null}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                onOpenEdit(activeParticipation, activeRecord);
              }}
              style={[
                styles.headerBtn,
                {
                  backgroundColor: theme.canvas.ctaBg,
                  borderColor: theme.canvas.ctaBg,
                },
              ]}
            >
              <Text style={[styles.headerBtnText, { color: theme.canvas.ctaInk }]}>
                Edit
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="close-event-detail-btn"
            accessibilityRole="button"
            onPress={onClose}
            style={[
              styles.headerBtn,
              {
                backgroundColor: theme.canvas.headerControlBg,
                borderColor: theme.canvas.headerControlBorder,
              },
            ]}
          >
            <Text style={[styles.headerBtnText, { color: theme.canvas.headerInk }]}>
              Done
            </Text>
          </Pressable>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        {errorMessage ? (
          <View testID="event-detail-error" style={styles.errorBanner}>
            <Text style={styles.errorText}>{errorMessage}</Text>
          </View>
        ) : null}

        {/* 1-Tap Join Video Call + Copy Meeting Link + Open in Google Calendar */}
        {safeConferenceUrl || safeHtmlLink ? (
          <View style={styles.quickLinksSection}>
            {safeConferenceUrl ? (
              <View style={styles.videoJoinRow}>
                <Pressable
                  testID="detail-join-video-btn"
                  accessibilityRole="button"
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    void Linking.openURL(safeConferenceUrl).catch(() =>
                      onFeedback?.("Unable to open video call link.", true),
                    );
                  }}
                  style={[
                    styles.joinCtaBtn,
                    { backgroundColor: theme.canvas.ctaBg },
                  ]}
                >
                  <Text style={[styles.joinCtaText, { color: theme.canvas.ctaInk }]}>
                    Join {conferenceProvider} ↗
                  </Text>
                </Pressable>

                <Pressable
                  testID="detail-copy-video-link-btn"
                  accessibilityRole="button"
                  onPress={() => {
                    void Clipboard.setStringAsync(safeConferenceUrl).then(() => {
                      void Haptics.selectionAsync().catch(() => {});
                      setCopiedLink(true);
                      onFeedback?.(`Copied ${conferenceProvider} link.`);
                      setTimeout(() => setCopiedLink(false), 1800);
                    });
                  }}
                  style={[
                    styles.copyLinkBtn,
                    {
                      backgroundColor: theme.canvas.panelBg,
                      borderColor: theme.canvas.panelBorder,
                    },
                  ]}
                >
                  <Text
                    style={[styles.copyLinkText, { color: theme.canvas.panelInk }]}
                  >
                    {copiedLink ? "Copied" : "Copy Link"}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {safeHtmlLink ? (
              <Pressable
                testID="detail-open-gcal-btn"
                accessibilityRole="button"
                onPress={() => {
                  void Linking.openURL(safeHtmlLink).catch(() =>
                    onFeedback?.("Unable to open Google Calendar link.", true),
                  );
                }}
                style={[
                  styles.openGcalBtn,
                  {
                    backgroundColor: theme.canvas.panelBg,
                    borderColor: theme.canvas.panelBorder,
                  },
                ]}
              >
                <Text
                  style={[styles.openGcalText, { color: theme.canvas.panelInk }]}
                >
                  Open in Google Calendar ↗
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Participating Accounts & Copies Switcher (`resolveActiveParticipation`) */}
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
              CALENDAR COPIES ({event.participations.length})
            </Text>
            {activeParticipation ? (
              <Text style={[styles.targetHint, { color: theme.canvas.panelMuted }]}>
                Active:{" "}
                <Text style={{ color: theme.canvas.panelInk, fontWeight: "700" }}>
                  {activeParticipation.shortLabel}
                </Text>
              </Text>
            ) : null}
          </View>

          {event.participations.map((p) => {
            const key = getParticipationKey(p);
            const selected = key === activeParticipationKey;
            const acc = accountById.get(p.accountId);
            const cal = calendarById.get(p.subCalendarId);
            const role = cal?.accessRole ?? p.accessRole;
            const writable =
              Boolean(acc?.enabled) &&
              getCalendarAccessCapabilities(role).canWriteOrdinary;
            const indicator = resolveNativeAccountIndicator(
              theme,
              acc?.colorHex ?? p.colorHex,
              selected ? theme.canvas.selectedRowBg : theme.canvas.subtleBg,
            );
            const rsvpBadge = formatRsvpStatusLabel(p.selfResponseStatus);
            const showCalName =
              Boolean(cal?.summary) &&
              (!cal?.primary || (copiesPerAccount.get(p.accountId) ?? 0) > 1);

            return (
              <Pressable
                key={key}
                testID={`detail-participation-${key}`}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setErrorMessage(null);
                  setDeleteConfirmBaseline(null);
                  onSelectParticipation(key, true);
                }}
                style={[
                  styles.participationRow,
                  {
                    backgroundColor: selected
                      ? theme.canvas.selectedRowBg
                      : theme.canvas.subtleBg,
                    borderColor: selected
                      ? theme.canvas.selectedRowBorder
                      : theme.canvas.subtleBorder,
                  },
                ]}
              >
                <View
                  style={[
                    styles.accountDot,
                    {
                      backgroundColor: indicator.coreBg,
                      borderColor: indicator.ringColor,
                    },
                  ]}
                />
                <View style={styles.flexOne}>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.participationLabel,
                      {
                        color: selected
                          ? theme.canvas.selectedRowInk
                          : theme.canvas.panelInk,
                      },
                    ]}
                  >
                    {p.shortLabel}
                    {showCalName && cal ? ` · ${cal.summary}` : ""}
                    {cal && !cal.visible ? " (Hidden)" : ""}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.participationMeta,
                      {
                        color: selected
                          ? theme.canvas.selectedRowInk
                          : theme.canvas.panelMuted,
                      },
                    ]}
                  >
                    {p.email} · {role}
                    {acc && !acc.enabled
                      ? " (disabled)"
                      : !writable
                        ? " (read-only)"
                        : ""}
                    {p.isMutedCalendar ? " · muted" : ""}
                  </Text>
                </View>

                <View
                  style={[
                    styles.rsvpStatusTag,
                    { borderColor: rsvpBadge.color },
                  ]}
                >
                  <Text
                    style={[styles.rsvpStatusTagText, { color: rsvpBadge.color }]}
                  >
                    {rsvpBadge.label}
                  </Text>
                </View>
              </Pressable>
            );
          })}

          {isPinnedCopyStale ? (
            <View testID="detail-stale-participation-alert" style={styles.staleAlert}>
              <Text style={styles.staleAlertText}>
                Selected calendar copy is no longer present. Tap an active copy above before taking action.
              </Text>
            </View>
          ) : null}
        </View>

        {/* 1-Tap Per-Account RSVP (Yes / Maybe / No) */}
        {canRsvpSelectedCopy && activeParticipation ? (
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
              YOUR RSVP ({activeParticipation.shortLabel})
            </Text>
            <View style={styles.rsvpChoicesRow}>
              {(
                [
                  { choice: "accepted", label: "Yes" },
                  { choice: "tentative", label: "Maybe" },
                  { choice: "declined", label: "No" },
                ] as const satisfies ReadonlyArray<{
                  choice: MobileRsvpChoice;
                  label: string;
                }>
              ).map(({ choice, label }) => {
                const isSelected =
                  (activeRecord?.selfResponseStatus ??
                    activeParticipation.selfResponseStatus) === choice;
                return (
                  <Pressable
                    key={choice}
                    testID={`detail-rsvp-${choice}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                    disabled={busyAction !== null}
                    onPress={async () => {
                      setBusyAction(`rsvp-${choice}`);
                      setErrorMessage(null);
                      try {
                        await onRsvp(activeParticipation, choice);
                        void Haptics.selectionAsync().catch(() => {});
                      } catch (err) {
                        setErrorMessage(
                          err instanceof Error
                            ? err.message
                            : "Failed updating RSVP.",
                        );
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                    style={[
                      styles.rsvpChoiceBtn,
                      {
                        backgroundColor: isSelected
                          ? activeChord.edge
                          : theme.canvas.subtleBg,
                        borderColor: isSelected
                          ? activeChord.edge
                          : theme.canvas.subtleBorder,
                      },
                    ]}
                  >
                    {busyAction === `rsvp-${choice}` ? (
                      <ActivityIndicator size="small" color="#FFFFFF" />
                    ) : (
                      <Text
                        style={[
                          styles.rsvpChoiceText,
                          {
                            color: isSelected
                              ? "#FFFFFF"
                              : theme.canvas.panelInk,
                          },
                        ]}
                      >
                        {label}
                      </Text>
                    )}
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Location */}
        {displayLocation ? (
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
              LOCATION
            </Text>
            <Text style={[styles.bodyCopy, { color: theme.canvas.panelInk }]}>
              {displayLocation}
            </Text>
          </View>
        ) : null}

        {/* Organizer Badge & Attendee RSVP Breakdown */}
        {displayOrganizerEmail || displayAttendees.length > 0 ? (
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
                ATTENDEES ({displayAttendees.length})
              </Text>
              {displayAttendees.length > 0 ? (
                <Text
                  testID="detail-rsvp-breakdown"
                  style={[
                    styles.breakdownSummary,
                    {
                      color: theme.canvas.panelMuted,
                      fontFamily: theme.typography.monoFontFamily,
                    },
                  ]}
                >
                  {breakdown.accepted} Yes · {breakdown.tentative} Maybe ·{" "}
                  {breakdown.declined} No · {breakdown.needsAction} Pending
                </Text>
              ) : null}
            </View>

            {displayOrganizerEmail ? (
              <View
                testID="detail-organizer-badge"
                style={[
                  styles.organizerRow,
                  {
                    backgroundColor: theme.canvas.subtleBg,
                    borderColor: theme.canvas.subtleBorder,
                  },
                ]}
              >
                <Text
                  style={[styles.organizerLabel, { color: theme.canvas.panelMuted }]}
                >
                  ORGANIZER
                </Text>
                <Text
                  numberOfLines={1}
                  style={[styles.organizerEmail, { color: theme.canvas.panelInk }]}
                >
                  {displayOrganizerEmail}
                </Text>
              </View>
            ) : null}

            {visibleAttendees.map((att) => {
              const glyph = getAttendeeGlyph(att.responseStatus);
              return (
                <View
                  key={`${att.email}::${att.organizer ? "org" : "guest"}`}
                  style={styles.attendeeRow}
                >
                  <Text style={[styles.attendeeGlyph, { color: glyph.color }]}>
                    {glyph.symbol}
                  </Text>
                  <View style={styles.flexOne}>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.attendeePrimary,
                        { color: theme.canvas.panelInk },
                      ]}
                    >
                      {att.displayName || att.email}
                    </Text>
                    {att.displayName ? (
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.attendeeSecondary,
                          { color: theme.canvas.panelMuted },
                        ]}
                      >
                        {att.email}
                      </Text>
                    ) : null}
                  </View>
                  <View style={styles.attendeeBadges}>
                    {att.organizer ? (
                      <Text
                        style={[
                          styles.attendeeRoleBadge,
                          { color: theme.canvas.panelMuted },
                        ]}
                      >
                        Organizer
                      </Text>
                    ) : null}
                    {att.self ? (
                      <Text
                        style={[
                          styles.attendeeRoleBadge,
                          { color: theme.canvas.focusRing },
                        ]}
                      >
                        You
                      </Text>
                    ) : null}
                  </View>
                </View>
              );
            })}

            {hiddenAttendeeCount > 0 ? (
              <Pressable
                testID="detail-show-all-attendees-btn"
                accessibilityRole="button"
                onPress={() => setShowAllAttendees(true)}
              >
                <Text
                  style={[styles.showMoreText, { color: theme.canvas.focusRing }]}
                >
                  +{hiddenAttendeeCount} more attendees
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Sanitized Clickable Description (`tokenizeSafeDescription`) */}
        {descriptionLines.length > 0 ? (
          <View
            testID="detail-safe-description"
            style={[
              styles.panel,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
              },
            ]}
          >
            <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
              DESCRIPTION
            </Text>
            <View style={styles.descriptionLinesWrap}>
              {descriptionLines.map((segments, lineIdx) =>
                segments.length === 0 ? (
                  <View key={`empty-${lineIdx}`} style={styles.paragraphGap} />
                ) : (
                  <Text
                    key={`line-${lineIdx}`}
                    style={[styles.bodyCopy, { color: theme.canvas.panelInk }]}
                  >
                    {segments.map((seg, segIdx) =>
                      seg.type === "link" ? (
                        <Text
                          key={`seg-${segIdx}`}
                          accessibilityRole="link"
                          onPress={() => {
                            void Linking.openURL(seg.href).catch(() =>
                              onFeedback?.("Unable to open link.", true),
                            );
                          }}
                          style={[
                            styles.linkSegment,
                            { color: theme.canvas.focusRing },
                          ]}
                        >
                          {seg.text}
                        </Text>
                      ) : (
                        <React.Fragment key={`seg-${segIdx}`}>
                          {seg.text}
                        </React.Fragment>
                      ),
                    )}
                  </Text>
                ),
              )}
            </View>
          </View>
        ) : null}

        {/* Delete Event ("single" / "following" Confirmation with Captured Baseline Version) */}
        {canModifySelectedCopy && activeParticipation && activeRecord ? (
          <View
            style={[
              styles.panel,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: "rgba(244, 63, 94, 0.38)",
              },
            ]}
          >
            <Text style={[styles.eyebrow, { color: "#FB7185" }]}>
              DELETE EVENT ({activeParticipation.shortLabel})
            </Text>

            {deleteConfirmBaseline === null ? (
              <Pressable
                testID="detail-delete-trigger-btn"
                accessibilityRole="button"
                disabled={busyAction !== null}
                onPress={() => {
                  void Haptics.notificationAsync(
                    Haptics.NotificationFeedbackType.Warning,
                  ).catch(() => {});
                  setDeleteConfirmBaseline({
                    participationKey: getParticipationKey(activeParticipation),
                    etag: activeRecord.etag,
                    changeSeq: activeRecord.changeSeq,
                    isRecurring: isSelectedRecurring,
                  });
                }}
                style={styles.deleteOutlineBtn}
              >
                <Text style={styles.deleteOutlineText}>
                  {isSelectedRecurring
                    ? "Delete Recurring Event…"
                    : "Delete Event"}
                </Text>
              </Pressable>
            ) : deleteConfirmBaseline.isRecurring ? (
              <View style={styles.deleteConfirmCol}>
                <Pressable
                  testID="detail-delete-single-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={async () => {
                    setBusyAction("del-single");
                    setErrorMessage(null);
                    try {
                      await onDelete(activeParticipation, {
                        scope: "single",
                        expectedEtag: deleteConfirmBaseline.etag,
                        expectedChangeSeq: deleteConfirmBaseline.changeSeq,
                      });
                    } catch (err) {
                      setDeleteConfirmBaseline(null);
                      setErrorMessage(
                        err instanceof Error
                          ? err.message
                          : "Failed deleting event.",
                      );
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                  style={styles.deleteConfirmBtn}
                >
                  {busyAction === "del-single" ? (
                    <ActivityIndicator size="small" color="#FFFFFF" />
                  ) : (
                    <Text style={styles.deleteConfirmText}>
                      Delete This Event
                    </Text>
                  )}
                </Pressable>

                <Pressable
                  testID="detail-delete-following-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={async () => {
                    setBusyAction("del-following");
                    setErrorMessage(null);
                    try {
                      await onDelete(activeParticipation, {
                        scope: "following",
                        expectedEtag: deleteConfirmBaseline.etag,
                        expectedChangeSeq: deleteConfirmBaseline.changeSeq,
                      });
                    } catch (err) {
                      setDeleteConfirmBaseline(null);
                      setErrorMessage(
                        err instanceof Error
                          ? err.message
                          : "Failed deleting recurring series.",
                      );
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                  style={styles.deleteConfirmBtn}
                >
                  {busyAction === "del-following" ? (
                    <ActivityIndicator size="small" color="#FFFFFF" />
                  ) : (
                    <Text style={styles.deleteConfirmText}>
                      Delete This & Following
                    </Text>
                  )}
                </Pressable>

                <Pressable
                  testID="detail-delete-cancel-btn"
                  accessibilityRole="button"
                  onPress={() => setDeleteConfirmBaseline(null)}
                  style={[
                    styles.cancelDeleteBtn,
                    { borderColor: theme.canvas.subtleBorder },
                  ]}
                >
                  <Text
                    style={[
                      styles.cancelDeleteText,
                      { color: theme.canvas.panelInk },
                    ]}
                  >
                    Cancel
                  </Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.deleteConfirmRow}>
                <Pressable
                  testID="detail-delete-confirm-btn"
                  accessibilityRole="button"
                  disabled={busyAction !== null}
                  onPress={async () => {
                    setBusyAction("del-single");
                    setErrorMessage(null);
                    try {
                      await onDelete(activeParticipation, {
                        scope: "single",
                        expectedEtag: deleteConfirmBaseline.etag,
                        expectedChangeSeq: deleteConfirmBaseline.changeSeq,
                      });
                    } catch (err) {
                      setDeleteConfirmBaseline(null);
                      setErrorMessage(
                        err instanceof Error
                          ? err.message
                          : "Failed deleting event.",
                      );
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                  style={[styles.deleteConfirmBtn, styles.flexOne]}
                >
                  {busyAction === "del-single" ? (
                    <ActivityIndicator size="small" color="#FFFFFF" />
                  ) : (
                    <Text style={styles.deleteConfirmText}>Confirm Delete</Text>
                  )}
                </Pressable>

                <Pressable
                  testID="detail-delete-cancel-btn"
                  accessibilityRole="button"
                  onPress={() => setDeleteConfirmBaseline(null)}
                  style={[
                    styles.cancelDeleteBtn,
                    { borderColor: theme.canvas.subtleBorder },
                  ]}
                >
                  <Text
                    style={[
                      styles.cancelDeleteText,
                      { color: theme.canvas.panelInk },
                    ]}
                  >
                    Cancel
                  </Text>
                </Pressable>
              </View>
            )}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

export interface EventDetailSheetProps {
  visible: boolean;
  theme: NativeThemeEdition;
  connectionEpoch: number;
  invalidatedReason: string | null;
  event: MergedCalendarEvent | null;
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  events: readonly CalendarEventRecord[];
  accountColorById?: ReadonlyMap<string, string>;
  timeZone: string;
  videoPrefs: VideoCallPreferences;
  selectedParticipationKey: string | null;
  isExplicitParticipationPin: boolean;
  externalIntentSignal?: EventDetailExternalIntentSignal;
  onEditModeChange?: (editing: boolean) => void;
  onSelectParticipation: (key: string, isExplicit: boolean) => void;
  onSaveVideoPreferences: (nextPrefs: VideoCallPreferences) => Promise<void>;
  onRefreshFromServer: () => Promise<void>;
  onRsvp: (
    event: MergedCalendarEvent,
    participation: MergedAccountParticipation,
    choice: MobileRsvpChoice,
  ) => Promise<void>;
  onUpdateEvent: (
    targetEventId: string,
    patch: UpdateEventRequest,
    options: {
      explicitParticipationKey: string;
      idempotencyKey: string;
      expectedEtag: string | null;
      expectedChangeSeq: string;
      attendeeMetaByEmail: EditEventFormState["attendeeMetaByEmail"];
    },
  ) => Promise<{
    event: CalendarEventRecord | null;
    updatedEvents: CalendarEventRecord[];
    deletedEventIds: string[];
  }>;
  onDeleteEvent: (
    event: MergedCalendarEvent,
    participation: MergedAccountParticipation,
    options: {
      scope: "single" | "following";
      expectedEtag: string | null;
      expectedChangeSeq: string;
    },
  ) => Promise<void>;
  onNavigateMergeKey: (nextMergeKey: string | null) => void;
  onClose: () => void;
  onFeedback?: (message: string, isError?: boolean) => void;
}

/**
 * Unified single-Modal container hosting both `EventDetailSheetContent` and `EventEditSheetContent`.
 * Keeps `EventEditSheetContent` mounted across optimistic `mergeKey` updates so failed saves
 * retain drafts, while immediately scrubbing open drafts on auth revocation or detail-access loss.
 */
export function EventDetailSheet({
  visible,
  theme,
  connectionEpoch,
  invalidatedReason,
  event,
  accounts,
  calendars,
  events,
  accountColorById,
  timeZone,
  videoPrefs,
  selectedParticipationKey,
  isExplicitParticipationPin,
  externalIntentSignal,
  onEditModeChange,
  onSelectParticipation,
  onSaveVideoPreferences,
  onRefreshFromServer,
  onRsvp,
  onUpdateEvent,
  onDeleteEvent,
  onNavigateMergeKey,
  onClose,
  onFeedback,
}: EventDetailSheetProps) {
  const [editForm, setEditForm] = useState<EditEventFormState | null>(null);
  const [armDeleteSeq, setArmDeleteSeq] = useState(0);
  const editEpochRef = useRef(0);
  const prevConnEpochRef = useRef(connectionEpoch);
  const lastExternalIntentSeqRef = useRef(externalIntentSignal?.seq ?? 0);

  useEffect(() => {
    onEditModeChange?.(visible && editForm !== null);
  }, [editForm, onEditModeChange, visible]);

  const eventById = useMemo(
    () => new Map(events.map((e) => [e.id, e])),
    [events],
  );
  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts],
  );
  const calendarById = useMemo(
    () => new Map(calendars.map((c) => [c.id, c])),
    [calendars],
  );

  // Immediately wipe sensitive drafts on connection change, Cloud auth rejection, account removal, or lost read access.
  useEffect(() => {
    const epochChanged = prevConnEpochRef.current !== connectionEpoch;
    prevConnEpochRef.current = connectionEpoch;
    if (epochChanged || invalidatedReason !== null || !visible) {
      if (editForm !== null) {
        setEditForm(null);
      }
      if ((epochChanged || invalidatedReason !== null) && visible) {
        onClose();
      }
      return;
    }

    if (editForm) {
      const acc = accountById.get(editForm.accountId);
      const liveRec = eventById.get(editForm.eventId) ?? null;
      const cal = calendarById.get(
        liveRec?.subCalendarId ?? editForm.participation.subCalendarId,
      );
      const caps = getCalendarAccessCapabilities(cal?.accessRole);
      const lostVisibility = didLoseCachedEventVisibility(
        editForm.participation.accessRole,
        cal?.accessRole,
      );
      const becameRedacted =
        liveRec !== null &&
        liveRec.title === "(No title)" &&
        editForm.initialTitle !== "(No title)";
      if (
        !liveRec ||
        !acc ||
        !acc.enabled ||
        !cal ||
        !caps.canReadOrdinaryDetails ||
        !caps.canWriteOrdinary ||
        lostVisibility ||
        becameRedacted
      ) {
        setEditForm(null);
        onClose();
      }
    }
  }, [
    accountById,
    calendarById,
    connectionEpoch,
    editForm,
    eventById,
    invalidatedReason,
    onClose,
    visible,
  ]);

  const handleOpenEdit = useCallback(
    (
      participation: MergedAccountParticipation,
      rawRecord: CalendarEventRecord,
    ) => {
      if (!event) return;
      editEpochRef.current += 1;
      const nextForm = createEditFormState({
        modalEpoch: editEpochRef.current,
        event,
        participation,
        rawRecord,
        timeZone,
      });
      if (!nextForm) {
        onFeedback?.("This calendar copy is read-only.", true);
        return;
      }
      setEditForm(nextForm);
    },
    [event, onFeedback, timeZone],
  );

  useEffect(() => {
    if (!visible) {
      lastExternalIntentSeqRef.current = externalIntentSignal?.seq ?? 0;
      return;
    }
    if (
      !event ||
      !externalIntentSignal ||
      externalIntentSignal.seq === lastExternalIntentSeqRef.current
    ) {
      return;
    }
    lastExternalIntentSeqRef.current = externalIntentSignal.seq;

    if (externalIntentSignal.kind === "edit") {
      const effectiveLookup = isExplicitParticipationPin
        ? selectedParticipationKey
        : null;
      const activePart = resolveActiveParticipation(event, effectiveLookup);
      const rawRec = activePart ? (eventById.get(activePart.eventId) ?? null) : null;
      const acc = activePart ? (accountById.get(activePart.accountId) ?? null) : null;
      const cal = activePart
        ? (calendarById.get(activePart.subCalendarId) ?? null)
        : null;
      const caps = getCalendarAccessCapabilities(
        cal?.accessRole ?? activePart?.accessRole ?? "none",
      );
      if (
        activePart &&
        rawRec &&
        !activePart.eventId.startsWith("optimistic-") &&
        acc?.enabled &&
        caps.canWriteOrdinary
      ) {
        handleOpenEdit(activePart, rawRec);
      } else {
        onFeedback?.("Selected calendar copy is read-only or unavailable.", true);
      }
      return;
    }

    if (externalIntentSignal.kind === "arm-delete") {
      if (editForm !== null) {
        setEditForm(null);
      }
      setArmDeleteSeq((prev) => prev + 1);
    }
  }, [
    accountById,
    calendarById,
    editForm,
    event,
    eventById,
    externalIntentSignal,
    handleOpenEdit,
    isExplicitParticipationPin,
    onFeedback,
    selectedParticipationKey,
    visible,
  ]);

  const modalVisible = visible && (event !== null || editForm !== null);
  if (!modalVisible) {
    return null;
  }

  const liveEditRecord = editForm
    ? (eventById.get(editForm.eventId) ?? null)
    : null;
  const editCalendarSummary = editForm
    ? (calendarById.get(editForm.participation.subCalendarId)?.summary ?? null)
    : null;

  return (
    <Modal
      visible={modalVisible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={() => {
        if (editForm) {
          setEditForm(null);
        } else {
          onClose();
        }
      }}
    >
      {editForm ? (
        <EventEditSheetContent
          theme={theme}
          timeZone={timeZone}
          form={editForm}
          liveRawRecord={liveEditRecord}
          calendarSummary={editCalendarSummary}
          accounts={accounts}
          events={events}
          videoPrefs={videoPrefs}
          onChangeForm={(updater) =>
            setEditForm((prev) => (prev ? updater(prev) : prev))
          }
          onReloadFromRecord={(freshRecord) => {
            editEpochRef.current += 1;
            const targetEvent = event ?? editForm.event;
            const reloaded = createEditFormState({
              modalEpoch: editEpochRef.current,
              event: targetEvent,
              participation: editForm.participation,
              rawRecord: freshRecord,
              timeZone,
            });
            if (reloaded) {
              setEditForm(reloaded);
              onFeedback?.("Reloaded latest event details.");
            } else {
              setEditForm(null);
            }
          }}
          onRefreshFromServer={onRefreshFromServer}
          onSaveVideoPreferences={onSaveVideoPreferences}
          onSubmitUpdate={async (submittedForm, diff) => {
            const submitEpoch = editEpochRef.current;
            const res = await onUpdateEvent(
              submittedForm.eventId,
              diff.payload,
              {
                explicitParticipationKey: submittedForm.participationKey,
                idempotencyKey: submittedForm.idempotencyKey,
                expectedEtag: submittedForm.baselineEtag ?? null,
                expectedChangeSeq: submittedForm.baselineChangeSeq ?? "0",
                attendeeMetaByEmail: submittedForm.attendeeMetaByEmail,
              },
            );
            if (editEpochRef.current !== submitEpoch) {
              return;
            }
            void Haptics.notificationAsync(
              Haptics.NotificationFeedbackType.Success,
            ).catch(() => {});

            if (
              (submittedForm.isRecurring &&
                submittedForm.scope === "following") ||
              !res.event
            ) {
              setEditForm(null);
              onNavigateMergeKey(null);
              onFeedback?.(`Updated "${submittedForm.title.trim()}".`);
              return;
            }

            const nextMergeKey = computeEventMergeKey({
              iCalUid: res.event.iCalUid,
              eventId: res.event.id,
              startIso: res.event.startIso,
              isAllDay: res.event.isAllDay,
            });
            onNavigateMergeKey(nextMergeKey);
            setEditForm(null);
            onFeedback?.(`Updated "${res.event.title}".`);
          }}
          onCancel={() => {
            setEditForm(null);
            if (!event) {
              onClose();
            }
          }}
          onCloseSheet={() => {
            setEditForm(null);
            onClose();
          }}
          onFeedback={onFeedback}
        />
      ) : event ? (
        <EventDetailSheetContent
          theme={theme}
          event={event}
          accounts={accounts}
          calendars={calendars}
          events={events}
          accountColorById={accountColorById}
          timeZone={timeZone}
          selectedParticipationKey={selectedParticipationKey}
          isExplicitParticipationPin={isExplicitParticipationPin}
          armDeleteSignal={armDeleteSeq}
          onSelectParticipation={onSelectParticipation}
          onOpenEdit={handleOpenEdit}
          onRsvp={async (participation, choice) => {
            await onRsvp(event, participation, choice);
          }}
          onDelete={async (participation, opts) => {
            await onDeleteEvent(event, participation, opts);
          }}
          onClose={onClose}
          onFeedback={onFeedback}
        />
      ) : null}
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
    borderTopWidth: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  badgesRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginBottom: 4,
  },
  declinedTag: {
    backgroundColor: "rgba(244, 63, 94, 0.2)",
    borderRadius: 5,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  declinedTagText: {
    color: "#FDA4AF",
    fontSize: 9.5,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
  metaTag: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  metaTagText: {
    fontSize: 9.5,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
    lineHeight: 22,
  },
  timeSubcopy: {
    fontSize: 11.5,
    marginTop: 4,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  headerBtn: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  headerBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  content: {
    padding: 16,
    gap: 13,
    paddingBottom: 40,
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
  quickLinksSection: {
    gap: 8,
  },
  videoJoinRow: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: 8,
  },
  joinCtaBtn: {
    flex: 1,
    borderRadius: 10,
    paddingVertical: 11,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  joinCtaText: {
    fontSize: 13,
    fontWeight: "700",
  },
  copyLinkBtn: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  copyLinkText: {
    fontSize: 12,
    fontWeight: "700",
  },
  openGcalBtn: {
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 9,
    alignItems: "center",
  },
  openGcalText: {
    fontSize: 12,
    fontWeight: "700",
  },
  panel: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 13,
    gap: 9,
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
  targetHint: {
    fontSize: 11,
  },
  participationRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  accountDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 1.5,
  },
  participationLabel: {
    fontSize: 12.5,
    fontWeight: "700",
  },
  participationMeta: {
    fontSize: 10.5,
    marginTop: 1,
  },
  rsvpStatusTag: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  rsvpStatusTagText: {
    fontSize: 10,
    fontWeight: "800",
  },
  staleAlert: {
    backgroundColor: "rgba(245, 158, 11, 0.16)",
    borderColor: "rgba(245, 158, 11, 0.55)",
    borderWidth: 1,
    borderRadius: 8,
    padding: 9,
  },
  staleAlertText: {
    color: "#FDE68A",
    fontSize: 11.5,
    fontWeight: "600",
  },
  rsvpChoicesRow: {
    flexDirection: "row",
    gap: 8,
  },
  rsvpChoiceBtn: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 9,
    paddingVertical: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  rsvpChoiceText: {
    fontSize: 12.5,
    fontWeight: "700",
  },
  bodyCopy: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  breakdownSummary: {
    fontSize: 10,
    fontWeight: "700",
  },
  organizerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  organizerLabel: {
    fontSize: 9.5,
    fontWeight: "800",
    letterSpacing: 0.6,
  },
  organizerEmail: {
    flex: 1,
    textAlign: "right",
    fontSize: 11.5,
    fontWeight: "700",
  },
  attendeeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  attendeeGlyph: {
    width: 14,
    textAlign: "center",
    fontSize: 13,
    fontWeight: "800",
  },
  attendeePrimary: {
    fontSize: 12,
    fontWeight: "600",
  },
  attendeeSecondary: {
    fontSize: 10.5,
  },
  attendeeBadges: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  attendeeRoleBadge: {
    fontSize: 10,
    fontWeight: "700",
  },
  showMoreText: {
    fontSize: 11.5,
    fontWeight: "700",
  },
  descriptionLinesWrap: {
    gap: 3,
  },
  paragraphGap: {
    height: 6,
  },
  linkSegment: {
    textDecorationLine: "underline",
    fontWeight: "700",
  },
  deleteOutlineBtn: {
    borderWidth: 1,
    borderColor: "rgba(244, 63, 94, 0.55)",
    borderRadius: 9,
    paddingVertical: 9,
    alignItems: "center",
  },
  deleteOutlineText: {
    color: "#FB7185",
    fontSize: 12.5,
    fontWeight: "700",
  },
  deleteConfirmCol: {
    gap: 7,
  },
  deleteConfirmRow: {
    flexDirection: "row",
    gap: 8,
  },
  deleteConfirmBtn: {
    backgroundColor: "#E11D48",
    borderRadius: 9,
    paddingVertical: 10,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  deleteConfirmText: {
    color: "#FFFFFF",
    fontSize: 12.5,
    fontWeight: "700",
  },
  cancelDeleteBtn: {
    borderWidth: 1,
    borderRadius: 9,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelDeleteText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
});
