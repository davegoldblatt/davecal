import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { getZonedParts, zonedDateTimeToMs } from "@/client/layout/dateGrid";
import {
  detectConferenceProvider,
  normalizeHttpsConferenceUrl,
  sanitizeExternalUrl,
} from "@/client/layout/safeLinks";
import {
  type AttendeeSuggestion,
  buildAttendeeSuggestions,
  buildDayQuarterHourOptions,
  filterAttendeeSuggestions,
  formatZonedTimeLabel,
  parseQuickCreateTimeInput,
} from "@/client/nlp";
import { addDaysToDateKey } from "@/client/slots/timezones";
import {
  MAX_CONFERENCE_URL_LENGTH,
  upsertVideoCallPreset,
  type VideoCallPreferences,
} from "@/client/video/videoCallPreferences";
import {
  addEditFormAttendees,
  buildChangedUpdatePayload,
  createClientIdempotencyKey,
  type EditEventFormState,
  isoToZonedDatetimeLocal,
  isValidCalendarDateKey,
  parseAttendeeEmailTokens,
  removeEditFormAttendee,
  setEditFormVideoCallMode,
  toggleEditFormAllDay,
  updateEditFormCustomConferenceUrl,
  updateEditFormEndLocal,
  updateEditFormStartLocal,
  zonedDatetimeLocalToIsoStrict,
} from "@/client/workspace/workspaceHelpers";
import type {
  AccountRecord,
  CalendarEventRecord,
  ResponseStatus,
  UpdateEventRequest,
  VideoCallMode,
} from "@/types/calendar";
import { WritebackError } from "../engine/errors";
import type { NativeThemeEdition } from "../theme/nativeTheme";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function splitLocalDateAndTime(localVal: string): {
  datePart: string;
  timePart: string;
} {
  const idx = localVal.indexOf("T");
  if (idx === -1) {
    return { datePart: localVal.trim(), timePart: "09:00" };
  }
  return {
    datePart: localVal.slice(0, idx).trim(),
    timePart: localVal.slice(idx + 1).trim() || "09:00",
  };
}

function resolveDisambiguateForEpochMs(
  epochMs: number,
  timeZone: string,
): "earlier" | "later" | undefined {
  const parts = getZonedParts(epochMs, timeZone);
  const minOfDay = parts.hour * 60 + parts.minute;
  const earlier = zonedDateTimeToMs(parts.dateKey, minOfDay, timeZone, "earlier");
  const later = zonedDateTimeToMs(parts.dateKey, minOfDay, timeZone, "later");
  if (earlier === later) return undefined;
  return Math.abs(epochMs - later) < Math.abs(epochMs - earlier)
    ? "later"
    : "earlier";
}

function stepEditLocalQuarterHour(params: {
  localValue: string;
  disambiguate?: "earlier" | "later";
  direction: 1 | -1;
  timeZone: string;
}): { nextLocal: string; nextDisambiguate?: "earlier" | "later" } | null {
  const strict = zonedDatetimeLocalToIsoStrict(params.localValue, params.timeZone, {
    disambiguate: params.disambiguate,
  });
  if (!strict.ok) return null;
  const curMs = Date.parse(strict.iso);
  const parts = getZonedParts(curMs, params.timeZone);
  const flooredMs = Math.floor(curMs / 60_000) * 60_000;
  const rem = ((parts.minute % 15) + 15) % 15;
  const nextMs =
    rem === 0
      ? flooredMs + params.direction * 15 * 60_000
      : params.direction === 1
        ? flooredMs + (15 - rem) * 60_000
        : flooredMs - rem * 60_000;

  return {
    nextLocal: isoToZonedDatetimeLocal(new Date(nextMs).toISOString(), params.timeZone),
    nextDisambiguate: resolveDisambiguateForEpochMs(nextMs, params.timeZone),
  };
}

function formatEditTimeDisplay(
  localValue: string,
  disambiguate: "earlier" | "later" | undefined,
  timeZone: string,
): string {
  const strict = zonedDatetimeLocalToIsoStrict(localValue, timeZone, {
    disambiguate,
  });
  if (!strict.ok) {
    return splitLocalDateAndTime(localValue).timePart;
  }
  return formatZonedTimeLabel(Date.parse(strict.iso), timeZone);
}

function statusDotColor(status: ResponseStatus): string {
  switch (status) {
    case "accepted":
      return "#34D399";
    case "tentative":
      return "#FBBF24";
    case "declined":
      return "#FB7185";
    default:
      return "#94A3B8";
  }
}

export interface EventEditSheetContentProps {
  theme: NativeThemeEdition;
  timeZone: string;
  form: EditEventFormState;
  liveRawRecord: CalendarEventRecord | null;
  calendarSummary: string | null;
  accounts: readonly AccountRecord[];
  events: readonly CalendarEventRecord[];
  videoPrefs: VideoCallPreferences;
  onChangeForm: (updater: (prev: EditEventFormState) => EditEventFormState) => void;
  onReloadFromRecord: (record: CalendarEventRecord) => void;
  onRefreshFromServer: () => Promise<void>;
  onSaveVideoPreferences: (nextPrefs: VideoCallPreferences) => Promise<void>;
  onSubmitUpdate: (
    form: EditEventFormState,
    diff: {
      payload: UpdateEventRequest;
      nextStartIso: string;
      nextEndIso: string;
    },
  ) => Promise<void>;
  onCancel: () => void;
  onCloseSheet: () => void;
  onFeedback?: (message: string, isError?: boolean) => void;
}

export function EventEditSheetContent({
  theme,
  timeZone: propTimeZone,
  form,
  liveRawRecord,
  calendarSummary,
  accounts,
  events,
  videoPrefs,
  onChangeForm,
  onReloadFromRecord,
  onRefreshFromServer,
  onSaveVideoPreferences,
  onSubmitUpdate,
  onCancel,
  onCloseSheet,
  onFeedback,
}: EventEditSheetContentProps) {
  const timeZone = form.initialTimeZone ?? propTimeZone;
  const [saving, setSaving] = useState(false);
  const [refreshingConflict, setRefreshingConflict] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [openTimeEndpoint, setOpenTimeEndpoint] = useState<"start" | "end" | null>(
    null,
  );
  const [typedClockText, setTypedClockText] = useState("");
  const [savingPreset, setSavingPreset] = useState(false);

  useEffect(() => {
    setErrorMessage(null);
    setConflictMessage(null);
    setOpenTimeEndpoint(null);
    setTypedClockText("");
  }, [form.modalEpoch]);

  const startParts = useMemo(
    () => splitLocalDateAndTime(form.startLocal),
    [form.startLocal],
  );
  const endParts = useMemo(
    () => splitLocalDateAndTime(form.endLocal),
    [form.endLocal],
  );

  const activeTimePickerDateKey =
    openTimeEndpoint === "start"
      ? startParts.datePart
      : openTimeEndpoint === "end"
        ? endParts.datePart
        : "";

  const quarterOptions = useMemo(
    () =>
      !form.isAllDay &&
      openTimeEndpoint !== null &&
      isValidCalendarDateKey(activeTimePickerDateKey)
        ? buildDayQuarterHourOptions(activeTimePickerDateKey, timeZone)
        : [],
    [activeTimePickerDateKey, form.isAllDay, openTimeEndpoint, timeZone],
  );

  const activeEndpointEpochMs = useMemo(() => {
    if (form.isAllDay || openTimeEndpoint === null) return null;
    const localVal =
      openTimeEndpoint === "start" ? form.startLocal : form.endLocal;
    const disamb =
      openTimeEndpoint === "start"
        ? form.startDisambiguate
        : form.endDisambiguate;
    const strict = zonedDatetimeLocalToIsoStrict(localVal, timeZone, {
      disambiguate: disamb,
    });
    return strict.ok ? Date.parse(strict.iso) : null;
  }, [
    form.endDisambiguate,
    form.endLocal,
    form.isAllDay,
    form.startDisambiguate,
    form.startLocal,
    openTimeEndpoint,
    timeZone,
  ]);

  const allSuggestions = useMemo(
    () => buildAttendeeSuggestions([...events], [...accounts]),
    [accounts, events],
  );

  const guestSuggestions = useMemo<AttendeeSuggestion[]>(() => {
    const q = form.attendeeInput.trim();
    if (!q) return [];
    const excluded = form.organizerEmail
      ? [form.organizerEmail, ...form.guestEmails]
      : form.guestEmails;
    return filterAttendeeSuggestions(allSuggestions, q, excluded, 5);
  }, [allSuggestions, form.attendeeInput, form.guestEmails, form.organizerEmail]);

  const stepEndpointDate = (endpoint: "start" | "end", deltaDays: -1 | 1) => {
    const currentDate =
      endpoint === "start" ? startParts.datePart : endParts.datePart;
    if (!isValidCalendarDateKey(currentDate)) {
      setErrorMessage("Enter a valid YYYY-MM-DD date before stepping days.");
      return;
    }
    setErrorMessage(null);
    void Haptics.selectionAsync().catch(() => {});
    const nextDate = addDaysToDateKey(currentDate, deltaDays);
    if (form.isAllDay) {
      onChangeForm((prev) =>
        endpoint === "start"
          ? updateEditFormStartLocal(prev, nextDate, timeZone)
          : updateEditFormEndLocal(prev, nextDate, timeZone),
      );
      return;
    }
    const timePart = endpoint === "start" ? startParts.timePart : endParts.timePart;
    onChangeForm((prev) =>
      endpoint === "start"
        ? updateEditFormStartLocal(prev, `${nextDate}T${timePart}`, timeZone)
        : updateEditFormEndLocal(prev, `${nextDate}T${timePart}`, timeZone),
    );
  };

  const stepEndpointQuarterHour = (
    endpoint: "start" | "end",
    direction: -1 | 1,
  ) => {
    const localValue = endpoint === "start" ? form.startLocal : form.endLocal;
    const disamb =
      endpoint === "start" ? form.startDisambiguate : form.endDisambiguate;
    const stepped = stepEditLocalQuarterHour({
      localValue,
      disambiguate: disamb,
      direction,
      timeZone,
    });
    if (!stepped) {
      setErrorMessage("Enter a valid date and time before stepping.");
      return;
    }
    setErrorMessage(null);
    void Haptics.selectionAsync().catch(() => {});
    onChangeForm((prev) =>
      endpoint === "start"
        ? updateEditFormStartLocal(
            prev,
            stepped.nextLocal,
            timeZone,
            stepped.nextDisambiguate,
          )
        : updateEditFormEndLocal(
            prev,
            stepped.nextLocal,
            timeZone,
            stepped.nextDisambiguate,
          ),
    );
    if (openTimeEndpoint === endpoint) {
      setTypedClockText(
        formatEditTimeDisplay(
          stepped.nextLocal,
          stepped.nextDisambiguate,
          timeZone,
        ),
      );
    }
  };

  const resolveTypedClockForm = (
    baseForm: EditEventFormState,
    endpoint: "start" | "end",
  ):
    | { ok: true; nextForm: EditEventFormState }
    | { ok: false; error: string } => {
    const baseParts = splitLocalDateAndTime(
      endpoint === "start" ? baseForm.startLocal : baseForm.endLocal,
    );
    const datePart = baseParts.datePart;
    if (!isValidCalendarDateKey(datePart)) {
      return { ok: false, error: "Enter a valid YYYY-MM-DD date first." };
    }
    const preferred =
      (endpoint === "start"
        ? baseForm.startDisambiguate
        : baseForm.endDisambiguate) ?? "earlier";
    const parsed = parseQuickCreateTimeInput(
      typedClockText,
      datePart,
      timeZone,
      preferred,
    );
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const hh = pad2(Math.floor(parsed.minuteOfDay / 60));
    const mm = pad2(parsed.minuteOfDay % 60);
    const nextLocal = `${datePart}T${hh}:${mm}`;
    const nextForm =
      endpoint === "start"
        ? updateEditFormStartLocal(
            baseForm,
            nextLocal,
            timeZone,
            parsed.disambiguate,
          )
        : updateEditFormEndLocal(
            baseForm,
            nextLocal,
            timeZone,
            parsed.disambiguate,
          );
    return { ok: true, nextForm };
  };

  const commitTypedClock = (endpoint: "start" | "end"): boolean => {
    const resolved = resolveTypedClockForm(form, endpoint);
    if (!resolved.ok) {
      setErrorMessage(resolved.error);
      return false;
    }
    setErrorMessage(null);
    onChangeForm(() => resolved.nextForm);
    setOpenTimeEndpoint(null);
    return true;
  };

  const handleSave = async () => {
    if (saving) return;
    setErrorMessage(null);
    setConflictMessage(null);

    let effectiveForm = form;
    if (openTimeEndpoint !== null && typedClockText.trim()) {
      const resolved = resolveTypedClockForm(form, openTimeEndpoint);
      if (!resolved.ok) {
        setErrorMessage(resolved.error);
        return;
      }
      effectiveForm = resolved.nextForm;
      onChangeForm(() => effectiveForm);
      setOpenTimeEndpoint(null);
    }

    const diff = buildChangedUpdatePayload(effectiveForm, timeZone);
    if ("error" in diff) {
      setErrorMessage(diff.error);
      return;
    }
    if (!diff.changed) {
      onCancel();
      return;
    }

    setSaving(true);
    try {
      await onSubmitUpdate(effectiveForm, diff);
    } catch (err) {
      if (err instanceof WritebackError && err.status === 409) {
        setConflictMessage(err.message);
      } else {
        setErrorMessage(
          err instanceof Error ? err.message : "Failed saving event changes.",
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSaveCustomRoomPreset = async () => {
    if (savingPreset) return;
    const upserted = upsertVideoCallPreset(videoPrefs, {
      url: form.customConferenceUrl,
    });
    if (!upserted.ok) {
      setErrorMessage(upserted.error);
      return;
    }
    setSavingPreset(true);
    setErrorMessage(null);
    try {
      await onSaveVideoPreferences(upserted.prefs);
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success,
      ).catch(() => {});
      onFeedback?.(`Saved "${upserted.preset.label}" room preset.`);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed saving room preset.",
      );
    } finally {
      setSavingPreset(false);
    }
  };

  const isDeletedLive =
    !liveRawRecord ||
    liveRawRecord.deletedAt !== null ||
    liveRawRecord.status === "cancelled";
  const hasNewerCachedVersion =
    !isDeletedLive &&
    (liveRawRecord.etag !== form.baselineEtag ||
      liveRawRecord.changeSeq !== form.baselineChangeSeq);

  const normalizedCustomUrl = normalizeHttpsConferenceUrl(
    form.customConferenceUrl,
  );
  const canSaveNewPreset =
    Boolean(normalizedCustomUrl) &&
    (normalizedCustomUrl?.length ?? 0) <= MAX_CONFERENCE_URL_LENGTH &&
    !videoPrefs.presets.some((p) => p.url === normalizedCustomUrl);

  const isTargetRecurring = Boolean(form.isRecurring);

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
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
        <Pressable
          testID="edit-event-cancel-btn"
          accessibilityRole="button"
          disabled={saving}
          onPress={onCancel}
          style={[
            styles.headerPillBtn,
            {
              backgroundColor: theme.canvas.headerControlBg,
              borderColor: theme.canvas.headerControlBorder,
            },
          ]}
        >
          <Text style={[styles.headerPillText, { color: theme.canvas.headerInk }]}>
            Cancel
          </Text>
        </Pressable>

        <View style={styles.headerCenter}>
          <Text
            numberOfLines={1}
            style={[styles.headerTitle, { color: theme.canvas.headerInk }]}
          >
            Edit Event
          </Text>
          <Text
            numberOfLines={1}
            style={[styles.headerSubtitle, { color: theme.canvas.headerMuted }]}
          >
            {form.participation.shortLabel}
            {calendarSummary ? ` · ${calendarSummary}` : ""}
          </Text>
        </View>

        <Pressable
          testID="edit-event-save-btn"
          accessibilityRole="button"
          disabled={saving}
          onPress={() => {
            void handleSave();
          }}
          style={[styles.savePillBtn, { backgroundColor: theme.canvas.ctaBg }]}
        >
          {saving ? (
            <ActivityIndicator size="small" color={theme.canvas.ctaInk} />
          ) : (
            <Text style={[styles.savePillText, { color: theme.canvas.ctaInk }]}>
              Save
            </Text>
          )}
        </Pressable>
      </View>

      <ScrollView
        testID="event-edit-sheet"
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        {/* Stale-Base / 409 Conflict Banner (Preserves Draft Until User Chooses) */}
        {conflictMessage ? (
          <View testID="edit-conflict-banner" style={styles.conflictCard}>
            <Text style={styles.conflictTitle}>
              {isDeletedLive
                ? "EVENT WAS DELETED IN BACKGROUND"
                : "NEWER VERSION DETECTED"}
            </Text>
            <Text style={styles.conflictBody}>
              {isDeletedLive
                ? "This event was removed on Google Calendar while you were editing. Your draft is still visible below."
                : conflictMessage}
            </Text>
            <View style={styles.conflictActionsRow}>
              {isDeletedLive ? (
                <Pressable
                  testID="edit-conflict-close-btn"
                  accessibilityRole="button"
                  onPress={onCloseSheet}
                  style={styles.conflictBtn}
                >
                  <Text style={styles.conflictBtnText}>Close Editor</Text>
                </Pressable>
              ) : hasNewerCachedVersion && liveRawRecord ? (
                <Pressable
                  testID="edit-conflict-reload-btn"
                  accessibilityRole="button"
                  onPress={() => {
                    setConflictMessage(null);
                    setErrorMessage(null);
                    onReloadFromRecord(liveRawRecord);
                  }}
                  style={styles.conflictBtn}
                >
                  <Text style={styles.conflictBtnText}>Reload Latest Event</Text>
                </Pressable>
              ) : (
                <Pressable
                  testID="edit-conflict-sync-btn"
                  accessibilityRole="button"
                  disabled={refreshingConflict}
                  onPress={async () => {
                    setRefreshingConflict(true);
                    try {
                      await onRefreshFromServer();
                    } finally {
                      setRefreshingConflict(false);
                    }
                  }}
                  style={styles.conflictBtn}
                >
                  {refreshingConflict ? (
                    <ActivityIndicator size="small" color="#111827" />
                  ) : (
                    <Text style={styles.conflictBtnText}>Sync & Refresh</Text>
                  )}
                </Pressable>
              )}
            </View>
          </View>
        ) : null}

        {errorMessage ? (
          <View testID="edit-event-error-banner" style={styles.errorBanner}>
            <Text style={styles.errorText}>{errorMessage}</Text>
          </View>
        ) : null}

        {/* Title */}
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
            TITLE
          </Text>
          <TextInput
            testID="edit-title-input"
            value={form.title}
            editable={!saving}
            onChangeText={(txt) => {
              if (errorMessage) setErrorMessage(null);
              onChangeForm((prev) => ({
                ...prev,
                idempotencyKey: createClientIdempotencyKey(),
                title: txt,
              }));
            }}
            placeholder="Event title"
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
        </View>

        {/* All-Day Toggle & Start / End Date & 15m Time Pickers */}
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
            <Text style={[styles.fieldTitle, { color: theme.canvas.panelInk }]}>
              All-day
            </Text>
            <Switch
              testID="edit-all-day-switch"
              value={form.isAllDay}
              disabled={saving}
              onValueChange={(nextVal) => {
                void Haptics.selectionAsync().catch(() => {});
                setOpenTimeEndpoint(null);
                setErrorMessage(null);
                onChangeForm((prev) =>
                  toggleEditFormAllDay(prev, nextVal, timeZone),
                );
              }}
            />
          </View>

          {(["start", "end"] as const).map((endpoint) => {
            const isStart = endpoint === "start";
            const parts = isStart ? startParts : endParts;
            const localVal = isStart ? form.startLocal : form.endLocal;
            const disamb = isStart
              ? form.startDisambiguate
              : form.endDisambiguate;
            const pickerOpen = openTimeEndpoint === endpoint;

            return (
              <View
                key={endpoint}
                style={[
                  styles.timingBlock,
                  {
                    backgroundColor: theme.canvas.subtleBg,
                    borderColor: theme.canvas.subtleBorder,
                  },
                ]}
              >
                <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
                  {isStart ? "STARTS" : "ENDS"} ({timeZone})
                </Text>

                {/* Date Stepper + YYYY-MM-DD Input */}
                <View style={styles.dateControlRow}>
                  <Pressable
                    testID={`edit-${endpoint}-date-prev`}
                    accessibilityRole="button"
                    disabled={saving}
                    onPress={() => stepEndpointDate(endpoint, -1)}
                    style={[
                      styles.miniStepBtn,
                      {
                        backgroundColor: theme.canvas.panelBg,
                        borderColor: theme.canvas.panelBorder,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.miniStepText,
                        { color: theme.canvas.panelInk },
                      ]}
                    >
                      −1d
                    </Text>
                  </Pressable>

                  <TextInput
                    testID={`edit-${endpoint}-date-input`}
                    value={parts.datePart}
                    editable={!saving}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="YYYY-MM-DD"
                    placeholderTextColor={theme.canvas.inputPlaceholder}
                    onChangeText={(nextDateTxt) => {
                      if (errorMessage) setErrorMessage(null);
                      const clean = nextDateTxt.trim();
                      const combined = form.isAllDay
                        ? clean
                        : `${clean}T${parts.timePart}`;
                      onChangeForm((prev) =>
                        isStart
                          ? updateEditFormStartLocal(prev, combined, timeZone)
                          : updateEditFormEndLocal(prev, combined, timeZone),
                      );
                    }}
                    style={[
                      styles.dateInput,
                      {
                        backgroundColor: theme.canvas.inputBg,
                        color: theme.canvas.inputInk,
                        borderColor: isValidCalendarDateKey(parts.datePart)
                          ? theme.canvas.inputBorder
                          : "rgba(244, 63, 94, 0.65)",
                        fontFamily: theme.typography.monoFontFamily,
                      },
                    ]}
                  />

                  <Pressable
                    testID={`edit-${endpoint}-date-next`}
                    accessibilityRole="button"
                    disabled={saving}
                    onPress={() => stepEndpointDate(endpoint, 1)}
                    style={[
                      styles.miniStepBtn,
                      {
                        backgroundColor: theme.canvas.panelBg,
                        borderColor: theme.canvas.panelBorder,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.miniStepText,
                        { color: theme.canvas.panelInk },
                      ]}
                    >
                      +1d
                    </Text>
                  </Pressable>
                </View>

                {/* Timed Quarter-Hour Controls */}
                {!form.isAllDay ? (
                  <View style={styles.timeControlRow}>
                    <Pressable
                      testID={`edit-${endpoint}-time-prev`}
                      accessibilityRole="button"
                      disabled={saving}
                      onPress={() => stepEndpointQuarterHour(endpoint, -1)}
                      style={[
                        styles.miniStepBtn,
                        {
                          backgroundColor: theme.canvas.panelBg,
                          borderColor: theme.canvas.panelBorder,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.miniStepText,
                          { color: theme.canvas.panelInk },
                        ]}
                      >
                        −15m
                      </Text>
                    </Pressable>

                    <Pressable
                      testID={`edit-${endpoint}-time-badge`}
                      accessibilityRole="button"
                      disabled={saving}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        if (pickerOpen) {
                          setOpenTimeEndpoint(null);
                        } else {
                          setOpenTimeEndpoint(endpoint);
                          setTypedClockText(
                            formatEditTimeDisplay(localVal, disamb, timeZone),
                          );
                        }
                      }}
                      style={[
                        styles.timeBadgeBtn,
                        {
                          backgroundColor: pickerOpen
                            ? theme.canvas.selectedRowBg
                            : theme.canvas.panelBg,
                          borderColor: pickerOpen
                            ? theme.canvas.focusRing
                            : theme.canvas.panelBorder,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.timeBadgeText,
                          {
                            color: pickerOpen
                              ? theme.canvas.selectedRowInk
                              : theme.canvas.panelInk,
                            fontFamily: theme.typography.monoFontFamily,
                          },
                        ]}
                      >
                        {formatEditTimeDisplay(localVal, disamb, timeZone)} ▾
                      </Text>
                    </Pressable>

                    <Pressable
                      testID={`edit-${endpoint}-time-next`}
                      accessibilityRole="button"
                      disabled={saving}
                      onPress={() => stepEndpointQuarterHour(endpoint, 1)}
                      style={[
                        styles.miniStepBtn,
                        {
                          backgroundColor: theme.canvas.panelBg,
                          borderColor: theme.canvas.panelBorder,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.miniStepText,
                          { color: theme.canvas.panelInk },
                        ]}
                      >
                        +15m
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {/* Expandable Typed Time + DST-Aware 15m Option Strip */}
                {!form.isAllDay && pickerOpen ? (
                  <View style={styles.inlineQuarterPicker}>
                    <View style={styles.typedClockRow}>
                      <TextInput
                        testID={`edit-${endpoint}-clock-input`}
                        value={typedClockText}
                        onChangeText={(txt) => {
                          setTypedClockText(txt);
                          if (errorMessage) setErrorMessage(null);
                        }}
                        onSubmitEditing={() => commitTypedClock(endpoint)}
                        placeholder="e.g. 3:15 PM or 15:15"
                        placeholderTextColor={theme.canvas.inputPlaceholder}
                        style={[
                          styles.dateInput,
                          {
                            backgroundColor: theme.canvas.inputBg,
                            color: theme.canvas.inputInk,
                            borderColor: theme.canvas.inputBorder,
                            fontFamily: theme.typography.monoFontFamily,
                          },
                        ]}
                      />
                      <Pressable
                        testID={`edit-${endpoint}-clock-apply`}
                        accessibilityRole="button"
                        onPress={() => commitTypedClock(endpoint)}
                        style={[
                          styles.applyClockBtn,
                          { backgroundColor: theme.canvas.ctaBg },
                        ]}
                      >
                        <Text
                          style={[
                            styles.applyClockText,
                            { color: theme.canvas.ctaInk },
                          ]}
                        >
                          Apply
                        </Text>
                      </Pressable>
                    </View>

                    {quarterOptions.length > 0 ? (
                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        keyboardShouldPersistTaps="handled"
                        contentContainerStyle={styles.quarterStrip}
                      >
                        {quarterOptions.map((opt) => {
                          const isSelected =
                            activeEndpointEpochMs !== null &&
                            opt.epochMs === activeEndpointEpochMs;
                          return (
                            <Pressable
                              key={opt.key}
                              testID={`edit-${endpoint}-qopt-${opt.key}`}
                              accessibilityRole="button"
                              onPress={() => {
                                void Haptics.selectionAsync().catch(() => {});
                                const hh = pad2(Math.floor(opt.minuteOfDay / 60));
                                const mm = pad2(opt.minuteOfDay % 60);
                                const nextLocal = `${opt.dateKey}T${hh}:${mm}`;
                                setErrorMessage(null);
                                onChangeForm((prev) =>
                                  isStart
                                    ? updateEditFormStartLocal(
                                        prev,
                                        nextLocal,
                                        timeZone,
                                        opt.disambiguate,
                                      )
                                    : updateEditFormEndLocal(
                                        prev,
                                        nextLocal,
                                        timeZone,
                                        opt.disambiguate,
                                      ),
                                );
                                setOpenTimeEndpoint(null);
                              }}
                              style={[
                                styles.quarterOptBtn,
                                {
                                  backgroundColor: isSelected
                                    ? theme.canvas.selectedRowBg
                                    : theme.canvas.panelBg,
                                  borderColor: isSelected
                                    ? theme.canvas.selectedRowBorder
                                    : theme.canvas.panelBorder,
                                },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.quarterOptText,
                                  {
                                    color: isSelected
                                      ? theme.canvas.selectedRowInk
                                      : theme.canvas.panelInk,
                                    fontFamily: theme.typography.monoFontFamily,
                                  },
                                ]}
                              >
                                {opt.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </ScrollView>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>

        {/* Video Call Mode: None / Google Meet / Custom Link + Saved Presets */}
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
              VIDEO CALL
            </Text>
            {form.videoCallMode === "custom_url" && normalizedCustomUrl ? (
              <Text style={[styles.providerLabel, { color: theme.canvas.panelInk }]}>
                {detectConferenceProvider(normalizedCustomUrl)}
              </Text>
            ) : null}
          </View>

          <View style={styles.segmentedRow}>
            {(
              [
                { mode: "none", label: "None" },
                { mode: "google_meet", label: "Google Meet" },
                { mode: "custom_url", label: "Custom Link" },
              ] as const satisfies ReadonlyArray<{
                mode: VideoCallMode;
                label: string;
              }>
            ).map((opt) => {
              const active = form.videoCallMode === opt.mode;
              return (
                <Pressable
                  key={opt.mode}
                  testID={`edit-video-mode-${opt.mode}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  disabled={saving}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    setErrorMessage(null);
                    onChangeForm((prev) => setEditFormVideoCallMode(prev, opt.mode));
                  }}
                  style={[
                    styles.segmentBtn,
                    {
                      backgroundColor: active
                        ? opt.mode === "none"
                          ? theme.canvas.selectedRowBg
                          : theme.palette.slot.fill
                        : theme.canvas.subtleBg,
                      borderColor: active
                        ? opt.mode === "none"
                          ? theme.canvas.selectedRowBorder
                          : theme.palette.slot.border
                        : theme.canvas.subtleBorder,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.segmentBtnText,
                      {
                        color: active
                          ? opt.mode === "none"
                            ? theme.canvas.selectedRowInk
                            : theme.palette.slot.ink
                          : theme.canvas.panelMuted,
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {form.videoCallMode === "google_meet" ? (
            <View
              style={[
                styles.meetInfoBox,
                {
                  backgroundColor: theme.palette.slot.fill,
                  borderColor: theme.palette.slot.border,
                },
              ]}
            >
              {form.initialVideoCallMode === "google_meet" &&
              sanitizeExternalUrl(form.initialConferenceUrl) ? (
                <View style={styles.rowBetween}>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.meetUrlText,
                      {
                        color: theme.palette.slot.ink,
                        fontFamily: theme.typography.monoFontFamily,
                      },
                    ]}
                  >
                    {form.initialConferenceUrl!.replace(/^https:\/\//i, "")}
                  </Text>
                  <View style={styles.inlineLinkBtns}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        void Clipboard.setStringAsync(
                          form.initialConferenceUrl!,
                        ).then(() => {
                          onFeedback?.("Copied Google Meet link.");
                        });
                      }}
                      style={[
                        styles.smallLinkBtn,
                        {
                          backgroundColor: theme.canvas.panelBg,
                          borderColor: theme.canvas.panelBorder,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.smallLinkBtnText,
                          { color: theme.canvas.panelInk },
                        ]}
                      >
                        Copy
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        const safe = sanitizeExternalUrl(
                          form.initialConferenceUrl,
                        );
                        if (safe) {
                          void Linking.openURL(safe).catch(() =>
                            onFeedback?.("Unable to open Meet link.", true),
                          );
                        }
                      }}
                      style={[
                        styles.smallLinkBtn,
                        {
                          backgroundColor: theme.canvas.ctaBg,
                          borderColor: theme.canvas.ctaBg,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.smallLinkBtnText,
                          { color: theme.canvas.ctaInk },
                        ]}
                      >
                        Join ↗
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <Text
                  style={[styles.meetHintText, { color: theme.palette.slot.ink }]}
                >
                  A new Google Meet room will be created when you save.
                </Text>
              )}
            </View>
          ) : null}

          {form.videoCallMode === "custom_url" ? (
            <View style={styles.customVideoGroup}>
              {videoPrefs.presets.length > 0 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.quarterStrip}
                >
                  {videoPrefs.presets.map((preset) => {
                    const selected =
                      form.customConferenceUrl.trim() === preset.url;
                    return (
                      <Pressable
                        key={preset.id}
                        testID={`edit-preset-chip-${preset.id}`}
                        accessibilityRole="button"
                        onPress={() => {
                          void Haptics.selectionAsync().catch(() => {});
                          setErrorMessage(null);
                          onChangeForm((prev) =>
                            updateEditFormCustomConferenceUrl(prev, preset.url),
                          );
                        }}
                        style={[
                          styles.quarterOptBtn,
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
                        <Text
                          style={[
                            styles.quarterOptText,
                            {
                              color: selected
                                ? theme.palette.slot.ink
                                : theme.canvas.panelInk,
                            },
                          ]}
                        >
                          {preset.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}

              <View style={styles.typedClockRow}>
                <TextInput
                  testID="edit-custom-video-url-input"
                  value={form.customConferenceUrl}
                  editable={!saving}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="https://zoom.us/j/... or Teams / Webex URL"
                  placeholderTextColor={theme.canvas.inputPlaceholder}
                  onChangeText={(val) => {
                    if (errorMessage) setErrorMessage(null);
                    onChangeForm((prev) =>
                      updateEditFormCustomConferenceUrl(prev, val),
                    );
                  }}
                  style={[
                    styles.dateInput,
                    {
                      backgroundColor: theme.canvas.inputBg,
                      color: theme.canvas.inputInk,
                      borderColor: theme.canvas.inputBorder,
                      fontFamily: theme.typography.monoFontFamily,
                    },
                  ]}
                />
                {canSaveNewPreset ? (
                  <Pressable
                    testID="edit-save-room-preset-btn"
                    accessibilityRole="button"
                    disabled={savingPreset}
                    onPress={() => {
                      void handleSaveCustomRoomPreset();
                    }}
                    style={[
                      styles.applyClockBtn,
                      { backgroundColor: theme.canvas.ctaBg },
                    ]}
                  >
                    <Text
                      style={[
                        styles.applyClockText,
                        { color: theme.canvas.ctaInk },
                      ]}
                    >
                      Save Room
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>

        {/* Guests & Suggestions */}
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
            GUESTS ({form.guestEmails.length})
          </Text>

          <View style={styles.guestChipsWrap}>
            {form.organizerEmail ? (
              <View
                style={[
                  styles.guestChip,
                  {
                    backgroundColor: theme.canvas.subtleBg,
                    borderColor: theme.canvas.subtleBorder,
                  },
                ]}
              >
                <View
                  style={[styles.statusDot, { backgroundColor: "#34D399" }]}
                />
                <Text
                  numberOfLines={1}
                  style={[styles.guestChipText, { color: theme.canvas.panelInk }]}
                >
                  {form.organizerDisplayName || form.organizerEmail} (Org)
                </Text>
              </View>
            ) : null}

            {form.guestEmails.map((email) => {
              const meta = form.attendeeMetaByEmail[email];
              const status = meta?.responseStatus ?? "needsAction";
              return (
                <Pressable
                  key={email}
                  testID={`edit-remove-guest-${email}`}
                  accessibilityRole="button"
                  disabled={saving}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    onChangeForm((prev) => removeEditFormAttendee(prev, email));
                  }}
                  style={[
                    styles.guestChip,
                    {
                      backgroundColor: theme.canvas.subtleBg,
                      borderColor: theme.canvas.subtleBorder,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.statusDot,
                      { backgroundColor: statusDotColor(status) },
                    ]}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.guestChipText,
                      { color: theme.canvas.panelInk },
                    ]}
                  >
                    {meta?.displayName
                      ? `${meta.displayName} <${email}>`
                      : email}{" "}
                    ×
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={styles.typedClockRow}>
            <TextInput
              testID="edit-guest-input"
              value={form.attendeeInput}
              editable={!saving}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              placeholder="Add guest name or email…"
              placeholderTextColor={theme.canvas.inputPlaceholder}
              onChangeText={(val) => {
                if (errorMessage) setErrorMessage(null);
                if (/[,;\n]/.test(val)) {
                  const parts = val.split(/[,;\n]+/);
                  const trailing = parts.pop() ?? "";
                  const parsed = parseAttendeeEmailTokens(parts.join(","));
                  if (parsed.invalid.length > 0) {
                    setErrorMessage(
                      `Invalid attendee email: ${parsed.invalid.join(", ")}`,
                    );
                    onChangeForm((prev) => ({ ...prev, attendeeInput: val }));
                    return;
                  }
                  onChangeForm((prev) => {
                    const added =
                      parsed.emails.length > 0
                        ? addEditFormAttendees(prev, parsed.emails)
                        : prev;
                    return { ...added, attendeeInput: trailing };
                  });
                  return;
                }
                onChangeForm((prev) => ({ ...prev, attendeeInput: val }));
              }}
              onSubmitEditing={() => {
                const trimmed = form.attendeeInput.trim();
                if (!trimmed) return;
                const parsed = parseAttendeeEmailTokens(trimmed);
                if (parsed.emails.length > 0 && parsed.invalid.length === 0) {
                  setErrorMessage(null);
                  onChangeForm((prev) =>
                    addEditFormAttendees(prev, parsed.emails),
                  );
                  return;
                }
                if (guestSuggestions.length > 0) {
                  setErrorMessage(null);
                  onChangeForm((prev) =>
                    addEditFormAttendees(prev, [guestSuggestions[0]]),
                  );
                  return;
                }
                if (parsed.invalid.length > 0) {
                  setErrorMessage(
                    `Invalid attendee email: ${parsed.invalid.join(", ")}`,
                  );
                }
              }}
              style={[
                styles.dateInput,
                {
                  backgroundColor: theme.canvas.inputBg,
                  color: theme.canvas.inputInk,
                  borderColor: theme.canvas.inputBorder,
                },
              ]}
            />

            {form.attendeeInput.trim() ? (
              <Pressable
                testID="edit-add-guest-btn"
                accessibilityRole="button"
                onPress={() => {
                  const parsed = parseAttendeeEmailTokens(form.attendeeInput);
                  if (parsed.invalid.length > 0) {
                    setErrorMessage(
                      `Invalid attendee email: ${parsed.invalid.join(", ")}`,
                    );
                    return;
                  }
                  if (parsed.emails.length > 0) {
                    onChangeForm((prev) =>
                      addEditFormAttendees(prev, parsed.emails),
                    );
                  }
                }}
                style={[
                  styles.applyClockBtn,
                  { backgroundColor: theme.canvas.ctaBg },
                ]}
              >
                <Text
                  style={[styles.applyClockText, { color: theme.canvas.ctaInk }]}
                >
                  Add
                </Text>
              </Pressable>
            ) : null}
          </View>

          {guestSuggestions.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.quarterStrip}
            >
              {guestSuggestions.map((s) => (
                <Pressable
                  key={s.email}
                  testID={`edit-guest-suggestion-${s.email}`}
                  accessibilityRole="button"
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    onChangeForm((prev) => addEditFormAttendees(prev, [s]));
                  }}
                  style={[
                    styles.quarterOptBtn,
                    {
                      backgroundColor: theme.canvas.selectedRowBg,
                      borderColor: theme.canvas.selectedRowBorder,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.quarterOptText,
                      { color: theme.canvas.selectedRowInk },
                    ]}
                  >
                    + {s.displayName ? `${s.displayName} <${s.email}>` : s.email}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}
        </View>

        {/* Location & Description */}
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
          <TextInput
            testID="edit-location-input"
            value={form.location}
            editable={!saving}
            placeholder="Add room or street address"
            placeholderTextColor={theme.canvas.inputPlaceholder}
            onChangeText={(txt) =>
              onChangeForm((prev) => ({
                ...prev,
                idempotencyKey: createClientIdempotencyKey(),
                location: txt,
              }))
            }
            style={[
              styles.input,
              {
                backgroundColor: theme.canvas.inputBg,
                color: theme.canvas.inputInk,
                borderColor: theme.canvas.inputBorder,
              },
            ]}
          />

          <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
            DESCRIPTION
          </Text>
          <TextInput
            testID="edit-description-input"
            value={form.description}
            editable={!saving}
            multiline
            numberOfLines={4}
            textAlignVertical="top"
            placeholder="Notes or agenda"
            placeholderTextColor={theme.canvas.inputPlaceholder}
            onChangeText={(txt) =>
              onChangeForm((prev) => ({
                ...prev,
                idempotencyKey: createClientIdempotencyKey(),
                description: txt,
              }))
            }
            style={[
              styles.input,
              styles.multilineInput,
              {
                backgroundColor: theme.canvas.inputBg,
                color: theme.canvas.inputInk,
                borderColor: theme.canvas.inputBorder,
              },
            ]}
          />
        </View>

        {/* Recurrence Scope Selector (Strictly from Selected Copy's Raw Recurrence Identity) */}
        {isTargetRecurring ? (
          <View
            testID="edit-recurrence-scope-panel"
            style={[
              styles.panel,
              {
                backgroundColor: theme.canvas.panelBg,
                borderColor: theme.canvas.panelBorder,
              },
            ]}
          >
            <Text style={[styles.eyebrow, { color: theme.canvas.panelMuted }]}>
              APPLY RECURRING CHANGE TO
            </Text>
            <View style={styles.segmentedRow}>
              {(
                [
                  { id: "single", label: "This event" },
                  { id: "following", label: "This & following" },
                ] as const
              ).map((opt) => {
                const selected = form.scope === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    testID={`edit-scope-${opt.id}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    disabled={saving}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      onChangeForm((prev) => ({
                        ...prev,
                        idempotencyKey: createClientIdempotencyKey(),
                        scope: opt.id,
                      }));
                    }}
                    style={[
                      styles.segmentBtn,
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
                    <Text
                      style={[
                        styles.segmentBtnText,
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
          </View>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  headerCenter: {
    flex: 1,
    alignItems: "center",
  },
  headerTitle: {
    fontSize: 15.5,
    fontWeight: "700",
  },
  headerSubtitle: {
    fontSize: 11,
    marginTop: 1,
  },
  headerPillBtn: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  headerPillText: {
    fontSize: 12,
    fontWeight: "700",
  },
  savePillBtn: {
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 6,
    minWidth: 58,
    alignItems: "center",
    justifyContent: "center",
  },
  savePillText: {
    fontSize: 12,
    fontWeight: "700",
  },
  content: {
    padding: 16,
    gap: 13,
    paddingBottom: 42,
  },
  conflictCard: {
    backgroundColor: "rgba(245, 158, 11, 0.16)",
    borderColor: "rgba(245, 158, 11, 0.65)",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 7,
  },
  conflictTitle: {
    color: "#FDE68A",
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 0.7,
  },
  conflictBody: {
    color: "#FEF3C7",
    fontSize: 12,
    lineHeight: 16,
  },
  conflictActionsRow: {
    flexDirection: "row",
    gap: 8,
    marginTop: 2,
  },
  conflictBtn: {
    backgroundColor: "#F59E0B",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: "center",
  },
  conflictBtnText: {
    color: "#111827",
    fontSize: 12,
    fontWeight: "800",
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
    padding: 13,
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
  fieldTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  input: {
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 11,
    paddingVertical: 9,
    fontSize: 13,
  },
  multilineInput: {
    minHeight: 82,
  },
  timingBlock: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 8,
  },
  dateControlRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  timeControlRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  miniStepBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  miniStepText: {
    fontSize: 11.5,
    fontWeight: "700",
  },
  dateInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12.5,
  },
  timeBadgeBtn: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 10,
    alignItems: "center",
  },
  timeBadgeText: {
    fontSize: 12.5,
    fontWeight: "700",
  },
  inlineQuarterPicker: {
    gap: 7,
    paddingTop: 2,
  },
  typedClockRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  applyClockBtn: {
    borderRadius: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  applyClockText: {
    fontSize: 11.5,
    fontWeight: "700",
  },
  quarterStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  quarterOptBtn: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  quarterOptText: {
    fontSize: 11,
    fontWeight: "700",
  },
  providerLabel: {
    fontSize: 11,
    fontWeight: "700",
  },
  segmentedRow: {
    flexDirection: "row",
    gap: 7,
  },
  segmentBtn: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 9,
    paddingVertical: 8,
    paddingHorizontal: 8,
    alignItems: "center",
  },
  segmentBtnText: {
    fontSize: 11.5,
    fontWeight: "700",
  },
  meetInfoBox: {
    borderWidth: 1,
    borderRadius: 9,
    padding: 9,
  },
  meetUrlText: {
    flex: 1,
    fontSize: 11,
    fontWeight: "600",
  },
  meetHintText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  inlineLinkBtns: {
    flexDirection: "row",
    gap: 6,
  },
  smallLinkBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  smallLinkBtnText: {
    fontSize: 10.5,
    fontWeight: "700",
  },
  customVideoGroup: {
    gap: 7,
  },
  guestChipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  guestChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
    maxWidth: "100%",
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  guestChipText: {
    fontSize: 11.5,
    fontWeight: "600",
    flexShrink: 1,
  },
});
