import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
} from "react-native";
import * as Haptics from "expo-haptics";
import { detectConferenceProvider } from "@/client/layout/safeLinks";
import {
  type AttendeeSuggestion,
  buildAttendeeSuggestions,
  buildDayQuarterHourOptions,
  commitPendingQuickCreateTime,
  createSlotReselectionTimingState,
  draftToCreateEventRequest,
  escapeQuickCreateTimeEditor,
  evaluateQuickCreateTiming,
  filterAttendeeSuggestions,
  formatPreviewTimeRange,
  INITIAL_QUICK_CREATE_TIMING_STATE,
  openQuickCreateTimeEditor,
  type ParsedQuickEventDraft,
  parseQuickEvent,
  type QuarterHourTimeOption,
  type QuickCreateTimingState,
  reconcileQuickCreateTimingOnInput,
  selectQuickCreateTimeOption,
  stepQuickCreateTimingState,
} from "@/client/nlp";
import {
  formatQuickCreateVideoPill,
  MAX_CONFERENCE_URL_LENGTH,
  type QuickCreateVideoSelection,
  resolveEffectiveQuickCreateVideo,
  resolvePreferredVideoSelection,
  type VideoCallPreferences,
} from "@/client/video/videoCallPreferences";
import {
  createClientIdempotencyKey,
  parseAttendeeEmailTokens,
} from "@/client/workspace/workspaceHelpers";
import type {
  AccountRecord,
  CalendarEventRecord,
  CreateEventRequest,
  SubCalendarRecord,
  TimeSlotRange,
  VideoCallMode,
} from "@/types/calendar";
import { WritebackError } from "../engine/errors";
import { computeStandaloneCreateRequestFingerprint } from "../engine/standaloneWriteback";
import {
  buildMobileWritableTargetOptions,
  extractInlineAttendeeToken,
  type MobileQuickCreateGhostDraft,
  type MobileWritableTargetOption,
} from "../state/sheetHelpers";
import {
  type NativeThemeEdition,
  resolveNativeAccountChord,
  resolveNativeAccountIndicator,
} from "../theme/nativeTheme";
import { VideoPresetsSheet } from "./VideoPresetsSheet";

export {
  buildMobileWritableTargetOptions,
  extractInlineAttendeeToken,
  type MobileQuickCreateGhostDraft,
  type MobileWritableTargetOption,
};

export interface QuickCreateExternalCommandSignal {
  readonly seq: number;
  readonly kind:
    | "escape"
    | "toggle-video"
    | "toggle-time-editor"
    | "select-account-index";
  readonly accountIndex?: number;
}

export interface QuickCreateSheetProps {
  open: boolean;
  theme: NativeThemeEdition;
  bottomInset: number;
  connectionEpoch: number;
  nowMs: number;
  timeZone: string;
  accounts: readonly AccountRecord[];
  calendars: readonly SubCalendarRecord[];
  events: readonly CalendarEventRecord[];
  soloAccountId: string | null;
  defaultAccountId: string | null;
  initialSlotRange: TimeSlotRange | null;
  initialSlotIsAllDay: boolean;
  videoPrefs: VideoCallPreferences;
  autoFocus?: boolean;
  allowModalPopups?: boolean;
  externalCommandSignal?: QuickCreateExternalCommandSignal;
  onSaveVideoPreferences: (nextPrefs: VideoCallPreferences) => Promise<void>;
  onSelectManualWriteAccount?: (accountId: string) => void;
  onDraftChange?: (draft: MobileQuickCreateGhostDraft | null) => void;
  onSubmit: (
    request: CreateEventRequest,
    options: {
      idempotencyKey: string;
      previousRequestFingerprint: string | null;
      draft: ParsedQuickEventDraft;
    },
  ) => Promise<void>;
  onClose: () => void;
  onSheetReady?: (metrics: { width: number; height: number }) => void;
}

export function QuickCreateSheet({
  open,
  theme,
  bottomInset,
  connectionEpoch,
  nowMs,
  timeZone,
  accounts,
  calendars,
  events,
  soloAccountId,
  defaultAccountId,
  initialSlotRange,
  initialSlotIsAllDay,
  videoPrefs,
  autoFocus = true,
  allowModalPopups = true,
  externalCommandSignal,
  onSaveVideoPreferences,
  onSelectManualWriteAccount,
  onDraftChange,
  onSubmit,
  onClose,
  onSheetReady,
}: QuickCreateSheetProps) {
  const targetOptions = useMemo(
    () =>
      buildMobileWritableTargetOptions({
        accounts,
        calendars,
        soloAccountId,
      }),
    [accounts, calendars, soloAccountId],
  );

  const resolveInitialTarget = useCallback(
    (preferredAcctId: string | null) => {
      if (preferredAcctId) {
        const match = targetOptions.find((o) => o.account.id === preferredAcctId);
        if (match) {
          return {
            accountId: match.account.id,
            subCalendarId: match.defaultCalendar.id,
            invalid: false,
          };
        }
      }
      const first = targetOptions[0] ?? null;
      if (!first) {
        return { accountId: null, subCalendarId: null, invalid: true };
      }
      return {
        accountId: first.account.id,
        subCalendarId: first.defaultCalendar.id,
        invalid: false,
      };
    },
    [targetOptions],
  );

  const [draftNow, setDraftNow] = useState<Date>(() => new Date(nowMs));
  const [inputText, setInputText] = useState("");
  const [timingState, setTimingState] = useState<QuickCreateTimingState>(
    INITIAL_QUICK_CREATE_TIMING_STATE,
  );
  const [extraAttendees, setExtraAttendees] = useState<string[]>([]);
  const [attendeeInput, setAttendeeInput] = useState("");
  const [autocompleteSource, setAutocompleteSource] = useState<"inline" | "guest">(
    "inline",
  );
  const [manualVideoOverride, setManualVideoOverride] =
    useState<QuickCreateVideoSelection | null>(null);
  const [videoPresetsOpen, setVideoPresetsOpen] = useState(false);
  const [targetPickerOpen, setTargetPickerOpen] = useState(false);
  const [targetAccountId, setTargetAccountId] = useState<string | null>(null);
  const [targetSubCalendarId, setTargetSubCalendarId] = useState<string | null>(null);
  const [selectionInvalid, setSelectionInvalid] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const mainInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const sessionEpochRef = useRef(0);
  const prevOpenRef = useRef(false);
  const prevConnEpochRef = useRef(connectionEpoch);
  const submittingLockRef = useRef(false);

  // Tracks idempotency keys across retries:
  // - If an attempt failed with an uncertain/network error, keep `unresolved === true` so even a
  //   revised retry reuses the deterministic ID and passes `previousRequestFingerprint`.
  // - Otherwise mint a fresh key whenever `fingerprint` changes.
  const attemptTrackerRef = useRef<{
    idempotencyKey: string;
    fingerprint: string;
    unresolved: boolean;
  } | null>(null);

  const slotSignature = `${initialSlotRange?.startIso ?? ""}|${initialSlotRange?.endIso ?? ""}|${String(initialSlotIsAllDay)}|${timeZone}`;
  const prevSlotSignatureRef = useRef(slotSignature);
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;

  // Clear immediately if connection epoch changes while open.
  useEffect(() => {
    if (prevConnEpochRef.current !== connectionEpoch) {
      prevConnEpochRef.current = connectionEpoch;
      sessionEpochRef.current += 1;
      submittingLockRef.current = false;
      attemptTrackerRef.current = null;
      setSubmitting(false);
      setVideoPresetsOpen(false);
      setTargetPickerOpen(false);
      if (open) {
        onDraftChangeRef.current?.(null);
        onClose();
      }
    }
  }, [connectionEpoch, onClose, open]);

  // Freeze `draftNow` and initialize fresh draft state on open (`false -> true`).
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open && !wasOpen) {
      sessionEpochRef.current += 1;
      prevSlotSignatureRef.current = slotSignature;
      submittingLockRef.current = false;
      attemptTrackerRef.current = null;
      setDraftNow(new Date(nowMs));
      setInputText("");
      setTimingState(INITIAL_QUICK_CREATE_TIMING_STATE);
      setExtraAttendees([]);
      setAttendeeInput("");
      setAutocompleteSource("inline");
      setManualVideoOverride(null);
      setVideoPresetsOpen(false);
      setTargetPickerOpen(false);
      setSubmitting(false);
      setLocalError(null);

      const initialTarget = resolveInitialTarget(defaultAccountId);
      setTargetAccountId(initialTarget.accountId);
      setTargetSubCalendarId(initialTarget.subCalendarId);
      setSelectionInvalid(initialTarget.invalid);
    } else if (!open && wasOpen) {
      sessionEpochRef.current += 1;
      submittingLockRef.current = false;
      attemptTrackerRef.current = null;
      setSubmitting(false);
      setVideoPresetsOpen(false);
      setTargetPickerOpen(false);
      setTimingState(INITIAL_QUICK_CREATE_TIMING_STATE);
      onDraftChangeRef.current?.(null);
    }
  }, [defaultAccountId, nowMs, open, resolveInitialTarget, slotSignature]);

  // Re-tapping or sweeping another grid slot while open acts as the newest explicit timing choice,
  // moving even drafts with prior typed `at 3pm` or `in 15m` tokens while preserving typed text!
  useEffect(() => {
    if (!open) {
      prevSlotSignatureRef.current = slotSignature;
      return;
    }
    if (prevSlotSignatureRef.current !== slotSignature) {
      prevSlotSignatureRef.current = slotSignature;
      const nextRaw = parseQuickEvent({
        input: inputText,
        now: draftNow,
        timeZone,
        initialSlotRange,
        initialSlotIsAllDay,
      });
      setTimingState(
        createSlotReselectionTimingState({
          slotRange: initialSlotRange,
          isAllDay: initialSlotIsAllDay,
          rawParsedDraft: nextRaw,
          timeZone,
        }),
      );
      setLocalError(null);
    }
  }, [
    draftNow,
    initialSlotIsAllDay,
    initialSlotRange,
    inputText,
    open,
    slotSignature,
    timeZone,
  ]);

  // Fail closed (`selectionInvalid = true`) if the chosen target account or sub-calendar disappears,
  // becomes disabled, loses write access, or falls outside an activated Solo account.
  useEffect(() => {
    if (!open) return;
    if (!targetAccountId) {
      if (targetOptions.length > 0 && !selectionInvalid) {
        const init = resolveInitialTarget(defaultAccountId);
        setTargetAccountId(init.accountId);
        setTargetSubCalendarId(init.subCalendarId);
        setSelectionInvalid(init.invalid);
      } else if (targetOptions.length === 0) {
        setSelectionInvalid(true);
      }
      return;
    }
    const matchedAcct = targetOptions.find((o) => o.account.id === targetAccountId);
    if (!matchedAcct) {
      setSelectionInvalid(true);
      return;
    }
    if (
      targetSubCalendarId &&
      !matchedAcct.writableCalendars.some((c) => c.id === targetSubCalendarId)
    ) {
      setSelectionInvalid(true);
    }
  }, [
    defaultAccountId,
    open,
    resolveInitialTarget,
    selectionInvalid,
    targetAccountId,
    targetOptions,
    targetSubCalendarId,
  ]);

  const activeTargetOption = useMemo(
    () =>
      !selectionInvalid && targetAccountId
        ? (targetOptions.find((o) => o.account.id === targetAccountId) ?? null)
        : null,
    [selectionInvalid, targetAccountId, targetOptions],
  );

  const activeSubCalendar = useMemo(() => {
    if (!activeTargetOption) return null;
    if (!targetSubCalendarId) return activeTargetOption.defaultCalendar;
    return (
      activeTargetOption.writableCalendars.find((c) => c.id === targetSubCalendarId) ??
      null
    );
  }, [activeTargetOption, targetSubCalendarId]);

  const rawParsedDraft = useMemo(() => {
    if (!open) return null;
    return parseQuickEvent({
      input: inputText,
      now: draftNow,
      timeZone,
      initialSlotRange,
      initialSlotIsAllDay,
    });
  }, [draftNow, initialSlotIsAllDay, initialSlotRange, inputText, open, timeZone]);

  const evaluatedTiming = useMemo(
    () =>
      rawParsedDraft
        ? evaluateQuickCreateTiming({
            rawParsedDraft,
            state: timingState,
            timeZone,
          })
        : null,
    [rawParsedDraft, timeZone, timingState],
  );

  const effectiveDraft = evaluatedTiming?.effectiveDraft ?? null;

  const quarterHourOptions = useMemo<QuarterHourTimeOption[]>(
    () =>
      open && timingState.timeEditorOpen && evaluatedTiming
        ? buildDayQuarterHourOptions(evaluatedTiming.activeStartDateKey, timeZone)
        : [],
    [evaluatedTiming, open, timeZone, timingState.timeEditorOpen],
  );

  const exactTimeOptionKey = useMemo(() => {
    if (!effectiveDraft || effectiveDraft.isAllDay || quarterHourOptions.length === 0) {
      return null;
    }
    const startMs = Date.parse(effectiveDraft.startIso);
    return quarterHourOptions.find((opt) => opt.epochMs === startMs)?.key ?? null;
  }, [effectiveDraft, quarterHourOptions]);

  const pendingTypedGuests = useMemo(
    () =>
      attendeeInput.trim()
        ? parseAttendeeEmailTokens(attendeeInput)
        : { emails: [], invalid: [] },
    [attendeeInput],
  );

  const combinedAttendeeEmails = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const email of [
      ...(effectiveDraft?.attendeeEmails ?? []),
      ...extraAttendees,
      ...pendingTypedGuests.emails,
    ]) {
      const norm = email.trim().toLowerCase();
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  }, [effectiveDraft?.attendeeEmails, extraAttendees, pendingTypedGuests.emails]);

  const effectiveVideoSelection = useMemo<QuickCreateVideoSelection>(
    () =>
      resolveEffectiveQuickCreateVideo({
        prefs: videoPrefs,
        hasAttendees: combinedAttendeeEmails.length > 0,
        inlineVideoCall: effectiveDraft?.inlineVideoCall ?? null,
        manualOverride: manualVideoOverride,
      }),
    [
      combinedAttendeeEmails.length,
      effectiveDraft?.inlineVideoCall,
      manualVideoOverride,
      videoPrefs,
    ],
  );

  const videoPill = useMemo(
    () => formatQuickCreateVideoPill(effectiveVideoSelection, videoPrefs),
    [effectiveVideoSelection, videoPrefs],
  );

  // Emit live ghost preview to the calendar grid whenever timing, target, guests, or video changes.
  useEffect(() => {
    if (!open || !effectiveDraft) {
      onDraftChangeRef.current?.(null);
      return;
    }
    const fallbackAcct =
      activeTargetOption?.account ??
      (soloAccountId ? accounts.find((a) => a.id === soloAccountId) : null) ??
      accounts[0] ??
      null;

    const ghostStartIso =
      effectiveDraft.isAllDay && effectiveDraft.allDayStartDate
        ? effectiveDraft.allDayStartDate
        : effectiveDraft.startIso;
    const ghostEndIso =
      effectiveDraft.isAllDay && effectiveDraft.allDayEndDateExclusive
        ? effectiveDraft.allDayEndDateExclusive
        : effectiveDraft.endIso;

    onDraftChangeRef.current?.({
      title: effectiveDraft.title.trim() || "New event",
      startIso: ghostStartIso,
      endIso: ghostEndIso,
      isAllDay: effectiveDraft.isAllDay,
      timeZone: effectiveDraft.timeZone,
      accountId: fallbackAcct?.id ?? "ghost-account",
      subCalendarId: activeSubCalendar?.id ?? null,
      colorHex: fallbackAcct?.colorHex ?? "#2563EB",
      shortLabel: fallbackAcct?.shortLabel ?? "NEW",
      location: effectiveDraft.location,
      attendeeEmails: combinedAttendeeEmails,
      videoCallMode: effectiveVideoSelection.mode,
      conferenceUrl:
        effectiveVideoSelection.mode === "google_meet"
          ? "https://meet.google.com/new"
          : effectiveVideoSelection.mode === "custom_url"
            ? effectiveVideoSelection.url
            : null,
    });
  }, [
    accounts,
    activeSubCalendar,
    activeTargetOption,
    combinedAttendeeEmails,
    effectiveDraft,
    effectiveVideoSelection,
    open,
    soloAccountId,
  ]);

  const allAttendeeSuggestions = useMemo(
    () => (open ? buildAttendeeSuggestions([...events], [...accounts]) : []),
    [accounts, events, open],
  );

  const inlineToken = useMemo(
    () => extractInlineAttendeeToken(inputText),
    [inputText],
  );

  const activeSuggestionQuery =
    autocompleteSource === "inline"
      ? (inlineToken?.query ?? "")
      : attendeeInput.trim();

  const attendeeSuggestions = useMemo<AttendeeSuggestion[]>(() => {
    if (!activeSuggestionQuery) return [];
    return filterAttendeeSuggestions(
      allAttendeeSuggestions,
      activeSuggestionQuery,
      combinedAttendeeEmails,
      5,
    );
  }, [activeSuggestionQuery, allAttendeeSuggestions, combinedAttendeeEmails]);

  const handleMainInputChange = useCallback(
    (nextText: string) => {
      setInputText(nextText);
      setAutocompleteSource("inline");
      if (localError) setLocalError(null);
      const nextRaw = parseQuickEvent({
        input: nextText,
        now: draftNow,
        timeZone,
        initialSlotRange,
        initialSlotIsAllDay,
      });
      setTimingState((prev) =>
        reconcileQuickCreateTimingOnInput(prev, nextRaw, timeZone, draftNow),
      );
    },
    [draftNow, initialSlotIsAllDay, initialSlotRange, localError, timeZone],
  );

  const handleApplySuggestion = useCallback(
    (suggestion: AttendeeSuggestion) => {
      void Haptics.selectionAsync().catch(() => {});
      if (autocompleteSource === "inline" && inlineToken) {
        const before = inputText.slice(0, inlineToken.startIdx);
        const after = inputText.slice(inlineToken.endIdx);
        handleMainInputChange(
          `${before}${suggestion.email} ${after}`.replace(/\s{2,}/g, " "),
        );
      } else {
        setExtraAttendees((prev) =>
          prev.includes(suggestion.email) ? prev : [...prev, suggestion.email],
        );
        setAttendeeInput("");
      }
    },
    [autocompleteSource, handleMainInputChange, inlineToken, inputText],
  );

  const handleCommitGuestInput = useCallback(() => {
    const trimmed = attendeeInput.trim();
    if (!trimmed) return true;
    const parsed = parseAttendeeEmailTokens(trimmed);
    if (parsed.invalid.length > 0) {
      setLocalError(`Invalid attendee email: ${parsed.invalid.join(", ")}`);
      return false;
    }
    if (parsed.emails.length > 0) {
      setExtraAttendees((prev) => {
        const next = [...prev];
        for (const e of parsed.emails) {
          if (!next.includes(e)) next.push(e);
        }
        return next;
      });
    }
    setAttendeeInput("");
    setLocalError(null);
    return true;
  }, [attendeeInput]);

  const flatTargets = useMemo(() => {
    const pairs: Array<{ account: AccountRecord; calendar: SubCalendarRecord }> = [];
    for (const opt of targetOptions) {
      for (const cal of opt.writableCalendars) {
        pairs.push({ account: opt.account, calendar: cal });
      }
    }
    return pairs;
  }, [targetOptions]);

  const selectTarget = useCallback(
    (accountId: string, subCalendarId: string) => {
      void Haptics.selectionAsync().catch(() => {});
      setTargetAccountId(accountId);
      setTargetSubCalendarId(subCalendarId);
      setSelectionInvalid(false);
      setTargetPickerOpen(false);
      setLocalError(null);
      onSelectManualWriteAccount?.(accountId);
    },
    [onSelectManualWriteAccount],
  );

  const handleCycleTarget = useCallback(() => {
    if (flatTargets.length === 0) {
      setSelectionInvalid(true);
      return;
    }
    const curIdx = flatTargets.findIndex(
      (p) =>
        p.account.id === targetAccountId && p.calendar.id === targetSubCalendarId,
    );
    const next = flatTargets[(curIdx + 1) % flatTargets.length];
    selectTarget(next.account.id, next.calendar.id);
  }, [flatTargets, selectTarget, targetAccountId, targetSubCalendarId]);

  const handleToggleVideoPill = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    if (effectiveVideoSelection.mode !== "none") {
      setManualVideoOverride({ mode: "none" });
    } else if (effectiveDraft?.inlineVideoCall?.mode === "custom_url") {
      setManualVideoOverride({
        mode: "custom_url",
        url: effectiveDraft.inlineVideoCall.url,
      });
    } else {
      setManualVideoOverride(resolvePreferredVideoSelection(videoPrefs));
    }
  }, [effectiveDraft?.inlineVideoCall, effectiveVideoSelection.mode, videoPrefs]);

  const lastExternalCommandSeqRef = useRef(externalCommandSignal?.seq ?? 0);
  useEffect(() => {
    if (!open) {
      lastExternalCommandSeqRef.current = externalCommandSignal?.seq ?? 0;
      return;
    }
    if (
      !externalCommandSignal ||
      externalCommandSignal.seq === lastExternalCommandSeqRef.current
    ) {
      return;
    }
    lastExternalCommandSeqRef.current = externalCommandSignal.seq;

    if (externalCommandSignal.kind === "escape") {
      if (videoPresetsOpen) {
        setVideoPresetsOpen(false);
        return;
      }
      if (targetPickerOpen) {
        setTargetPickerOpen(false);
        return;
      }
      if (timingState.timeEditorOpen) {
        setLocalError(null);
        setTimingState((prev) => escapeQuickCreateTimeEditor(prev));
        return;
      }
      onDraftChangeRef.current?.(null);
      onClose();
      return;
    }

    if (externalCommandSignal.kind === "toggle-video") {
      handleToggleVideoPill();
      return;
    }

    if (externalCommandSignal.kind === "toggle-time-editor") {
      if (!rawParsedDraft) return;
      void Haptics.selectionAsync().catch(() => {});
      setTargetPickerOpen(false);
      if (timingState.timeEditorOpen) {
        const res = commitPendingQuickCreateTime({
          state: timingState,
          rawParsedDraft,
          timeZone,
          closeEditor: true,
          confirmOpenDefault: true,
        });
        if (res.ok) {
          setLocalError(null);
          setTimingState(res.nextState);
        } else {
          setLocalError(null);
          setTimingState((prev) => escapeQuickCreateTimeEditor(prev));
        }
      } else {
        setLocalError(null);
        setTimingState((prev) =>
          openQuickCreateTimeEditor(prev, rawParsedDraft, timeZone),
        );
      }
      return;
    }

    if (externalCommandSignal.kind === "select-account-index") {
      const idx = (externalCommandSignal.accountIndex ?? 0) - 1;
      const acct = idx >= 0 && idx < accounts.length ? accounts[idx] : null;
      if (!acct) return;
      const matched = targetOptions.find((o) => o.account.id === acct.id);
      if (matched) {
        selectTarget(matched.account.id, matched.defaultCalendar.id);
      } else {
        setLocalError(
          soloAccountId && soloAccountId !== acct.id
            ? `Cannot target ${acct.shortLabel} while Solo mode is active.`
            : `${acct.shortLabel} has no enabled writable calendar.`,
        );
      }
    }
  }, [
    accounts,
    externalCommandSignal,
    handleToggleVideoPill,
    onClose,
    open,
    rawParsedDraft,
    selectTarget,
    soloAccountId,
    targetOptions,
    targetPickerOpen,
    timeZone,
    timingState,
    videoPresetsOpen,
  ]);

  const handleSubmit = useCallback(async () => {
    if (
      submittingLockRef.current ||
      submitting ||
      !rawParsedDraft ||
      !evaluatedTiming ||
      !effectiveDraft
    ) {
      return;
    }

    if (evaluatedTiming.activeTimeError) {
      setLocalError(evaluatedTiming.activeTimeError);
      return;
    }

    if (!activeTargetOption || !activeSubCalendar || selectionInvalid) {
      const soloAcct = soloAccountId
        ? accounts.find((a) => a.id === soloAccountId)
        : null;
      setLocalError(
        soloAcct
          ? !soloAcct.enabled
            ? `${soloAcct.displayName || soloAcct.email} is disabled while Soloed. Enable it or tap All to create events.`
            : `${soloAcct.displayName || soloAcct.email} is read-only. Exit Solo mode to create events.`
          : "Select an enabled writable calendar target before creating.",
      );
      return;
    }

    if (attendeeInput.trim() && pendingTypedGuests.invalid.length > 0) {
      setLocalError(
        `Invalid attendee email: ${pendingTypedGuests.invalid.join(", ")}`,
      );
      return;
    }

    if (effectiveDraft.invalidAttendeeTokens.length > 0) {
      setLocalError(
        `Invalid attendee email: ${effectiveDraft.invalidAttendeeTokens.join(", ")}`,
      );
      return;
    }

    if (!effectiveDraft.title.trim()) {
      setLocalError("Enter an event title to create.");
      return;
    }

    if (
      effectiveVideoSelection.mode === "custom_url" &&
      effectiveVideoSelection.url.length > MAX_CONFERENCE_URL_LENGTH
    ) {
      setLocalError(
        "Custom video call link exceeds Google Calendar's 1,024-character limit.",
      );
      return;
    }

    const committedTiming = commitPendingQuickCreateTime({
      state: timingState,
      rawParsedDraft,
      timeZone,
      closeEditor: true,
      confirmOpenDefault: false,
    });
    if (!committedTiming.ok) {
      setLocalError(committedTiming.error);
      return;
    }
    setTimingState(committedTiming.nextState);
    if (attendeeInput.trim()) {
      setExtraAttendees((prev) => {
        const next = [...prev];
        for (const e of pendingTypedGuests.emails) {
          if (!next.includes(e)) next.push(e);
        }
        return next;
      });
      setAttendeeInput("");
    }

    const finalTiming = evaluateQuickCreateTiming({
      rawParsedDraft,
      state: committedTiming.nextState,
      timeZone,
    });

    const request = draftToCreateEventRequest(finalTiming.effectiveDraft, {
      accountId: activeTargetOption.account.id,
      subCalendarId: activeSubCalendar.id,
      extraAttendeeEmails: [
        ...extraAttendees,
        ...pendingTypedGuests.emails,
      ],
      videoCallMode: effectiveVideoSelection.mode,
      ...(effectiveVideoSelection.mode === "custom_url"
        ? { customConferenceUrl: effectiveVideoSelection.url }
        : {}),
    });

    const fingerprint = computeStandaloneCreateRequestFingerprint(
      request,
      activeTargetOption.account.email,
      activeSubCalendar.timeZone,
    );
    const priorAttempt = attemptTrackerRef.current;
    let idempotencyKey: string;
    let previousRequestFingerprint: string | null = null;

    if (priorAttempt?.unresolved) {
      idempotencyKey = priorAttempt.idempotencyKey;
      previousRequestFingerprint = priorAttempt.fingerprint;
    } else if (priorAttempt && priorAttempt.fingerprint === fingerprint) {
      idempotencyKey = priorAttempt.idempotencyKey;
    } else {
      idempotencyKey = createClientIdempotencyKey();
    }

    attemptTrackerRef.current = {
      idempotencyKey,
      fingerprint,
      unresolved: true,
    };

    const submitSession = sessionEpochRef.current;
    submittingLockRef.current = true;
    setSubmitting(true);
    setLocalError(null);

    try {
      await onSubmit(request, {
        idempotencyKey,
        previousRequestFingerprint,
        draft: finalTiming.effectiveDraft,
      });
      if (sessionEpochRef.current !== submitSession) {
        return;
      }
      attemptTrackerRef.current = null;
      onDraftChangeRef.current?.(null);
      onClose();
    } catch (err) {
      if (
        err instanceof WritebackError &&
        (err.status === 400 || err.status === 403 || err.status === 404)
      ) {
        attemptTrackerRef.current = null;
      } else if (attemptTrackerRef.current?.idempotencyKey === idempotencyKey) {
        attemptTrackerRef.current = {
          idempotencyKey,
          fingerprint,
          unresolved: true,
        };
      }
      if (sessionEpochRef.current === submitSession) {
        setLocalError(
          err instanceof Error ? err.message : "Failed creating event.",
        );
      }
    } finally {
      submittingLockRef.current = false;
      if (sessionEpochRef.current === submitSession) {
        setSubmitting(false);
      }
    }
  }, [
    accounts,
    activeSubCalendar,
    activeTargetOption,
    attendeeInput,
    effectiveDraft,
    effectiveVideoSelection,
    evaluatedTiming,
    extraAttendees,
    onClose,
    onSubmit,
    pendingTypedGuests.emails,
    pendingTypedGuests.invalid,
    rawParsedDraft,
    selectionInvalid,
    soloAccountId,
    submitting,
    timeZone,
    timingState,
  ]);

  if (!open || !rawParsedDraft || !evaluatedTiming || !effectiveDraft) {
    return null;
  }

  const soloAcct = soloAccountId
    ? (accounts.find((a) => a.id === soloAccountId) ?? null)
    : null;
  const targetUnavailableLabel = soloAcct
    ? !soloAcct.enabled
      ? `${soloAcct.shortLabel} disabled in Solo`
      : `${soloAcct.shortLabel} read-only`
    : "Select target";

  const activeChord = activeTargetOption
    ? resolveNativeAccountChord(theme, {
        fallbackColorHex: activeTargetOption.account.colorHex,
      })
    : null;
  const activeIndicator = activeTargetOption
    ? resolveNativeAccountIndicator(
        theme,
        activeTargetOption.account.colorHex,
        activeChord?.fill ?? theme.canvas.panelBg,
      )
    : null;
  const showSubCalendarLabel =
    Boolean(activeSubCalendar) &&
    Boolean(activeTargetOption) &&
    (!activeSubCalendar?.primary ||
      !activeSubCalendar?.visible ||
      (activeTargetOption?.writableCalendars.length ?? 0) > 1);

  const inlineEmailError =
    effectiveDraft.invalidAttendeeTokens.length > 0
      ? `Invalid attendee email: ${effectiveDraft.invalidAttendeeTokens.join(", ")}`
      : null;
  const inlineVideoLenError =
    effectiveVideoSelection.mode === "custom_url" &&
    effectiveVideoSelection.url.length > MAX_CONFERENCE_URL_LENGTH
      ? "Custom video call link exceeds Google Calendar's 1,024-character limit."
      : null;
  const visibleError =
    localError ??
    evaluatedTiming.activeTimeError ??
    inlineEmailError ??
    inlineVideoLenError;

  const handleLayout = (ev: LayoutChangeEvent) => {
    const { width, height } = ev.nativeEvent.layout;
    if (width > 0 && height > 0) {
      onSheetReady?.({ width: Math.round(width), height: Math.round(height) });
    }
  };

  return (
    <View
      testID="quick-create-sheet"
      onLayout={handleLayout}
      style={[
        styles.sheet,
        {
          paddingBottom: Math.max(bottomInset, 10) + 6,
          backgroundColor: theme.canvas.panelBg,
          borderTopColor: theme.canvas.panelBorder,
        },
      ]}
    >
      {/* Row 1: Target Account + Sub-Calendar Pill & Cycler + Video Call Split Pill + Cancel */}
      <View style={styles.topToolbarRow}>
        <View style={styles.targetCluster}>
          <Pressable
            testID="quick-create-target-pill"
            accessibilityRole="button"
            disabled={submitting}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setTargetPickerOpen((prev) => !prev);
            }}
            style={[
              styles.accountPill,
              activeTargetOption && activeChord
                ? {
                    backgroundColor: activeChord.fill,
                    borderColor: activeChord.perimeter,
                  }
                : styles.warningPill,
            ]}
          >
            {activeIndicator ? (
              <View
                style={[
                  styles.accountDot,
                  {
                    backgroundColor: activeIndicator.coreBg,
                    borderColor: activeIndicator.ringColor,
                  },
                ]}
              />
            ) : null}
            <Text
              numberOfLines={1}
              style={[
                styles.accountPillText,
                {
                  color:
                    activeTargetOption && activeChord
                      ? activeChord.ink
                      : "#FDE68A",
                },
              ]}
            >
              {activeTargetOption
                ? activeTargetOption.account.shortLabel
                : targetUnavailableLabel}
              {showSubCalendarLabel && activeSubCalendar
                ? ` · ${activeSubCalendar.summary}${!activeSubCalendar.visible ? " (Hidden)" : ""}`
                : ""}
            </Text>
          </Pressable>

          {flatTargets.length > 1 ? (
            <Pressable
              testID="quick-create-cycle-target-btn"
              accessibilityRole="button"
              accessibilityLabel="Cycle writable calendar"
              disabled={submitting}
              onPress={handleCycleTarget}
              style={[
                styles.cycleBtn,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text style={[styles.cycleBtnText, { color: theme.canvas.panelInk }]}>
                ↻
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.rightControlsCluster}>
          <View style={styles.videoSplitPill}>
            <Pressable
              testID="quick-create-video-toggle"
              accessibilityRole="button"
              accessibilityState={{ selected: videoPill.active }}
              disabled={submitting}
              onPress={handleToggleVideoPill}
              style={[
                styles.videoMainBtn,
                {
                  backgroundColor: videoPill.active
                    ? theme.palette.slot.fill
                    : theme.canvas.subtleBg,
                  borderColor: videoPill.active
                    ? theme.palette.slot.border
                    : theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.videoPillText,
                  {
                    color: videoPill.active
                      ? theme.palette.slot.ink
                      : theme.canvas.panelMuted,
                  },
                ]}
              >
                {videoPill.label}
              </Text>
            </Pressable>

            <Pressable
              testID="quick-create-open-video-presets"
              accessibilityRole="button"
              accessibilityLabel="Video call presets"
              disabled={submitting}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                if (rawParsedDraft && timingState.timeEditorOpen) {
                  const res = commitPendingQuickCreateTime({
                    state: timingState,
                    rawParsedDraft,
                    timeZone,
                    closeEditor: true,
                    confirmOpenDefault: false,
                  });
                  if (res.ok) setTimingState(res.nextState);
                }
                setVideoPresetsOpen(true);
              }}
              style={[
                styles.videoChevronBtn,
                {
                  backgroundColor: videoPill.active
                    ? theme.palette.slot.fill
                    : theme.canvas.subtleBg,
                  borderColor: videoPill.active
                    ? theme.palette.slot.border
                    : theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.videoPillText,
                  {
                    color: videoPill.active
                      ? theme.palette.slot.ink
                      : theme.canvas.panelMuted,
                  },
                ]}
              >
                ▾
              </Text>
            </Pressable>
          </View>

          <Pressable
            testID="cancel-quick-create-btn"
            accessibilityRole="button"
            hitSlop={6}
            onPress={() => {
              onDraftChangeRef.current?.(null);
              onClose();
            }}
          >
            <Text style={[styles.cancelText, { color: theme.canvas.panelMuted }]}>
              Cancel
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Expandable Target Account / Sub-Calendar Picker */}
      {targetPickerOpen ? (
        <ScrollView
          testID="quick-create-target-picker"
          keyboardShouldPersistTaps="handled"
          style={[
            styles.targetPickerBox,
            {
              backgroundColor: theme.canvas.subtleBg,
              borderColor: theme.canvas.subtleBorder,
            },
          ]}
        >
          {targetOptions.length === 0 ? (
            <Text style={[styles.emptyTargetText, { color: "#FDE68A" }]}>
              {soloAcct
                ? `${soloAcct.email} has no enabled writable calendar while Soloed.`
                : "No enabled writable calendars available."}
            </Text>
          ) : (
            targetOptions.map((opt) =>
              opt.writableCalendars.map((cal) => {
                const isSelected =
                  activeTargetOption?.account.id === opt.account.id &&
                  activeSubCalendar?.id === cal.id;
                const sw = resolveNativeAccountIndicator(
                  theme,
                  opt.account.colorHex,
                  isSelected
                    ? theme.canvas.selectedRowBg
                    : theme.canvas.subtleBg,
                );
                return (
                  <Pressable
                    key={`${opt.account.id}::${cal.id}`}
                    testID={`quick-target-opt-${opt.account.id}-${cal.id}`}
                    accessibilityRole="button"
                    onPress={() => selectTarget(opt.account.id, cal.id)}
                    style={[
                      styles.targetOptionRow,
                      isSelected && {
                        backgroundColor: theme.canvas.selectedRowBg,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.accountDot,
                        {
                          backgroundColor: sw.coreBg,
                          borderColor: sw.ringColor,
                        },
                      ]}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.targetOptionLabel,
                        {
                          color: isSelected
                            ? theme.canvas.selectedRowInk
                            : theme.canvas.panelInk,
                        },
                      ]}
                    >
                      {opt.account.shortLabel} · {cal.summary}
                      {cal.primary ? " (Primary)" : ""}
                      {!cal.visible ? " (Hidden)" : ""}
                    </Text>
                  </Pressable>
                );
              }),
            )
          )}
        </ScrollView>
      ) : null}

      {/* Row 2: Main NLP Input + Create CTA */}
      <View style={styles.inputRow}>
        <TextInput
          ref={mainInputRef}
          testID="quick-create-input"
          value={inputText}
          onFocus={() => {
            setAutocompleteSource("inline");
            if (rawParsedDraft) {
              setTimingState((prev) => {
                if (!prev.timeEditorOpen) return prev;
                const res = commitPendingQuickCreateTime({
                  state: prev,
                  rawParsedDraft,
                  timeZone,
                  closeEditor: true,
                  confirmOpenDefault: false,
                });
                return res.ok ? res.nextState : prev;
              });
            }
          }}
          onChangeText={handleMainInputChange}
          autoFocus={autoFocus}
          placeholder="Sync with alex@example.com Thu 2pm 45m +meet"
          placeholderTextColor={theme.canvas.inputPlaceholder}
          editable={!submitting}
          returnKeyType="done"
          onSubmitEditing={() => {
            if (attendeeSuggestions.length > 0 && autocompleteSource === "inline") {
              const inlineParsed = inlineToken
                ? parseAttendeeEmailTokens(inlineToken.query)
                : { emails: [], invalid: [] };
              if (inlineParsed.emails.length === 0) {
                handleApplySuggestion(attendeeSuggestions[0]);
                return;
              }
            }
            void handleSubmit();
          }}
          style={[
            styles.mainInput,
            {
              backgroundColor: theme.canvas.inputBg,
              color: theme.canvas.inputInk,
              borderColor: theme.canvas.inputBorder,
              fontFamily: theme.typography.bodyFontFamily,
            },
          ]}
        />

        <Pressable
          testID="quick-create-submit-btn"
          accessibilityRole="button"
          disabled={
            submitting ||
            selectionInvalid ||
            !activeTargetOption ||
            !activeSubCalendar
          }
          onPress={() => {
            void handleSubmit();
          }}
          style={[
            styles.submitBtn,
            {
              backgroundColor: theme.canvas.ctaBg,
              opacity:
                submitting ||
                selectionInvalid ||
                !activeTargetOption ||
                !activeSubCalendar
                  ? 0.45
                  : 1,
            },
          ]}
        >
          {submitting ? (
            <ActivityIndicator size="small" color={theme.canvas.ctaInk} />
          ) : (
            <Text style={[styles.submitBtnText, { color: theme.canvas.ctaInk }]}>
              Create
            </Text>
          )}
        </Pressable>
      </View>

      {/* Row 3: Tappable 15-Minute Start-Time Badge / Editor + Metadata Chips + Guest Input */}
      {timingState.timeEditorOpen ? (
        <View
          testID="quick-create-time-editor"
          style={[
            styles.timeEditorCard,
            {
              backgroundColor: theme.canvas.subtleBg,
              borderColor: evaluatedTiming.activeTimeError
                ? "rgba(244, 63, 94, 0.7)"
                : theme.canvas.focusRing,
            },
          ]}
        >
          <View style={styles.timeEditorTopRow}>
            <Text
              style={[
                styles.timeEditorDateLabel,
                {
                  color: theme.canvas.panelInk,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              {evaluatedTiming.startDatePrefixLabel}
            </Text>

            <Pressable
              testID="quick-time-step-prev"
              accessibilityRole="button"
              accessibilityLabel="Earlier 15 minutes"
              disabled={submitting}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                setLocalError(null);
                setTimingState((prev) =>
                  stepQuickCreateTimingState({
                    state: prev,
                    rawParsedDraft,
                    direction: -1,
                    timeZone,
                  }),
                );
              }}
              style={[
                styles.stepBtn,
                {
                  backgroundColor: theme.canvas.panelBg,
                  borderColor: theme.canvas.panelBorder,
                },
              ]}
            >
              <Text style={[styles.stepBtnText, { color: theme.canvas.panelInk }]}>
                −15m
              </Text>
            </Pressable>

            <TextInput
              testID="quick-start-time-input"
              value={evaluatedTiming.displayedTimeInputValue}
              editable={!submitting}
              onChangeText={(txt) => {
                if (localError) setLocalError(null);
                setTimingState((prev) => ({ ...prev, pendingTimeText: txt }));
              }}
              onBlur={() => {
                const res = commitPendingQuickCreateTime({
                  state: timingState,
                  rawParsedDraft,
                  timeZone,
                  closeEditor: false,
                  confirmOpenDefault: false,
                });
                if (res.ok) setTimingState(res.nextState);
              }}
              onSubmitEditing={() => {
                const res = commitPendingQuickCreateTime({
                  state: timingState,
                  rawParsedDraft,
                  timeZone,
                  closeEditor: true,
                  confirmOpenDefault: true,
                });
                if (!res.ok) {
                  setLocalError(res.error);
                  return;
                }
                setLocalError(null);
                setTimingState(res.nextState);
              }}
              style={[
                styles.timeInput,
                {
                  backgroundColor: theme.canvas.inputBg,
                  color: theme.canvas.inputInk,
                  borderColor: theme.canvas.inputBorder,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            />

            <Pressable
              testID="quick-time-step-next"
              accessibilityRole="button"
              accessibilityLabel="Later 15 minutes"
              disabled={submitting}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                setLocalError(null);
                setTimingState((prev) =>
                  stepQuickCreateTimingState({
                    state: prev,
                    rawParsedDraft,
                    direction: 1,
                    timeZone,
                  }),
                );
              }}
              style={[
                styles.stepBtn,
                {
                  backgroundColor: theme.canvas.panelBg,
                  borderColor: theme.canvas.panelBorder,
                },
              ]}
            >
              <Text style={[styles.stepBtnText, { color: theme.canvas.panelInk }]}>
                +15m
              </Text>
            </Pressable>

            <Pressable
              testID="quick-time-done-btn"
              accessibilityRole="button"
              onPress={() => {
                const res = commitPendingQuickCreateTime({
                  state: timingState,
                  rawParsedDraft,
                  timeZone,
                  closeEditor: true,
                  confirmOpenDefault: true,
                });
                if (!res.ok) {
                  setLocalError(res.error);
                  return;
                }
                setLocalError(null);
                setTimingState(res.nextState);
              }}
              style={[styles.timeDoneBtn, { backgroundColor: theme.canvas.ctaBg }]}
            >
              <Text style={[styles.timeDoneText, { color: theme.canvas.ctaInk }]}>
                OK
              </Text>
            </Pressable>

            <Pressable
              testID="quick-time-escape-btn"
              accessibilityRole="button"
              accessibilityLabel="Cancel time edit"
              onPress={() => {
                setLocalError(null);
                setTimingState((prev) => escapeQuickCreateTimeEditor(prev));
              }}
              style={styles.timeCloseBtn}
            >
              <Text style={[styles.cancelText, { color: theme.canvas.panelMuted }]}>
                ×
              </Text>
            </Pressable>
          </View>

          {/* DST-Aware 15-Minute Quarter-Hour Option Picker */}
          {quarterHourOptions.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.quarterOptionsStrip}
            >
              {quarterHourOptions.map((opt) => {
                const isExact = exactTimeOptionKey === opt.key;
                return (
                  <Pressable
                    key={opt.key}
                    testID={`quick-quarter-opt-${opt.key}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isExact }}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      setLocalError(null);
                      setTimingState(
                        selectQuickCreateTimeOption({
                          rawParsedDraft,
                          option: opt,
                        }),
                      );
                    }}
                    style={[
                      styles.quarterChip,
                      {
                        backgroundColor: isExact
                          ? theme.canvas.selectedRowBg
                          : theme.canvas.panelBg,
                        borderColor: isExact
                          ? theme.canvas.selectedRowBorder
                          : theme.canvas.panelBorder,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.quarterChipText,
                        {
                          color: isExact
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
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.metaChipsRow}
        >
          <Pressable
            testID="quick-create-time-badge"
            accessibilityRole="button"
            disabled={submitting}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setTargetPickerOpen(false);
              setLocalError(null);
              setTimingState((prev) =>
                openQuickCreateTimeEditor(prev, rawParsedDraft, timeZone),
              );
            }}
            style={[
              styles.metaBadge,
              {
                backgroundColor: timingState.committedOverride
                  ? theme.canvas.selectedRowBg
                  : theme.canvas.subtleBg,
                borderColor: evaluatedTiming.activeTimeError
                  ? "rgba(244, 63, 94, 0.7)"
                  : timingState.committedOverride
                    ? theme.canvas.selectedRowBorder
                    : theme.canvas.subtleBorder,
              },
            ]}
          >
            <Text
              style={[
                styles.metaBadgeText,
                {
                  color: timingState.committedOverride
                    ? theme.canvas.selectedRowInk
                    : theme.canvas.panelInk,
                  fontFamily: theme.typography.monoFontFamily,
                },
              ]}
            >
              {formatPreviewTimeRange(effectiveDraft)}
              {!effectiveDraft.isAllDay
                ? ` · ${effectiveDraft.durationMinutes}m`
                : ""}
            </Text>
          </Pressable>

          {effectiveDraft.location ? (
            <View
              style={[
                styles.metaBadge,
                {
                  backgroundColor: theme.canvas.subtleBg,
                  borderColor: theme.canvas.subtleBorder,
                },
              ]}
            >
              <Text style={[styles.metaBadgeText, { color: theme.canvas.panelInk }]}>
                @{effectiveDraft.location}
              </Text>
            </View>
          ) : null}

          {effectiveVideoSelection.mode !== "none" ? (
            <Pressable
              testID="quick-create-active-video-chip"
              accessibilityRole="button"
              onPress={() => setManualVideoOverride({ mode: "none" })}
              style={[
                styles.metaBadge,
                {
                  backgroundColor: theme.palette.slot.fill,
                  borderColor: theme.palette.slot.border,
                },
              ]}
            >
              <Text style={[styles.metaBadgeText, { color: theme.palette.slot.ink }]}>
                {effectiveVideoSelection.mode === "google_meet"
                  ? "Google Meet ×"
                  : `${effectiveVideoSelection.label || detectConferenceProvider(effectiveVideoSelection.url)} ×`}
              </Text>
            </Pressable>
          ) : null}

          {combinedAttendeeEmails.map((email) => {
            const removable = extraAttendees.includes(email);
            return (
              <Pressable
                key={email}
                accessibilityRole={removable ? "button" : "text"}
                disabled={!removable}
                onPress={
                  removable
                    ? () =>
                        setExtraAttendees((prev) =>
                          prev.filter((item) => item !== email),
                        )
                    : undefined
                }
                style={[
                  styles.metaBadge,
                  {
                    backgroundColor: theme.canvas.subtleBg,
                    borderColor: theme.canvas.subtleBorder,
                  },
                ]}
              >
                <Text
                  style={[styles.metaBadgeText, { color: theme.canvas.panelInk }]}
                >
                  {email}
                  {removable ? " ×" : ""}
                </Text>
              </Pressable>
            );
          })}

          <View
            style={[
              styles.guestInputWrap,
              {
                backgroundColor: theme.canvas.inputBg,
                borderColor: theme.canvas.inputBorder,
              },
            ]}
          >
            <TextInput
              testID="quick-create-guest-input"
              value={attendeeInput}
              editable={!submitting}
              onFocus={() => setAutocompleteSource("guest")}
              onChangeText={(txt) => {
                setAutocompleteSource("guest");
                if (localError) setLocalError(null);
                if (/[,;\n]/.test(txt)) {
                  const parts = txt.split(/[,;\n]+/);
                  const trailing = parts.pop() ?? "";
                  const parsed = parseAttendeeEmailTokens(parts.join(","));
                  if (parsed.invalid.length > 0) {
                    setLocalError(
                      `Invalid attendee email: ${parsed.invalid.join(", ")}`,
                    );
                    setAttendeeInput(txt);
                    return;
                  }
                  if (parsed.emails.length > 0) {
                    setExtraAttendees((prev) => {
                      const next = [...prev];
                      for (const e of parsed.emails) {
                        if (!next.includes(e)) next.push(e);
                      }
                      return next;
                    });
                  }
                  setAttendeeInput(trailing);
                  return;
                }
                setAttendeeInput(txt);
              }}
              onSubmitEditing={() => {
                const trimmed = attendeeInput.trim();
                const parsed = trimmed
                  ? parseAttendeeEmailTokens(trimmed)
                  : { emails: [], invalid: [] };
                if (parsed.emails.length > 0 && parsed.invalid.length === 0) {
                  handleCommitGuestInput();
                  return;
                }
                if (attendeeSuggestions.length > 0 && autocompleteSource === "guest") {
                  handleApplySuggestion(attendeeSuggestions[0]);
                  return;
                }
                handleCommitGuestInput();
              }}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              placeholder="+ guest email"
              placeholderTextColor={theme.canvas.inputPlaceholder}
              style={[styles.guestInput, { color: theme.canvas.inputInk }]}
            />
          </View>
        </ScrollView>
      )}

      {/* Row 4: Frequency/Recency Attendee Autocomplete Chips */}
      {attendeeSuggestions.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.suggestionsStrip}
        >
          {attendeeSuggestions.map((s) => (
            <Pressable
              key={s.email}
              testID={`quick-suggestion-${s.email}`}
              accessibilityRole="button"
              onPress={() => handleApplySuggestion(s)}
              style={[
                styles.suggestionChip,
                {
                  backgroundColor: theme.canvas.selectedRowBg,
                  borderColor: theme.canvas.selectedRowBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.suggestionText,
                  { color: theme.canvas.selectedRowInk },
                ]}
              >
                + {s.displayName ? `${s.displayName} <${s.email}>` : s.email}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      {/* Inline Validation / Mutation Error Banner */}
      {visibleError ? (
        <View testID="quick-create-error" style={styles.errorBanner}>
          <Text style={styles.errorText}>{visibleError}</Text>
        </View>
      ) : null}

      {allowModalPopups ? (
        <VideoPresetsSheet
          visible={videoPresetsOpen}
          theme={theme}
          videoPrefs={videoPrefs}
          activeSelection={effectiveVideoSelection}
          onSelectVideo={(sel) => {
            setManualVideoOverride(sel);
            setLocalError(null);
          }}
          onSavePreferences={onSaveVideoPreferences}
          onClose={() => setVideoPresetsOpen(false)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingTop: 8,
    gap: 7,
  },
  topToolbarRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  targetCluster: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  accountPill: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  warningPill: {
    backgroundColor: "rgba(245, 158, 11, 0.18)",
    borderColor: "#F59E0B",
  },
  accountDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  accountPillText: {
    fontSize: 11,
    fontWeight: "700",
    flexShrink: 1,
  },
  cycleBtn: {
    width: 27,
    height: 27,
    borderRadius: 13.5,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  cycleBtnText: {
    fontSize: 13,
    fontWeight: "700",
  },
  rightControlsCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  videoSplitPill: {
    flexDirection: "row",
    alignItems: "stretch",
  },
  videoMainBtn: {
    borderWidth: 1,
    borderTopLeftRadius: 8,
    borderBottomLeftRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
    justifyContent: "center",
  },
  videoChevronBtn: {
    borderTopWidth: 1,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderTopRightRadius: 8,
    borderBottomRightRadius: 8,
    paddingHorizontal: 6,
    paddingVertical: 5,
    justifyContent: "center",
  },
  videoPillText: {
    fontSize: 11,
    fontWeight: "700",
  },
  cancelText: {
    fontSize: 12,
    fontWeight: "700",
  },
  targetPickerBox: {
    maxHeight: 136,
    borderWidth: 1,
    borderRadius: 10,
    padding: 4,
  },
  emptyTargetText: {
    fontSize: 11.5,
    padding: 8,
    fontWeight: "600",
  },
  targetOptionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 9,
    paddingVertical: 7,
    borderRadius: 7,
  },
  targetOptionLabel: {
    fontSize: 12,
    fontWeight: "600",
    flex: 1,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  mainInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 11,
    paddingVertical: 8,
    fontSize: 13.5,
  },
  submitBtn: {
    borderRadius: 9,
    paddingHorizontal: 14,
    paddingVertical: 9,
    minWidth: 70,
    alignItems: "center",
    justifyContent: "center",
  },
  submitBtnText: {
    fontSize: 12.5,
    fontWeight: "700",
  },
  timeEditorCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 8,
    gap: 7,
  },
  timeEditorTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  timeEditorDateLabel: {
    fontSize: 11,
    fontWeight: "700",
  },
  stepBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 5,
  },
  stepBtnText: {
    fontSize: 10.5,
    fontWeight: "700",
  },
  timeInput: {
    flex: 1,
    minWidth: 74,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 4,
    fontSize: 11.5,
    fontWeight: "700",
    textAlign: "center",
  },
  timeDoneBtn: {
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  timeDoneText: {
    fontSize: 10.5,
    fontWeight: "800",
  },
  timeCloseBtn: {
    paddingHorizontal: 4,
  },
  quarterOptionsStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  quarterChip: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  quarterChipText: {
    fontSize: 10.5,
    fontWeight: "700",
  },
  metaChipsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  metaBadge: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  metaBadgeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  guestInputWrap: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 3,
    minWidth: 108,
  },
  guestInput: {
    fontSize: 11,
    paddingVertical: 1,
  },
  suggestionsStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  suggestionChip: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  suggestionText: {
    fontSize: 11,
    fontWeight: "700",
  },
  errorBanner: {
    backgroundColor: "rgba(225, 29, 72, 0.16)",
    borderColor: "rgba(244, 63, 94, 0.55)",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  errorText: {
    color: "#FDA4AF",
    fontSize: 11,
    fontWeight: "600",
  },
});
