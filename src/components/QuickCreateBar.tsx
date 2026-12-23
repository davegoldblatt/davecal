"use client";

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { handleDialogTabTrap } from "@/client/keyboard/focusTrap";
import {
  INITIAL_QUICK_CREATE_TIMING_STATE,
  buildDayQuarterHourOptions,
  commitPendingQuickCreateTime,
  draftToCreateEventRequest,
  escapeQuickCreateTimeEditor,
  evaluateQuickCreateTiming,
  filterAttendeeSuggestions,
  formatPreviewTimeRange,
  normalizeAttendeeInputs,
  openQuickCreateTimeEditor,
  parseQuickEvent,
  reconcileQuickCreateTimingOnInput,
  resolveSystemTimeZone,
  selectQuickCreateTimeOption,
  stepQuickCreateTimingState,
  type AttendeeSuggestion,
  type AttendeeSuggestionInput,
  type ParsedQuickEventDraft,
  type QuarterHourTimeOption,
  type QuickCreateTimingState,
} from "@/client/nlp";
import type {
  AccountRecord,
  CreateEventRequest,
  SubCalendarRecord,
  TimeSlotRange,
  VideoCallMode,
} from "@/types/calendar";
import {
  BASELINE_VARIANT,
  resolveAccountChordFromColorHex,
  resolveAccountIndicatorColors,
  type VariantSpec,
} from "@/client/theme/variants";
import {
  detectConferenceProvider,
  normalizeHttpsConferenceUrl,
} from "@/client/layout";
import {
  DEFAULT_VIDEO_CALL_PREFERENCES,
  formatQuickCreateVideoPill,
  loadVideoCallPreferences,
  removeVideoCallPreset,
  resolveEffectiveQuickCreateVideo,
  resolvePreferredVideoSelection,
  saveVideoCallPreferences,
  upsertVideoCallPreset,
  type AutoVideoCallPolicy,
  type QuickCreateVideoSelection,
  type VideoCallPreferences,
} from "@/client/video";

export interface QuickCreateGhostDraft {
  title: string;
  startIso: string;
  endIso: string;
  isAllDay: boolean;
  timeZone: string;
  accountId: string;
  subCalendarId?: string;
  colorHex: string;
  shortLabel: string;
  location: string | null;
  attendeeEmails: string[];
  createMeetLink: boolean;
  videoCallMode: VideoCallMode;
  customConferenceUrl: string | null;
}

export interface QuickCreateBarProps {
  open: boolean;
  /** Whether QuickCreateBar is the topmost active overlay (controls global Escape/Tab fallback). Defaults to true. */
  isActiveOverlay?: boolean;
  accounts: AccountRecord[];
  subCalendars?: SubCalendarRecord[];
  variantSpec?: VariantSpec;
  selectedAccountId?: string | null;
  selectedSubCalendarId?: string | null;
  onTargetAccountChange?: (accountId: string, subCalendarId?: string) => void;
  initialSlotRange?: TimeSlotRange | null;
  initialSlotIsAllDay?: boolean;
  timeZone?: string;
  knownAttendees?: AttendeeSuggestionInput[];
  defaultCreateMeetLink?: boolean;
  onDraftChange?: (draft: QuickCreateGhostDraft | null) => void;
  onSubmit?: (
    request: CreateEventRequest,
    meta: { idempotencyKey: string; draft: ParsedQuickEventDraft },
  ) => Promise<void> | void;
  onClose: () => void;
  isSubmitting?: boolean;
  errorMessage?: string | null;
}

const WRITABLE_ROLES = new Set(["owner", "writer"]);

interface TargetOption {
  account: AccountRecord;
  writableCalendars: SubCalendarRecord[];
  defaultCalendar: SubCalendarRecord | null;
}

function isComposingKeyEvent(
  event: Pick<KeyboardEvent, "isComposing" | "key" | "keyCode">,
): boolean {
  return event.isComposing || event.key === "Process" || event.keyCode === 229;
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `dc-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export { formatPreviewTimeRange };

function extractInlineAttendeeToken(text: string): {
  query: string;
  startIdx: number;
  endIdx: number;
} | null {
  const match = /(?:^|\s)(?:with\s+)?([A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]*)?)$/i.exec(text);
  if (!match) {
    return null;
  }
  const token = match[1];
  const full = match[0];
  const hasWithPrefix = /\bwith\s+/i.test(full);
  if (!token.includes("@") && !(hasWithPrefix && token.length >= 2)) {
    return null;
  }
  const startIdx = text.length - token.length;
  return { query: token, startIdx, endIdx: text.length };
}

export function resolveQuickCreateAutocomplete(params: {
  source: "inline" | "attendee";
  inlineQuery: string | null;
  attendeeQuery: string;
  dismissedInlineQuery: string | null;
  dismissedAttendeeQuery: string | null;
}): { query: string; isInline: boolean } {
  if (params.source === "inline") {
    const inlineActive =
      Boolean(params.inlineQuery) && params.dismissedInlineQuery !== params.inlineQuery;
    return {
      query: inlineActive && params.inlineQuery ? params.inlineQuery : "",
      isInline: true,
    };
  }
  const attendeeActive =
    Boolean(params.attendeeQuery) && params.dismissedAttendeeQuery !== params.attendeeQuery;
  return {
    query: attendeeActive ? params.attendeeQuery : "",
    isInline: false,
  };
}

export function QuickCreateBar({
  open,
  isActiveOverlay = true,
  accounts,
  subCalendars,
  variantSpec = BASELINE_VARIANT,
  selectedAccountId,
  selectedSubCalendarId,
  onTargetAccountChange,
  initialSlotRange,
  initialSlotIsAllDay = false,
  timeZone,
  knownAttendees = [],
  defaultCreateMeetLink = false,
  onDraftChange,
  onSubmit,
  onClose,
  isSubmitting = false,
  errorMessage = null,
}: QuickCreateBarProps) {
  const resolvedTimeZone = useMemo(
    () => timeZone || resolveSystemTimeZone(),
    [timeZone],
  );

  const targetOptions = useMemo<TargetOption[]>(() => {
    const hasSubCalendarRegistry = Array.isArray(subCalendars);
    return accounts
      .filter((account) => account.enabled)
      .map((account) => {
        const writableCalendars = hasSubCalendarRegistry
          ? subCalendars.filter(
              (cal) => cal.accountId === account.id && WRITABLE_ROLES.has(cal.accessRole),
            )
          : [];
        const defaultCalendar =
          writableCalendars.find((cal) => cal.primary) ?? writableCalendars[0] ?? null;
        return { account, writableCalendars, defaultCalendar };
      })
      .filter((option) => !hasSubCalendarRegistry || option.writableCalendars.length > 0);
  }, [accounts, subCalendars]);

  const resolvePreferredTarget = useCallback(
    (acctId?: string | null, subCalId?: string | null) => {
      if (acctId) {
        const explicitAccount = targetOptions.find((o) => o.account.id === acctId) ?? null;
        if (!explicitAccount) {
          return { accountId: null, subCalendarId: null, invalid: true };
        }
        if (subCalId) {
          const explicitCal = explicitAccount.writableCalendars.find((c) => c.id === subCalId);
          if (!explicitCal) {
            return { accountId: null, subCalendarId: null, invalid: true };
          }
          return { accountId: explicitAccount.account.id, subCalendarId: explicitCal.id, invalid: false };
        }
        return {
          accountId: explicitAccount.account.id,
          subCalendarId: explicitAccount.defaultCalendar?.id ?? null,
          invalid: false,
        };
      }

      const fallback = targetOptions[0] ?? null;
      if (!fallback) {
        return { accountId: null, subCalendarId: null, invalid: true };
      }
      return {
        accountId: fallback.account.id,
        subCalendarId: fallback.defaultCalendar?.id ?? null,
        invalid: false,
      };
    },
    [targetOptions],
  );

  const initialTarget = resolvePreferredTarget(selectedAccountId, selectedSubCalendarId);

  const [inputText, setInputText] = useState("");
  const [timingState, setTimingState] = useState<QuickCreateTimingState>(
    INITIAL_QUICK_CREATE_TIMING_STATE,
  );
  const [timeMenuOffset, setTimeMenuOffset] = useState<{ left: number; bottom: number }>({
    left: 12,
    bottom: 52,
  });
  const [extraAttendees, setExtraAttendees] = useState<string[]>([]);
  const [attendeeInput, setAttendeeInput] = useState("");
  const [videoPrefs, setVideoPrefs] = useState<VideoCallPreferences>(
    DEFAULT_VIDEO_CALL_PREFERENCES,
  );
  const [manualVideoOverride, setManualVideoOverride] =
    useState<QuickCreateVideoSelection | null>(() =>
      defaultCreateMeetLink ? { mode: "google_meet" } : null,
    );
  const [videoMenuOpen, setVideoMenuOpen] = useState(false);
  const [customVideoUrlInput, setCustomVideoUrlInput] = useState("");
  const [customVideoLabelInput, setCustomVideoLabelInput] = useState("");
  const [customVideoError, setCustomVideoError] = useState<string | null>(null);
  const [targetAccountId, setTargetAccountId] = useState<string | null>(initialTarget.accountId);
  const [targetSubCalendarId, setTargetSubCalendarId] = useState<string | null>(
    initialTarget.subCalendarId,
  );
  const [selectionInvalid, setSelectionInvalid] = useState(initialTarget.invalid);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [highlightedSuggestion, setHighlightedSuggestion] = useState(0);
  const [autocompleteSource, setAutocompleteSource] = useState<"inline" | "attendee">("inline");
  const [dismissedAutocompleteToken, setDismissedAutocompleteToken] = useState<string | null>(null);
  const [dismissedAttendeeQuery, setDismissedAttendeeQuery] = useState<string | null>(null);
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const [draftNow, setDraftNow] = useState<Date>(() => new Date());
  const idempotencyKeyRef = useRef<string>(generateIdempotencyKey());
  const openEpochRef = useRef(0);
  const prevOpenRef = useRef(false);
  const slotSignature = `${initialSlotRange?.startIso ?? ""}|${initialSlotRange?.endIso ?? ""}|${String(initialSlotIsAllDay)}|${resolvedTimeZone}`;
  const prevSlotSignatureRef = useRef(slotSignature);
  const backdropMouseDownRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const accountMenuContainerRef = useRef<HTMLDivElement>(null);
  const accountPillRef = useRef<HTMLButtonElement>(null);
  const videoMenuContainerRef = useRef<HTMLDivElement>(null);
  const videoMenuButtonRef = useRef<HTMLButtonElement>(null);
  const customVideoInputRef = useRef<HTMLInputElement>(null);
  const timeButtonRef = useRef<HTMLButtonElement>(null);
  const timeEditorContainerRef = useRef<HTMLDivElement>(null);
  const startTimeInputRef = useRef<HTMLInputElement>(null);
  const timeMenuRef = useRef<HTMLDivElement>(null);
  const mainInputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;

  // Initialize fresh draft state each time QuickCreateBar opens
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open && !wasOpen) {
      openEpochRef.current += 1;
      prevSlotSignatureRef.current = slotSignature;
      backdropMouseDownRef.current = false;
      previousFocusRef.current =
        typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setDraftNow(new Date());
      idempotencyKeyRef.current = generateIdempotencyKey();
      setLocalSubmitting(false);
      setInputText("");
      setTimingState(INITIAL_QUICK_CREATE_TIMING_STATE);
      setExtraAttendees([]);
      setAttendeeInput("");
      setVideoPrefs(loadVideoCallPreferences());
      setManualVideoOverride(defaultCreateMeetLink ? { mode: "google_meet" } : null);
      setVideoMenuOpen(false);
      setCustomVideoUrlInput("");
      setCustomVideoLabelInput("");
      setCustomVideoError(null);
      setAccountMenuOpen(false);
      setHighlightedSuggestion(0);
      setAutocompleteSource("inline");
      setDismissedAutocompleteToken(null);
      setDismissedAttendeeQuery(null);
      setLocalError(null);

      const nextTarget = resolvePreferredTarget(selectedAccountId, selectedSubCalendarId);
      setTargetAccountId(nextTarget.accountId);
      setTargetSubCalendarId(nextTarget.subCalendarId);
      setSelectionInvalid(nextTarget.invalid);

      queueMicrotask(() => mainInputRef.current?.focus());
    }
    if (!open && wasOpen) {
      openEpochRef.current += 1;
      backdropMouseDownRef.current = false;
      setLocalSubmitting(false);
      setAccountMenuOpen(false);
      setVideoMenuOpen(false);
      setTimingState(INITIAL_QUICK_CREATE_TIMING_STATE);
      onDraftChangeRef.current?.(null);

      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && typeof document !== "undefined" && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          const active = document.activeElement;
          if (
            target.isConnected &&
            (!active || active === document.body || !active.isConnected)
          ) {
            target.focus();
          }
        });
      }
    }
  }, [
    open,
    defaultCreateMeetLink,
    selectedAccountId,
    selectedSubCalendarId,
    resolvePreferredTarget,
    slotSignature,
  ]);

  // Reset manual start-time override if parent changes slot range or timezone while open
  useEffect(() => {
    if (!open) {
      prevSlotSignatureRef.current = slotSignature;
      return;
    }
    if (prevSlotSignatureRef.current !== slotSignature) {
      prevSlotSignatureRef.current = slotSignature;
      setTimingState(INITIAL_QUICK_CREATE_TIMING_STATE);
    }
  }, [open, slotSignature]);

  // Require explicit reselection if active target account/sub-calendar becomes invalid while open
  useEffect(() => {
    if (!open || !targetAccountId) {
      return;
    }
    const matchedOption = targetOptions.find((o) => o.account.id === targetAccountId);
    if (!matchedOption) {
      setSelectionInvalid(true);
      return;
    }
    if (
      Array.isArray(subCalendars) &&
      targetSubCalendarId &&
      !matchedOption.writableCalendars.some((c) => c.id === targetSubCalendarId)
    ) {
      setSelectionInvalid(true);
    }
  }, [open, targetAccountId, targetSubCalendarId, targetOptions, subCalendars]);

  const activeOption = useMemo(
    () =>
      !selectionInvalid && targetAccountId
        ? (targetOptions.find((o) => o.account.id === targetAccountId) ?? null)
        : null,
    [selectionInvalid, targetAccountId, targetOptions],
  );

  const activeSubCalendar = useMemo(() => {
    if (!activeOption || !targetSubCalendarId) {
      return activeOption?.defaultCalendar ?? null;
    }
    return (
      activeOption.writableCalendars.find((c) => c.id === targetSubCalendarId) ??
      activeOption.defaultCalendar
    );
  }, [activeOption, targetSubCalendarId]);

  const rawParsedDraft = useMemo(() => {
    if (!open) {
      return null;
    }
    return parseQuickEvent({
      input: inputText,
      now: draftNow,
      timeZone: resolvedTimeZone,
      initialSlotRange,
      initialSlotIsAllDay,
    });
  }, [open, inputText, draftNow, resolvedTimeZone, initialSlotRange, initialSlotIsAllDay]);

  const evaluatedTiming = useMemo(
    () =>
      rawParsedDraft
        ? evaluateQuickCreateTiming({
            rawParsedDraft,
            state: timingState,
            timeZone: resolvedTimeZone,
          })
        : null,
    [rawParsedDraft, timingState, resolvedTimeZone],
  );

  const effectiveDraft = evaluatedTiming?.effectiveDraft ?? null;

  const quarterHourOptions = useMemo<QuarterHourTimeOption[]>(
    () =>
      open && timingState.timeEditorOpen && evaluatedTiming
        ? buildDayQuarterHourOptions(evaluatedTiming.activeStartDateKey, resolvedTimeZone)
        : [],
    [open, timingState.timeEditorOpen, evaluatedTiming?.activeStartDateKey, resolvedTimeZone],
  );

  const activeTimeOptionKey = useMemo(() => {
    if (!effectiveDraft || effectiveDraft.isAllDay || quarterHourOptions.length === 0) {
      return null;
    }
    const startMs = Date.parse(effectiveDraft.startIso);
    let nearest = quarterHourOptions[0];
    let bestDelta = Math.abs(nearest.epochMs - startMs);
    for (const opt of quarterHourOptions) {
      const delta = Math.abs(opt.epochMs - startMs);
      if (delta < bestDelta) {
        bestDelta = delta;
        nearest = opt;
      }
    }
    return nearest.key;
  }, [effectiveDraft, quarterHourOptions]);

  const exactTimeOptionKey = useMemo(() => {
    if (!effectiveDraft || effectiveDraft.isAllDay || quarterHourOptions.length === 0) {
      return null;
    }
    const startMs = Date.parse(effectiveDraft.startIso);
    return quarterHourOptions.find((opt) => opt.epochMs === startMs)?.key ?? null;
  }, [effectiveDraft, quarterHourOptions]);

  // Measure inline time editor inside dialogRef so the upward 15-minute listbox renders outside overflow-y-auto
  useIsomorphicLayoutEffect(() => {
    if (!open || !timingState.timeEditorOpen) {
      return;
    }
    const dialogEl = dialogRef.current;
    const editorEl = timeEditorContainerRef.current;
    if (!dialogEl || !editorEl) {
      return;
    }
    const dialogRect = dialogEl.getBoundingClientRect();
    const editorRect = editorEl.getBoundingClientRect();
    if (dialogRect.width > 0 && editorRect.width > 0) {
      const maxLeft = Math.max(8, dialogRect.width - 188);
      const nextLeft = Math.max(8, Math.min(maxLeft, Math.round(editorRect.left - dialogRect.left)));
      const nextBottom = Math.max(12, Math.round(dialogRect.bottom - editorRect.top + 6));
      setTimeMenuOffset((prev) =>
        prev.left === nextLeft && prev.bottom === nextBottom
          ? prev
          : { left: nextLeft, bottom: nextBottom },
      );
    }
  }, [open, timingState.timeEditorOpen, inputText, extraAttendees.length]);

  // Auto-scroll active/nearest 15-minute option into view when opening or stepping
  useEffect(() => {
    if (!open || !timingState.timeEditorOpen || !activeTimeOptionKey) {
      return;
    }
    const menuEl = timeMenuRef.current;
    if (!menuEl) {
      return;
    }
    const activeEl = menuEl.querySelector<HTMLElement>(
      `[data-time-option-key="${activeTimeOptionKey}"]`,
    );
    if (!activeEl) {
      return;
    }
    const targetScrollTop =
      activeEl.offsetTop - Math.max(0, (menuEl.clientHeight - activeEl.offsetHeight) / 2);
    menuEl.scrollTop = Math.max(0, Math.round(targetScrollTop));
  }, [open, timingState.timeEditorOpen, activeTimeOptionKey]);

  const combinedAttendeeEmails = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const email of [...(effectiveDraft?.attendeeEmails ?? []), ...extraAttendees]) {
      const normalized = email.trim().toLowerCase();
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
    return out;
  }, [effectiveDraft?.attendeeEmails, extraAttendees]);

  const effectiveVideoSelection = useMemo<QuickCreateVideoSelection>(
    () =>
      resolveEffectiveQuickCreateVideo({
        prefs: videoPrefs,
        hasAttendees: combinedAttendeeEmails.length > 0,
        inlineVideoCall: effectiveDraft?.inlineVideoCall ?? null,
        manualOverride: manualVideoOverride,
        defaultCreateMeetLink,
      }),
    [
      videoPrefs,
      combinedAttendeeEmails.length,
      effectiveDraft?.inlineVideoCall,
      manualVideoOverride,
      defaultCreateMeetLink,
    ],
  );

  const videoPill = useMemo(
    () => formatQuickCreateVideoPill(effectiveVideoSelection, videoPrefs),
    [effectiveVideoSelection, videoPrefs],
  );

  const persistVideoPrefs = useCallback((nextPrefs: VideoCallPreferences) => {
    setVideoPrefs(nextPrefs);
    saveVideoCallPreferences(nextPrefs);
  }, []);

  const toggleQuickCreateVideoCall = useCallback(() => {
    idempotencyKeyRef.current = generateIdempotencyKey();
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
  }, [effectiveVideoSelection.mode, effectiveDraft?.inlineVideoCall, videoPrefs]);

  const applyCustomVideoUrl = useCallback(
    (saveAsPreset: boolean) => {
      const normalized = normalizeHttpsConferenceUrl(customVideoUrlInput);
      if (!normalized) {
        setCustomVideoError("Enter a valid https:// video call link (Zoom, Teams, Webex, etc.)");
        customVideoInputRef.current?.focus();
        return;
      }
      setCustomVideoError(null);
      idempotencyKeyRef.current = generateIdempotencyKey();
      const label = customVideoLabelInput.trim() || undefined;
      if (saveAsPreset) {
        const res = upsertVideoCallPreset(videoPrefs, {
          url: normalized,
          label,
          makePreferred: videoPrefs.presets.length === 0,
        });
        if (res.ok) {
          persistVideoPrefs(res.prefs);
          setManualVideoOverride({
            mode: "custom_url",
            url: res.preset.url,
            label: res.preset.label,
          });
        }
      } else {
        setManualVideoOverride({
          mode: "custom_url",
          url: normalized,
          label,
        });
      }
      setCustomVideoUrlInput("");
      setCustomVideoLabelInput("");
      setVideoMenuOpen(false);
      queueMicrotask(() => mainInputRef.current?.focus());
    },
    [customVideoLabelInput, customVideoUrlInput, persistVideoPrefs, videoPrefs],
  );

  // Emit live ghost-block draft for grid preview whenever effective draft or target account changes
  useEffect(() => {
    if (!open || !effectiveDraft || !activeOption) {
      onDraftChangeRef.current?.(null);
      return;
    }
    onDraftChangeRef.current?.({
      title: effectiveDraft.title || "New event",
      startIso: effectiveDraft.startIso,
      endIso: effectiveDraft.endIso,
      isAllDay: effectiveDraft.isAllDay,
      timeZone: effectiveDraft.timeZone,
      accountId: activeOption.account.id,
      ...(activeSubCalendar ? { subCalendarId: activeSubCalendar.id } : {}),
      colorHex: activeOption.account.colorHex,
      shortLabel: activeOption.account.shortLabel,
      location: effectiveDraft.location,
      attendeeEmails: combinedAttendeeEmails,
      createMeetLink: effectiveVideoSelection.mode === "google_meet",
      videoCallMode: effectiveVideoSelection.mode,
      customConferenceUrl:
        effectiveVideoSelection.mode === "custom_url" ? effectiveVideoSelection.url : null,
    });
  }, [
    open,
    effectiveDraft,
    activeOption,
    activeSubCalendar,
    combinedAttendeeEmails,
    effectiveVideoSelection,
  ]);

  const normalizedSuggestions = useMemo(
    () => (open ? normalizeAttendeeInputs(knownAttendees) : []),
    [open, knownAttendees],
  );

  const inlineToken = useMemo(() => extractInlineAttendeeToken(inputText), [inputText]);

  const trimmedAttendeeInput = attendeeInput.trim();
  const { query: activeQuery, isInline: autocompleteIsInline } = useMemo(
    () =>
      resolveQuickCreateAutocomplete({
        source: autocompleteSource,
        inlineQuery: inlineToken?.query ?? null,
        attendeeQuery: trimmedAttendeeInput,
        dismissedInlineQuery: dismissedAutocompleteToken,
        dismissedAttendeeQuery,
      }),
    [
      autocompleteSource,
      inlineToken?.query,
      trimmedAttendeeInput,
      dismissedAutocompleteToken,
      dismissedAttendeeQuery,
    ],
  );

  const suggestions = useMemo<AttendeeSuggestion[]>(() => {
    if (!activeQuery) {
      return [];
    }
    return filterAttendeeSuggestions(
      normalizedSuggestions,
      activeQuery,
      combinedAttendeeEmails,
      5,
    );
  }, [activeQuery, normalizedSuggestions, combinedAttendeeEmails]);

  useEffect(() => {
    setHighlightedSuggestion(0);
  }, [activeQuery]);

  const selectTargetOption = useCallback(
    (option: TargetOption, explicitSubCalId?: string) => {
      const subCal =
        (explicitSubCalId
          ? option.writableCalendars.find((c) => c.id === explicitSubCalId)
          : null) ?? option.defaultCalendar;
      const nextSubCalId = subCal?.id ?? null;
      if (option.account.id !== targetAccountId || nextSubCalId !== targetSubCalendarId) {
        idempotencyKeyRef.current = generateIdempotencyKey();
      }
      setTargetAccountId(option.account.id);
      setTargetSubCalendarId(nextSubCalId);
      setSelectionInvalid(false);
      setAccountMenuOpen(false);
      setLocalError(null);
      onTargetAccountChange?.(option.account.id, subCal?.id);
      queueMicrotask(() => mainInputRef.current?.focus());
    },
    [onTargetAccountChange, targetAccountId, targetSubCalendarId],
  );

  const cycleTargetAccount = useCallback(
    (direction: 1 | -1) => {
      if (targetOptions.length === 0) {
        setSelectionInvalid(true);
        return;
      }
      const currentIdx = targetAccountId
        ? targetOptions.findIndex((o) => o.account.id === targetAccountId)
        : -1;
      const nextIdx =
        currentIdx === -1
          ? 0
          : (currentIdx + direction + targetOptions.length) % targetOptions.length;
      selectTargetOption(targetOptions[nextIdx]);
    },
    [targetOptions, targetAccountId, selectTargetOption],
  );

  const updateMainInputText = useCallback(
    (nextText: string) => {
      setInputText(nextText);
      const nextRawDraft = parseQuickEvent({
        input: nextText,
        now: draftNow,
        timeZone: resolvedTimeZone,
        initialSlotRange,
        initialSlotIsAllDay,
      });
      setTimingState((prev) =>
        reconcileQuickCreateTimingOnInput(prev, nextRawDraft, resolvedTimeZone, draftNow),
      );
    },
    [draftNow, resolvedTimeZone, initialSlotRange, initialSlotIsAllDay],
  );

  const applySuggestion = useCallback(
    (suggestion: AttendeeSuggestion) => {
      if (autocompleteIsInline && inlineToken) {
        const before = inputText.slice(0, inlineToken.startIdx);
        const after = inputText.slice(inlineToken.endIdx);
        updateMainInputText(`${before}${suggestion.email} ${after}`.replace(/\s{2,}/g, " "));
        setDismissedAutocompleteToken(null);
        queueMicrotask(() => mainInputRef.current?.focus());
      } else {
        setExtraAttendees((prev) =>
          prev.includes(suggestion.email) ? prev : [...prev, suggestion.email],
        );
        setAttendeeInput("");
        setDismissedAttendeeQuery(null);
      }
    },
    [autocompleteIsInline, inlineToken, inputText, updateMainInputText],
  );

  const dismissSuggestions = useCallback(() => {
    if (inlineToken) {
      setDismissedAutocompleteToken(inlineToken.query);
    }
    if (trimmedAttendeeInput) {
      setDismissedAttendeeQuery(trimmedAttendeeInput);
    }
  }, [inlineToken, trimmedAttendeeInput]);

  const busy = isSubmitting || localSubmitting;

  const focusAndSelectStartTimeInput = useCallback(() => {
    queueMicrotask(() => {
      const el = startTimeInputRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    });
  }, []);

  const handleOpenTimeEditor = useCallback(
    (initialStepDirection?: 1 | -1) => {
      if (busy || !rawParsedDraft) {
        return;
      }
      dismissSuggestions();
      setAccountMenuOpen(false);
      setVideoMenuOpen(false);
      setLocalError(null);
      setTimingState((prev) => {
        const opened = openQuickCreateTimeEditor(prev, rawParsedDraft, resolvedTimeZone);
        if (initialStepDirection !== undefined) {
          return stepQuickCreateTimingState({
            state: opened,
            rawParsedDraft,
            direction: initialStepDirection,
            timeZone: resolvedTimeZone,
          });
        }
        return opened;
      });
      focusAndSelectStartTimeInput();
    },
    [busy, rawParsedDraft, dismissSuggestions, resolvedTimeZone, focusAndSelectStartTimeInput],
  );

  const handleStepStartTime = useCallback(
    (direction: 1 | -1) => {
      if (busy || !rawParsedDraft) {
        return;
      }
      setLocalError(null);
      setTimingState((prev) =>
        stepQuickCreateTimingState({
          state: prev,
          rawParsedDraft,
          direction,
          timeZone: resolvedTimeZone,
        }),
      );
    },
    [busy, rawParsedDraft, resolvedTimeZone],
  );

  const handleSelectTimeOption = useCallback(
    (option: QuarterHourTimeOption) => {
      if (busy || !rawParsedDraft) {
        return;
      }
      setLocalError(null);
      setTimingState(
        selectQuickCreateTimeOption({
          rawParsedDraft,
          option,
        }),
      );
      queueMicrotask(() => mainInputRef.current?.focus());
    },
    [busy, rawParsedDraft],
  );

  const openAccountMenu = useCallback(() => {
    dismissSuggestions();
    setVideoMenuOpen(false);
    if (rawParsedDraft && timingState.timeEditorOpen) {
      const committed = commitPendingQuickCreateTime({
        state: timingState,
        rawParsedDraft,
        timeZone: resolvedTimeZone,
        closeEditor: true,
        confirmOpenDefault: false,
      });
      if (committed.ok) {
        setTimingState(committed.nextState);
      }
    }
    setAccountMenuOpen(true);
  }, [dismissSuggestions, rawParsedDraft, timingState, resolvedTimeZone]);

  const openVideoMenu = useCallback(() => {
    dismissSuggestions();
    setAccountMenuOpen(false);
    setCustomVideoError(null);
    if (effectiveVideoSelection.mode === "custom_url") {
      setCustomVideoUrlInput(effectiveVideoSelection.url);
    }
    if (rawParsedDraft && timingState.timeEditorOpen) {
      const committed = commitPendingQuickCreateTime({
        state: timingState,
        rawParsedDraft,
        timeZone: resolvedTimeZone,
        closeEditor: true,
        confirmOpenDefault: false,
      });
      if (committed.ok) {
        setTimingState(committed.nextState);
      }
    }
    setVideoMenuOpen(true);
  }, [
    dismissSuggestions,
    effectiveVideoSelection,
    rawParsedDraft,
    timingState,
    resolvedTimeZone,
  ]);

  const handleClose = useCallback(() => {
    setAccountMenuOpen(false);
    setVideoMenuOpen(false);
    setTimingState(INITIAL_QUICK_CREATE_TIMING_STATE);
    onDraftChangeRef.current?.(null);
    onClose();
  }, [onClose]);

  const handleEscape = useCallback(() => {
    if (suggestions.length > 0) {
      dismissSuggestions();
      return;
    }
    if (timingState.timeEditorOpen) {
      setTimingState((prev) => escapeQuickCreateTimeEditor(prev));
      setLocalError(null);
      queueMicrotask(() => timeButtonRef.current?.focus());
      return;
    }
    if (videoMenuOpen) {
      setVideoMenuOpen(false);
      setCustomVideoError(null);
      queueMicrotask(() => videoMenuButtonRef.current?.focus());
      return;
    }
    if (accountMenuOpen) {
      setAccountMenuOpen(false);
      queueMicrotask(() => accountPillRef.current?.focus());
      return;
    }
    handleClose();
  }, [
    suggestions.length,
    dismissSuggestions,
    timingState.timeEditorOpen,
    videoMenuOpen,
    accountMenuOpen,
    handleClose,
  ]);

  const handleEscapeRef = useRef(handleEscape);
  handleEscapeRef.current = handleEscape;

  // Document-level fallback so Escape and Tab stay owned by QuickCreateBar even if focus falls outside
  useEffect(() => {
    if (!open || !isActiveOverlay || typeof document === "undefined") {
      return;
    }
    const handleDocumentKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingKeyEvent(e)) {
        return;
      }
      if (
        e.key === "Escape" &&
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        e.preventDefault();
        e.stopPropagation();
        handleEscapeRef.current();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const active = document.activeElement;
        if (!active || !dialogRef.current.contains(active)) {
          handleDialogTabTrap(e, dialogRef.current);
        }
      }
    };
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => {
      document.removeEventListener("keydown", handleDocumentKeyDown);
    };
  }, [open, isActiveOverlay]);

  const handleSubmit = useCallback(async () => {
    if (!rawParsedDraft || !evaluatedTiming || !effectiveDraft || isSubmitting || localSubmitting) {
      return;
    }
    if (evaluatedTiming.activeTimeError) {
      setLocalError(evaluatedTiming.activeTimeError);
      if (timingState.timeEditorOpen) {
        startTimeInputRef.current?.focus();
      }
      return;
    }
    if (selectionInvalid || !activeOption) {
      setLocalError("Select a writable target Google account before creating this event.");
      return;
    }
    if (effectiveDraft.invalidAttendeeTokens.length > 0) {
      setLocalError(
        `Check attendee email address: ${effectiveDraft.invalidAttendeeTokens.join(", ")}`,
      );
      mainInputRef.current?.focus();
      return;
    }
    if (!effectiveDraft.title.trim()) {
      setLocalError("Enter an event title before pressing Enter.");
      mainInputRef.current?.focus();
      return;
    }

    const committedTiming = commitPendingQuickCreateTime({
      state: timingState,
      rawParsedDraft,
      timeZone: resolvedTimeZone,
      closeEditor: true,
    });
    if (!committedTiming.ok) {
      setLocalError(committedTiming.error);
      startTimeInputRef.current?.focus();
      return;
    }
    setTimingState(committedTiming.nextState);

    const request = draftToCreateEventRequest(effectiveDraft, {
      accountId: activeOption.account.id,
      ...(activeSubCalendar ? { subCalendarId: activeSubCalendar.id } : {}),
      extraAttendeeEmails: extraAttendees,
      videoCallMode: effectiveVideoSelection.mode,
      ...(effectiveVideoSelection.mode === "custom_url"
        ? { customConferenceUrl: effectiveVideoSelection.url }
        : {}),
    });

    const submitEpoch = openEpochRef.current;
    setLocalError(null);
    setLocalSubmitting(true);
    try {
      const idempotencyKey = idempotencyKeyRef.current;
      if (onSubmit) {
        await onSubmit(request, { idempotencyKey, draft: effectiveDraft });
      } else {
        const response = await fetch("/api/events", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(request),
        });
        if (!response.ok) {
          const payload = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(payload?.error || `Failed to create event (${response.status})`);
        }
      }
      if (openEpochRef.current !== submitEpoch) {
        return;
      }
      idempotencyKeyRef.current = generateIdempotencyKey();
      onDraftChangeRef.current?.(null);
      onClose();
    } catch (error) {
      if (openEpochRef.current !== submitEpoch) {
        return;
      }
      setLocalError(error instanceof Error ? error.message : "Failed to save event");
    } finally {
      if (openEpochRef.current === submitEpoch) {
        setLocalSubmitting(false);
      }
    }
  }, [
    rawParsedDraft,
    evaluatedTiming,
    effectiveDraft,
    timingState,
    resolvedTimeZone,
    isSubmitting,
    localSubmitting,
    selectionInvalid,
    activeOption,
    activeSubCalendar,
    extraAttendees,
    effectiveVideoSelection,
    onSubmit,
    onClose,
  ]);

  const handleContainerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (isComposingKeyEvent(e.nativeEvent)) {
        return;
      }

      // Stop bubbling to global Vimcal single-key handlers while quick-create is active
      e.stopPropagation();

      if (!e.defaultPrevented && handleDialogTabTrap(e, dialogRef.current)) {
        return;
      }

      // Cmd+1..9 (or Ctrl+1..9) switches target write account directly without toggling grid visibility
      const digitMatch =
        (e.code && /^Digit([1-9])$/.exec(e.code)?.[1]) ??
        (/^[1-9]$/.test(e.key) ? e.key : null);
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && digitMatch) {
        e.preventDefault();
        e.nativeEvent?.stopImmediatePropagation?.();
        const index = Number.parseInt(digitMatch, 10) - 1;
        const chosen = targetOptions[index];
        if (chosen) {
          selectTargetOption(chosen);
        }
        return;
      }

      const isKeyM = e.code === "KeyM" || e.key.toLowerCase() === "m";
      if (
        (e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey && isKeyM) ||
        (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && isKeyM)
      ) {
        e.preventDefault();
        toggleQuickCreateVideoCall();
        return;
      }

      // Option+T (Alt+KeyT) opens/focuses the start-time editor directly from any field without breaking Tab account cycling
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === "KeyT") {
        e.preventDefault();
        handleOpenTimeEditor();
        return;
      }

      if (
        isActiveOverlay &&
        !e.defaultPrevented &&
        e.key === "Escape" &&
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        e.preventDefault();
        handleEscape();
      }
    },
    [
      targetOptions,
      selectTargetOption,
      toggleQuickCreateVideoCall,
      handleOpenTimeEditor,
      isActiveOverlay,
      handleEscape,
    ],
  );

  const handleMainInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (isComposingKeyEvent(e.nativeEvent)) {
        return;
      }
      if (suggestions.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHighlightedSuggestion((prev) => (prev + 1) % suggestions.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHighlightedSuggestion((prev) => (prev - 1 + suggestions.length) % suggestions.length);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          applySuggestion(suggestions[highlightedSuggestion] ?? suggestions[0]);
          return;
        }
      }

      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        cycleTargetAccount(1);
        return;
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void handleSubmit();
      }
    },
    [
      suggestions,
      highlightedSuggestion,
      applySuggestion,
      cycleTargetAccount,
      handleSubmit,
    ],
  );

  if (!open || !rawParsedDraft || !evaluatedTiming || !effectiveDraft) {
    return null;
  }

  const invalidEmailError =
    effectiveDraft.invalidAttendeeTokens.length > 0
      ? `Invalid attendee email: ${effectiveDraft.invalidAttendeeTokens.join(", ")}`
      : null;
  const activeTimeError = evaluatedTiming.activeTimeError;
  const visibleError = localError || errorMessage || activeTimeError || invalidEmailError;
  const showSubCalendarChip =
    Boolean(activeSubCalendar) &&
    Boolean(activeOption) &&
    (!activeSubCalendar?.primary || (activeOption?.writableCalendars.length ?? 0) > 1);
  const isClassic = variantSpec.id === "baseline";
  const isLightPanel = variantSpec.isLightCanvas;
  const activeAccountChord = activeOption
    ? resolveAccountChordFromColorHex(variantSpec, activeOption.account.colorHex)
    : null;
  const activeAccountIndicator = activeOption
    ? resolveAccountIndicatorColors(
        variantSpec,
        activeOption.account.colorHex,
        activeAccountChord?.fill ?? variantSpec.canvas.panelBg,
      )
    : null;

  return (
    <div
      data-testid="quick-create-backdrop"
      onMouseDown={(e) => {
        backdropMouseDownRef.current = e.target === e.currentTarget && e.button === 0;
      }}
      onClick={(e) => {
        const shouldClose = backdropMouseDownRef.current && e.target === e.currentTarget;
        backdropMouseDownRef.current = false;
        if (shouldClose) {
          e.stopPropagation();
          handleClose();
        }
      }}
      className="app-no-drag fixed inset-0 z-50 flex items-end justify-center bg-black/20 px-4 pb-5"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Quick create event"
        tabIndex={-1}
        data-testid="quick-create-bar"
        data-keyboard-modal="true"
        data-keyboard-suppress="true"
        onKeyDown={handleContainerKeyDown}
        onMouseDown={(e) => {
          backdropMouseDownRef.current = false;
          const targetNode = e.target as Node;
          if (
            accountMenuOpen &&
            accountMenuContainerRef.current &&
            !accountMenuContainerRef.current.contains(targetNode)
          ) {
            setAccountMenuOpen(false);
          }
          if (
            videoMenuOpen &&
            videoMenuContainerRef.current &&
            !videoMenuContainerRef.current.contains(targetNode)
          ) {
            setVideoMenuOpen(false);
          }
          if (
            timingState.timeEditorOpen &&
            (!timeEditorContainerRef.current ||
              !timeEditorContainerRef.current.contains(targetNode)) &&
            (!timeMenuRef.current || !timeMenuRef.current.contains(targetNode))
          ) {
            const targetEl = targetNode instanceof HTMLElement ? targetNode : null;
            const isSubmitClick = Boolean(targetEl?.closest('[data-testid="quick-create-submit"]'));
            const committed = commitPendingQuickCreateTime({
              state: timingState,
              rawParsedDraft,
              timeZone: resolvedTimeZone,
              closeEditor: !isSubmitClick,
              confirmOpenDefault: isSubmitClick,
            });
            if (committed.ok) {
              setTimingState(committed.nextState);
            }
          }
        }}
        className="relative w-full max-w-3xl rounded-2xl border border-[var(--dc-panel-border)] bg-[var(--dc-panel-bg)] p-3 text-[var(--dc-panel-ink)] shadow-2xl backdrop-blur-xl outline-none"
      >
        <div className="flex items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {/* Prominent color-coded target-account switcher pill at the front */}
            <div ref={accountMenuContainerRef} className="relative max-w-full">
              <button
                ref={accountPillRef}
                type="button"
                data-testid="target-account-pill"
                aria-haspopup="listbox"
                aria-expanded={accountMenuOpen}
                title={
                  activeOption
                    ? `Creating on ${activeOption.account.shortLabel} (${activeOption.account.email})${
                        activeSubCalendar && !activeSubCalendar.primary
                          ? ` — ${activeSubCalendar.summary}`
                          : ""
                      } — Tab or Cmd+1..9 to switch`
                    : "Select target Google account"
                }
                onClick={() => {
                  if (accountMenuOpen) {
                    setAccountMenuOpen(false);
                  } else {
                    openAccountMenu();
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" && !accountMenuOpen) {
                    e.preventDefault();
                    openAccountMenu();
                  }
                }}
                className="dc-focusable flex max-w-[min(100%,260px)] items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold tracking-tight transition"
                style={
                  activeOption && activeAccountChord
                    ? isClassic
                      ? {
                          borderColor: activeOption.account.colorHex,
                          backgroundColor: `${activeOption.account.colorHex}26`,
                          color: "#f9fafb",
                        }
                      : {
                          borderColor: activeAccountChord.perimeter,
                          backgroundColor: activeAccountChord.fill,
                          color: activeAccountChord.ink,
                        }
                    : isLightPanel
                      ? {
                          borderColor: "#b45309",
                          backgroundColor: "#fef3c7",
                          color: "#78350f",
                        }
                      : {
                          borderColor: "#f59e0b",
                          backgroundColor: "rgba(245, 158, 11, 0.16)",
                          color: "#fde68a",
                        }
                }
              >
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full border"
                  style={
                    activeOption && activeAccountIndicator
                      ? isClassic
                        ? {
                            backgroundColor: activeOption.account.colorHex,
                            borderColor: activeOption.account.colorHex,
                          }
                        : {
                            backgroundColor: activeAccountIndicator.coreBg,
                            borderColor: activeAccountIndicator.ringColor,
                          }
                      : {
                          backgroundColor: isLightPanel ? "#b45309" : "#f59e0b",
                          borderColor: isLightPanel ? "#b45309" : "#f59e0b",
                        }
                  }
                />
                <span
                  className={`truncate ${
                    showSubCalendarChip && activeSubCalendar ? "max-w-[110px] shrink-0" : ""
                  }`}
                >
                  {activeOption ? activeOption.account.shortLabel : "Select target account"}
                </span>
                {showSubCalendarChip && activeSubCalendar ? (
                  <span
                    className="min-w-0 truncate rounded px-1.5 py-0.5 text-[10px] font-medium"
                    style={
                      activeAccountChord && !isClassic
                        ? {
                            backgroundColor: activeAccountChord.badgeBg,
                            color: activeAccountChord.badgeInk,
                          }
                        : {
                            backgroundColor: "rgba(0, 0, 0, 0.3)",
                            color: "#e5e7eb",
                          }
                    }
                  >
                    {activeSubCalendar.summary}
                  </span>
                ) : null}
              </button>

              {accountMenuOpen && (
                <div
                  role="listbox"
                  aria-label="Target Google account"
                  data-testid="target-account-menu"
                  className="absolute bottom-full left-0 z-50 mb-1.5 max-h-[min(40vh,300px)] w-[min(calc(100vw-3.5rem),340px)] overflow-y-auto rounded-xl border border-[var(--dc-panel-border)] bg-[var(--dc-panel-bg)] p-1.5 text-[var(--dc-panel-ink)] shadow-2xl"
                >
                  {targetOptions.length === 0 ? (
                    <div
                      className={`px-2.5 py-2 text-xs ${
                        isLightPanel ? "text-amber-900" : "text-amber-300"
                      }`}
                    >
                      No enabled writable Google calendars available.
                    </div>
                  ) : (
                    targetOptions.map((option, idx) => {
                      const selected = activeOption?.account.id === option.account.id;
                      const optIndicator = resolveAccountIndicatorColors(
                        variantSpec,
                        option.account.colorHex,
                        selected
                          ? variantSpec.canvas.selectedRowBg
                          : variantSpec.canvas.panelBg,
                      );
                      return (
                        <div key={option.account.id} className="space-y-1">
                          <button
                            type="button"
                            role="option"
                            aria-selected={selected}
                            onClick={() => selectTargetOption(option)}
                            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                              selected
                                ? "bg-[var(--dc-selected-row-bg)] text-[var(--dc-selected-row-ink)]"
                                : "text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                            }`}
                          >
                            <span className="flex min-w-0 flex-1 items-center gap-2">
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full border"
                                style={{
                                  backgroundColor: optIndicator.coreBg,
                                  borderColor: optIndicator.ringColor,
                                }}
                              />
                              <span className="shrink-0 font-medium">
                                {option.account.shortLabel}
                              </span>
                              <span className="min-w-0 truncate text-[11px] opacity-75">
                                {option.account.email}
                              </span>
                            </span>
                            {idx < 9 && (
                              <kbd className="shrink-0 rounded border border-current/20 px-1.5 py-0.5 text-[10px] opacity-85">
                                ⌘{idx + 1}
                              </kbd>
                            )}
                          </button>

                          {selected && option.writableCalendars.length > 1 && (
                            <div className="ml-5 space-y-0.5 border-l border-[var(--dc-subtle-border)] pl-2">
                              {option.writableCalendars.map((cal) => {
                                const calSelected = activeSubCalendar?.id === cal.id;
                                return (
                                  <button
                                    key={cal.id}
                                    type="button"
                                    onClick={() => selectTargetOption(option, cal.id)}
                                    className={`block w-full truncate rounded px-2 py-1 text-left text-[11px] ${
                                      calSelected
                                        ? "bg-[var(--dc-selected-row-bg)] font-medium text-[var(--dc-selected-row-ink)]"
                                        : "text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
                                    }`}
                                  >
                                    {cal.summary}
                                    {cal.primary ? " (Primary)" : ""}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* Natural-language event input */}
            <input
              ref={mainInputRef}
              type="text"
              data-testid="quick-create-input"
              value={inputText}
              onFocus={() => {
                setAutocompleteSource("inline");
                if (accountMenuOpen) {
                  setAccountMenuOpen(false);
                }
              }}
              onChange={(e) => {
                updateMainInputText(e.target.value);
                setAutocompleteSource("inline");
                setDismissedAutocompleteToken(null);
                if (accountMenuOpen) {
                  setAccountMenuOpen(false);
                }
                if (localError) {
                  setLocalError(null);
                }
              }}
              onKeyDown={handleMainInputKeyDown}
              placeholder='Sync with alex@example.com Thu 2pm 45m at Zoom'
              aria-label="Event quick-create input"
              className="dc-themed-input min-w-[140px] flex-1 basis-[180px] bg-transparent px-1 py-1 text-sm text-[var(--dc-panel-ink)] focus:outline-none"
            />

            <div className="flex shrink-0 items-center gap-1.5">
              {/* Video call toggle + provider options menu (Google Meet, Zoom, Teams, Webex, saved presets) */}
              <div ref={videoMenuContainerRef} className="relative flex items-center">
                <button
                  type="button"
                  data-testid="quick-create-meet-toggle"
                  aria-pressed={videoPill.active}
                  title={`Toggle video call (${videoPill.providerLabel}) — ⌥M or ⌘⇧M`}
                  onClick={toggleQuickCreateVideoCall}
                  className={`dc-focusable rounded-l-lg border-y border-l px-2.5 py-1 text-xs font-medium transition ${
                    videoPill.active
                      ? "border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] text-[var(--dc-slot-ink)]"
                      : "border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] text-[var(--dc-panel-muted)] hover:text-[var(--dc-panel-ink)]"
                  }`}
                >
                  {videoPill.label}
                </button>
                <button
                  ref={videoMenuButtonRef}
                  type="button"
                  data-testid="quick-create-video-menu-button"
                  aria-label="Video call options"
                  aria-haspopup="dialog"
                  aria-expanded={videoMenuOpen}
                  title="Choose video call provider (Google Meet, Zoom, Teams, custom link, auto-add rules)"
                  onClick={() => {
                    if (videoMenuOpen) {
                      setVideoMenuOpen(false);
                    } else {
                      openVideoMenu();
                    }
                  }}
                  className={`dc-focusable rounded-r-lg border px-1.5 py-1 text-[10px] leading-none transition ${
                    videoPill.active
                      ? "border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] text-[var(--dc-slot-ink)] hover:opacity-90"
                      : "border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
                  }`}
                >
                  ▾
                </button>

                {videoMenuOpen && (
                  <div
                    role="dialog"
                    aria-label="Video call options"
                    data-testid="quick-create-video-menu"
                    className="absolute right-0 bottom-full z-50 mb-1.5 w-[min(calc(100vw-3.5rem),340px)] rounded-xl border border-[var(--dc-panel-border)] bg-[var(--dc-panel-bg)] p-2.5 text-xs text-[var(--dc-panel-ink)] shadow-2xl"
                  >
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--dc-panel-muted)]">
                        Video Call for This Event
                      </span>
                      <span className="text-[10px] text-[var(--dc-panel-muted)]">⌥M / ⌘⇧M</span>
                    </div>

                    <div className="space-y-1">
                      <button
                        type="button"
                        data-testid="video-option-none"
                        onClick={() => {
                          idempotencyKeyRef.current = generateIdempotencyKey();
                          setManualVideoOverride({ mode: "none" });
                          setVideoMenuOpen(false);
                          queueMicrotask(() => mainInputRef.current?.focus());
                        }}
                        className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition ${
                          effectiveVideoSelection.mode === "none"
                            ? "bg-[var(--dc-selected-row-bg)] font-medium text-[var(--dc-selected-row-ink)]"
                            : "text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                        }`}
                      >
                        <span>No video call</span>
                        {effectiveVideoSelection.mode === "none" ? (
                          <span className="text-[10px]">✓</span>
                        ) : null}
                      </button>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          data-testid="video-option-google-meet"
                          onClick={() => {
                            idempotencyKeyRef.current = generateIdempotencyKey();
                            setManualVideoOverride({ mode: "google_meet" });
                            setVideoMenuOpen(false);
                            queueMicrotask(() => mainInputRef.current?.focus());
                          }}
                          className={`flex min-w-0 flex-1 items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition ${
                            effectiveVideoSelection.mode === "google_meet"
                              ? "border border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] font-medium text-[var(--dc-slot-ink)]"
                              : "text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                          }`}
                        >
                          <span>Google Meet (auto-generate)</span>
                          {effectiveVideoSelection.mode === "google_meet" ? (
                            <span className="text-[10px]">✓</span>
                          ) : null}
                        </button>
                        {videoPrefs.presets.length > 0 && (
                          <button
                            type="button"
                            title="Use Google Meet as your default video provider"
                            onClick={() =>
                              persistVideoPrefs({
                                ...videoPrefs,
                                preferredProvider: "google_meet",
                              })
                            }
                            className={`shrink-0 rounded px-1.5 py-1 text-[10px] transition ${
                              videoPrefs.preferredProvider === "google_meet"
                                ? "bg-[var(--dc-selected-row-bg)] font-medium text-[var(--dc-selected-row-ink)]"
                                : "text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
                            }`}
                          >
                            {videoPrefs.preferredProvider === "google_meet" ? "Default" : "Set default"}
                          </button>
                        )}
                      </div>

                      {videoPrefs.presets.map((preset) => {
                        const isSelected =
                          effectiveVideoSelection.mode === "custom_url" &&
                          effectiveVideoSelection.url === preset.url;
                        const isDefault =
                          videoPrefs.preferredProvider === `preset:${preset.id}`;
                        return (
                          <div key={preset.id} className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => {
                                idempotencyKeyRef.current = generateIdempotencyKey();
                                setManualVideoOverride({
                                  mode: "custom_url",
                                  url: preset.url,
                                  label: preset.label,
                                });
                                setVideoMenuOpen(false);
                                queueMicrotask(() => mainInputRef.current?.focus());
                              }}
                              className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition ${
                                isSelected
                                  ? "border border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] font-medium text-[var(--dc-slot-ink)]"
                                  : "text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                              }`}
                            >
                              <span className="min-w-0 truncate">
                                <span className="font-medium">{preset.label}</span>
                                <span className="ml-1.5 text-[10px] opacity-75">
                                  {preset.provider}
                                </span>
                              </span>
                              {isSelected ? (
                                <span className="shrink-0 text-[10px]">✓</span>
                              ) : null}
                            </button>
                            <button
                              type="button"
                              title="Use this room as your default video provider"
                              onClick={() =>
                                persistVideoPrefs({
                                  ...videoPrefs,
                                  preferredProvider: `preset:${preset.id}`,
                                })
                              }
                              className={`shrink-0 rounded px-1.5 py-1 text-[10px] transition ${
                                isDefault
                                  ? "bg-[var(--dc-selected-row-bg)] font-medium text-[var(--dc-selected-row-ink)]"
                                  : "text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
                              }`}
                            >
                              {isDefault ? "Default" : "Set default"}
                            </button>
                            <button
                              type="button"
                              aria-label={`Remove saved preset ${preset.label}`}
                              title="Remove preset"
                              onClick={() =>
                                persistVideoPrefs(removeVideoCallPreset(videoPrefs, preset.id))
                              }
                              className="shrink-0 rounded px-1.5 py-1 text-[var(--dc-panel-muted)] hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
                            >
                              ×
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {/* Custom Zoom / Teams / Webex / Personal Room Link */}
                    <div className="mt-2.5 border-t border-[var(--dc-subtle-border)] pt-2">
                      <label className="block text-[10px] font-semibold uppercase tracking-wider text-[var(--dc-panel-muted)]">
                        Custom Link (Zoom, Teams, Webex…)
                      </label>
                      <input
                        ref={customVideoInputRef}
                        type="url"
                        data-testid="quick-create-custom-video-input"
                        value={customVideoUrlInput}
                        onChange={(e) => {
                          setCustomVideoUrlInput(e.target.value);
                          if (customVideoError) setCustomVideoError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            e.stopPropagation();
                            applyCustomVideoUrl(false);
                          }
                        }}
                        placeholder="https://zoom.us/j/... or Teams / Webex URL"
                        className="dc-themed-input mt-1 w-full rounded-lg border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-2.5 py-1.5 text-xs text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
                      />
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <input
                          type="text"
                          value={customVideoLabelInput}
                          onChange={(e) => setCustomVideoLabelInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              e.stopPropagation();
                              applyCustomVideoUrl(true);
                            }
                          }}
                          placeholder="Preset name (optional)"
                          className="dc-themed-input min-w-0 flex-1 rounded-lg border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-2 py-1 text-[11px] text-[var(--dc-input-ink)] focus:border-[var(--dc-focus-ring)] focus:outline-none"
                        />
                        <button
                          type="button"
                          data-testid="quick-create-use-custom-video"
                          onClick={() => applyCustomVideoUrl(false)}
                          className="dc-focusable shrink-0 rounded-lg border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-1 text-[11px] font-medium text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                        >
                          Use link
                        </button>
                        <button
                          type="button"
                          data-testid="quick-create-save-video-preset"
                          onClick={() => applyCustomVideoUrl(true)}
                          className="dc-focusable shrink-0 rounded-lg bg-[var(--dc-cta-bg)] px-2 py-1 text-[11px] font-medium text-[var(--dc-cta-ink)] hover:opacity-90"
                        >
                          Save room
                        </button>
                      </div>
                      {customVideoError ? (
                        <p
                          className={`mt-1 text-[11px] ${
                            isLightPanel ? "text-rose-800" : "text-rose-300"
                          }`}
                        >
                          {customVideoError}
                        </p>
                      ) : null}
                    </div>

                    {/* Auto-add default rule */}
                    <div className="mt-2.5 border-t border-[var(--dc-subtle-border)] pt-2">
                      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--dc-panel-muted)]">
                        Auto-add Default Video Call
                      </div>
                      <div className="grid grid-cols-3 gap-1">
                        {(
                          [
                            { id: "guests", label: "With guests" },
                            { id: "always", label: "Always" },
                            { id: "manual", label: "Manual" },
                          ] as const satisfies ReadonlyArray<{
                            id: AutoVideoCallPolicy;
                            label: string;
                          }>
                        ).map((opt) => {
                          const active = videoPrefs.autoAddPolicy === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              data-testid={`video-auto-policy-${opt.id}`}
                              onClick={() =>
                                persistVideoPrefs({
                                  ...videoPrefs,
                                  autoAddPolicy: opt.id,
                                })
                              }
                              className={`dc-focusable rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                                active
                                  ? "border-[var(--dc-selected-row-border)] bg-[var(--dc-selected-row-bg)] text-[var(--dc-selected-row-ink)]"
                                  : "border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] text-[var(--dc-panel-muted)] hover:text-[var(--dc-panel-ink)]"
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                data-testid="quick-create-submit"
                disabled={
                  busy ||
                  selectionInvalid ||
                  !activeOption ||
                  Boolean(activeTimeError) ||
                  effectiveDraft.invalidAttendeeTokens.length > 0 ||
                  !effectiveDraft.title.trim()
                }
                onClick={() => void handleSubmit()}
                className="dc-focusable rounded-lg bg-[var(--dc-cta-bg)] px-3 py-1 text-xs font-semibold text-[var(--dc-cta-ink)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy ? "Saving…" : "Create"}
              </button>
            </div>
          </div>

          <button
            type="button"
            data-testid="quick-create-cancel"
            aria-label="Close quick create"
            title="Close (Esc)"
            onClick={handleClose}
            className="dc-focusable flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base leading-none text-[var(--dc-panel-muted)] transition hover:bg-[var(--dc-subtle-hover-bg)] hover:text-[var(--dc-panel-ink)]"
          >
            ×
          </button>
        </div>

        {/* Unclipped 15-minute start-time listbox rendered outside overflow-y-auto */}
        {timingState.timeEditorOpen && !busy && quarterHourOptions.length > 0 && (
          <div
            ref={timeMenuRef}
            id="quick-create-time-listbox"
            role="listbox"
            aria-label="Start time in 15-minute increments"
            data-testid="quick-create-time-menu"
            style={{
              left: `${timeMenuOffset.left}px`,
              bottom: `${timeMenuOffset.bottom}px`,
            }}
            className="absolute z-50 max-h-56 w-44 overflow-y-auto rounded-xl border border-[var(--dc-panel-border)] bg-[var(--dc-panel-bg)] p-1 text-[var(--dc-panel-ink)] shadow-2xl"
          >
            {quarterHourOptions.map((option) => {
              const isExact = exactTimeOptionKey === option.key;
              const isNearest = !exactTimeOptionKey && activeTimeOptionKey === option.key;
              return (
                <button
                  key={option.key}
                  id={`quick-create-time-opt-${option.key}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isExact}
                  data-time-option-key={option.key}
                  onMouseDown={(e) => {
                    e.preventDefault();
                  }}
                  onClick={() => handleSelectTimeOption(option)}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                    isExact
                      ? "bg-[var(--dc-selected-row-bg)] font-semibold text-[var(--dc-selected-row-ink)]"
                      : isNearest
                        ? "bg-[var(--dc-subtle-hover-bg)] text-[var(--dc-panel-ink)]"
                        : "text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                  }`}
                >
                  <span>{option.label}</span>
                  {isExact && <span className="text-[10px]">✓</span>}
                </button>
              );
            })}
          </div>
        )}

        {/* Scrollable body below top row so tall drafts never push the upward-opening account menu off-screen */}
        <div className="mt-2.5 max-h-[38vh] overflow-y-auto border-t border-[var(--dc-subtle-border)] pt-2">
          {/* Live parsed preview badge & metadata chips */}
          <div
            data-testid="quick-create-preview"
            className="flex flex-wrap items-center gap-2 text-xs text-[var(--dc-panel-muted)]"
          >
            <span className="rounded-md border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-0.5 font-medium text-[var(--dc-panel-ink)]">
              {effectiveDraft.title || "Untitled event"}
            </span>
            {timingState.timeEditorOpen ? (
              <div
                ref={timeEditorContainerRef}
                data-testid="quick-create-time-editor"
                onBlur={(e) => {
                  const nextTarget = e.relatedTarget as Node | null;
                  if (
                    nextTarget &&
                    ((timeEditorContainerRef.current &&
                      timeEditorContainerRef.current.contains(nextTarget)) ||
                      (timeMenuRef.current && timeMenuRef.current.contains(nextTarget)))
                  ) {
                    return;
                  }
                  const nextEl = nextTarget instanceof HTMLElement ? nextTarget : null;
                  const isSubmitTarget = Boolean(
                    nextEl?.closest('[data-testid="quick-create-submit"]'),
                  );
                  const committed = commitPendingQuickCreateTime({
                    state: timingState,
                    rawParsedDraft,
                    timeZone: resolvedTimeZone,
                    closeEditor: !isSubmitTarget,
                    confirmOpenDefault: isSubmitTarget,
                  });
                  if (committed.ok) {
                    setTimingState(committed.nextState);
                  }
                }}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 ${
                  activeTimeError
                    ? isLightPanel
                      ? "border-rose-700/60 bg-rose-100 text-rose-950"
                      : "border-rose-400/70 bg-rose-500/15 text-rose-100"
                    : "border-[var(--dc-focus-ring)] bg-[var(--dc-subtle-bg)] text-[var(--dc-panel-ink)]"
                }`}
              >
                <span className="font-medium text-[var(--dc-panel-ink)]">
                  {evaluatedTiming.startDatePrefixLabel}
                </span>
                <button
                  type="button"
                  data-testid="quick-create-time-step-prev"
                  aria-label="Earlier 15 minutes"
                  title="Earlier 15 minutes (↑)"
                  disabled={busy}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleStepStartTime(-1)}
                  className="dc-focusable rounded px-1 py-0.5 font-mono text-[11px] leading-none text-[var(--dc-panel-ink)] transition hover:bg-[var(--dc-subtle-hover-bg)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  −
                </button>
                <input
                  ref={startTimeInputRef}
                  type="text"
                  role="combobox"
                  aria-label="Start time"
                  aria-expanded={!busy && quarterHourOptions.length > 0}
                  aria-controls="quick-create-time-listbox"
                  aria-activedescendant={
                    exactTimeOptionKey ? `quick-create-time-opt-${exactTimeOptionKey}` : undefined
                  }
                  aria-invalid={Boolean(activeTimeError)}
                  data-testid="quick-create-start-time-input"
                  disabled={busy}
                  value={evaluatedTiming.displayedTimeInputValue}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setTimingState((prev) => ({
                      ...prev,
                      pendingTimeText: nextVal,
                    }));
                    if (localError) {
                      setLocalError(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (isComposingKeyEvent(e.nativeEvent)) {
                      return;
                    }
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      handleStepStartTime(1);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      handleStepStartTime(-1);
                      return;
                    }
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      const committed = commitPendingQuickCreateTime({
                        state: timingState,
                        rawParsedDraft,
                        timeZone: resolvedTimeZone,
                        closeEditor: true,
                      });
                      if (!committed.ok || committed.error) {
                        setLocalError(committed.error);
                        return;
                      }
                      setLocalError(null);
                      setTimingState(committed.nextState);
                      queueMicrotask(() => mainInputRef.current?.focus());
                    }
                  }}
                  className="w-[5.75rem] rounded border border-[var(--dc-input-border)] bg-[var(--dc-input-bg)] px-1.5 py-0.5 text-center font-medium text-[var(--dc-input-ink)] outline-none focus:border-[var(--dc-focus-ring)] disabled:opacity-50"
                />
                <button
                  type="button"
                  data-testid="quick-create-time-step-next"
                  aria-label="Later 15 minutes"
                  title="Later 15 minutes (↓)"
                  disabled={busy}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleStepStartTime(1)}
                  className="dc-focusable rounded px-1 py-0.5 font-mono text-[11px] leading-none text-[var(--dc-panel-ink)] transition hover:bg-[var(--dc-subtle-hover-bg)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  +
                </button>
                <span className="text-[var(--dc-panel-muted)]">
                  {evaluatedTiming.endRangeSuffixLabel}
                </span>
              </div>
            ) : (
              <button
                ref={timeButtonRef}
                type="button"
                data-testid="quick-create-time-button"
                disabled={busy}
                aria-label={`Edit start time (${formatPreviewTimeRange(effectiveDraft)})`}
                title="Click to edit start time in 15m increments (⌥T)"
                onClick={() => handleOpenTimeEditor()}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    handleOpenTimeEditor(1);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    handleOpenTimeEditor(-1);
                  }
                }}
                className={`dc-focusable cursor-pointer rounded-md border px-2 py-0.5 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  activeTimeError
                    ? isLightPanel
                      ? "border-rose-700/60 bg-rose-100 text-rose-950"
                      : "border-rose-400/60 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25"
                    : timingState.committedOverride
                      ? "border-[var(--dc-selected-row-border)] bg-[var(--dc-selected-row-bg)] text-[var(--dc-selected-row-ink)]"
                      : "border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] text-[var(--dc-panel-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                }`}
              >
                {formatPreviewTimeRange(effectiveDraft)}
              </button>
            )}
            {!effectiveDraft.isAllDay && (
              <span className="rounded-md border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-0.5 text-[var(--dc-panel-muted)]">
                {effectiveDraft.durationMinutes}m
              </span>
            )}
            {effectiveDraft.location && (
              <span className="rounded-md border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-0.5 text-[var(--dc-panel-ink)]">
                @{effectiveDraft.location}
              </span>
            )}
            {effectiveVideoSelection.mode !== "none" && (
              <span
                data-testid="quick-create-video-chip"
                className="inline-flex items-center gap-1 rounded-md border border-[var(--dc-slot-border)] bg-[var(--dc-slot-fill)] px-2 py-0.5 text-[var(--dc-slot-ink)]"
              >
                <span>
                  {effectiveVideoSelection.mode === "google_meet"
                    ? "Google Meet"
                    : effectiveVideoSelection.label ||
                      detectConferenceProvider(effectiveVideoSelection.url)}
                </span>
                <button
                  type="button"
                  aria-label="Remove video call"
                  onClick={() => {
                    idempotencyKeyRef.current = generateIdempotencyKey();
                    setManualVideoOverride({ mode: "none" });
                  }}
                  className="opacity-80 hover:opacity-100"
                >
                  ×
                </button>
              </span>
            )}
            {combinedAttendeeEmails.map((email) => (
              <span
                key={email}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--dc-subtle-border)] bg-[var(--dc-subtle-bg)] px-2 py-0.5 text-[var(--dc-panel-ink)]"
              >
                <span>{email}</span>
                {extraAttendees.includes(email) && (
                  <button
                    type="button"
                    aria-label={`Remove ${email}`}
                    onClick={() =>
                      setExtraAttendees((prev) => prev.filter((item) => item !== email))
                    }
                    className="text-[var(--dc-panel-muted)] hover:text-[var(--dc-panel-ink)]"
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
            <input
              type="text"
              value={attendeeInput}
              onFocus={() => {
                setAutocompleteSource("attendee");
                if (accountMenuOpen) {
                  setAccountMenuOpen(false);
                }
              }}
              onChange={(e) => {
                setAttendeeInput(e.target.value);
                setAutocompleteSource("attendee");
                setDismissedAttendeeQuery(null);
                if (accountMenuOpen) {
                  setAccountMenuOpen(false);
                }
              }}
              onKeyDown={(e) => {
                if (isComposingKeyEvent(e.nativeEvent)) {
                  return;
                }
                if (suggestions.length > 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  e.preventDefault();
                  const delta = e.key === "ArrowDown" ? 1 : -1;
                  setHighlightedSuggestion(
                    (prev) => (prev + delta + suggestions.length) % suggestions.length,
                  );
                  return;
                }
                if ((e.key === "Enter" || e.key === "Tab") && suggestions.length > 0) {
                  e.preventDefault();
                  applySuggestion(suggestions[highlightedSuggestion] ?? suggestions[0]);
                  return;
                }
                if (e.key === "Enter" && attendeeInput.includes("@")) {
                  e.preventDefault();
                  const email = attendeeInput.trim().toLowerCase();
                  setExtraAttendees((prev) => (prev.includes(email) ? prev : [...prev, email]));
                  setAttendeeInput("");
                }
              }}
              placeholder="+ invite email"
              aria-label="Add attendee email"
              className="dc-themed-input w-32 bg-transparent px-1 py-0.5 text-xs text-[var(--dc-panel-ink)] focus:outline-none"
            />
            <span className="ml-auto text-[11px] text-[var(--dc-panel-muted)]">
              Tab / ⌘1–9 switch account · ⌥T time · ⌥M / ⌘⇧M video · Esc close
            </span>
          </div>

          {/* Attendee autocomplete suggestions */}
          {suggestions.length > 0 && (
            <div
              role="listbox"
              aria-label="Attendee suggestions"
              data-testid="attendee-autocomplete-list"
              className="mt-1.5 max-h-40 overflow-y-auto rounded-lg border border-[var(--dc-panel-border)] bg-[var(--dc-input-bg)] p-1 text-[var(--dc-input-ink)]"
            >
              {suggestions.map((suggestion, idx) => (
                <button
                  key={suggestion.email}
                  type="button"
                  role="option"
                  aria-selected={idx === highlightedSuggestion}
                  onClick={() => applySuggestion(suggestion)}
                  className={`flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-xs ${
                    idx === highlightedSuggestion
                      ? "bg-[var(--dc-selected-row-bg)] text-[var(--dc-selected-row-ink)]"
                      : "text-[var(--dc-input-ink)] hover:bg-[var(--dc-subtle-hover-bg)]"
                  }`}
                >
                  <span>
                    {suggestion.displayName ? (
                      <>
                        <span className="font-medium">{suggestion.displayName}</span>{" "}
                        <span className="opacity-75">&lt;{suggestion.email}&gt;</span>
                      </>
                    ) : (
                      suggestion.email
                    )}
                  </span>
                  <span className="text-[10px] opacity-75">Enter / Tab</span>
                </button>
              ))}
            </div>
          )}

          {visibleError && (
            <div
              role="alert"
              data-testid="quick-create-error"
              className={`mt-2 rounded-lg border px-3 py-1.5 text-xs ${
                isLightPanel
                  ? "border-rose-700/50 bg-rose-100 text-rose-950"
                  : "border-rose-500/40 bg-rose-500/15 text-rose-200"
              }`}
            >
              {visibleError}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default QuickCreateBar;
