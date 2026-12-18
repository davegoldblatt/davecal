"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { handleDialogTabTrap } from "@/client/keyboard/focusTrap";
import {
  draftToCreateEventRequest,
  filterAttendeeSuggestions,
  normalizeAttendeeInputs,
  parseQuickEvent,
  resolveSystemTimeZone,
  type AttendeeSuggestion,
  type AttendeeSuggestionInput,
  type ParsedQuickEventDraft,
} from "@/client/nlp";
import type {
  AccountRecord,
  CreateEventRequest,
  SubCalendarRecord,
  TimeSlotRange,
} from "@/types/calendar";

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
}

export interface QuickCreateBarProps {
  open: boolean;
  /** Whether QuickCreateBar is the topmost active overlay (controls global Escape/Tab fallback). Defaults to true. */
  isActiveOverlay?: boolean;
  accounts: AccountRecord[];
  subCalendars?: SubCalendarRecord[];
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

function formatPreviewTimeRange(draft: ParsedQuickEventDraft): string {
  if (draft.isAllDay && draft.allDayStartDate && draft.allDayEndDateExclusive) {
    const [sy, sm, sd] = draft.allDayStartDate.split("-").map(Number);
    const startDisplay = new Date(Date.UTC(sy, sm - 1, sd));
    const endExclusive = new Date(`${draft.allDayEndDateExclusive}T00:00:00.000Z`);
    const endInclusive = new Date(endExclusive.getTime() - 86400000);
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    if (startDisplay.getTime() === endInclusive.getTime()) {
      return `${fmt.format(startDisplay)} · All day`;
    }
    return `${fmt.format(startDisplay)} – ${fmt.format(endInclusive)} · All day`;
  }

  const start = new Date(draft.startIso);
  const end = new Date(draft.endIso);
  const dayFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: draft.timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const timeFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: draft.timeZone,
    hour: "numeric",
    minute: "2-digit",
  });
  return `${dayFmt.format(start)} · ${timeFmt.format(start)} – ${timeFmt.format(end)}`;
}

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
  const [extraAttendees, setExtraAttendees] = useState<string[]>([]);
  const [attendeeInput, setAttendeeInput] = useState("");
  const [createMeetLink, setCreateMeetLink] = useState(Boolean(defaultCreateMeetLink));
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
  const backdropMouseDownRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const accountMenuContainerRef = useRef<HTMLDivElement>(null);
  const accountPillRef = useRef<HTMLButtonElement>(null);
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
      backdropMouseDownRef.current = false;
      previousFocusRef.current =
        typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setDraftNow(new Date());
      idempotencyKeyRef.current = generateIdempotencyKey();
      setLocalSubmitting(false);
      setInputText("");
      setExtraAttendees([]);
      setAttendeeInput("");
      setCreateMeetLink(Boolean(defaultCreateMeetLink));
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
  ]);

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

  const parsedDraft = useMemo(() => {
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

  const combinedAttendeeEmails = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const email of [...(parsedDraft?.attendeeEmails ?? []), ...extraAttendees]) {
      const normalized = email.trim().toLowerCase();
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
    return out;
  }, [parsedDraft?.attendeeEmails, extraAttendees]);

  // Emit live ghost-block draft for grid preview whenever parsed draft or target account changes
  useEffect(() => {
    if (!open || !parsedDraft || !activeOption) {
      onDraftChangeRef.current?.(null);
      return;
    }
    onDraftChangeRef.current?.({
      title: parsedDraft.title || "New event",
      startIso: parsedDraft.startIso,
      endIso: parsedDraft.endIso,
      isAllDay: parsedDraft.isAllDay,
      timeZone: parsedDraft.timeZone,
      accountId: activeOption.account.id,
      ...(activeSubCalendar ? { subCalendarId: activeSubCalendar.id } : {}),
      colorHex: activeOption.account.colorHex,
      shortLabel: activeOption.account.shortLabel,
      location: parsedDraft.location,
      attendeeEmails: combinedAttendeeEmails,
      createMeetLink,
    });
  }, [
    open,
    parsedDraft,
    activeOption,
    activeSubCalendar,
    combinedAttendeeEmails,
    createMeetLink,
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

  const applySuggestion = useCallback(
    (suggestion: AttendeeSuggestion) => {
      if (autocompleteIsInline && inlineToken) {
        const before = inputText.slice(0, inlineToken.startIdx);
        const after = inputText.slice(inlineToken.endIdx);
        setInputText(`${before}${suggestion.email} ${after}`.replace(/\s{2,}/g, " "));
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
    [autocompleteIsInline, inlineToken, inputText],
  );

  const dismissSuggestions = useCallback(() => {
    if (inlineToken) {
      setDismissedAutocompleteToken(inlineToken.query);
    }
    if (trimmedAttendeeInput) {
      setDismissedAttendeeQuery(trimmedAttendeeInput);
    }
  }, [inlineToken, trimmedAttendeeInput]);

  const openAccountMenu = useCallback(() => {
    dismissSuggestions();
    setAccountMenuOpen(true);
  }, [dismissSuggestions]);

  const handleClose = useCallback(() => {
    setAccountMenuOpen(false);
    onDraftChangeRef.current?.(null);
    onClose();
  }, [onClose]);

  const handleEscape = useCallback(() => {
    if (suggestions.length > 0) {
      dismissSuggestions();
      return;
    }
    if (accountMenuOpen) {
      setAccountMenuOpen(false);
      queueMicrotask(() => accountPillRef.current?.focus());
      return;
    }
    handleClose();
  }, [suggestions.length, dismissSuggestions, accountMenuOpen, handleClose]);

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
    if (!parsedDraft || isSubmitting || localSubmitting) {
      return;
    }
    if (selectionInvalid || !activeOption) {
      setLocalError("Select a writable target Google account before creating this event.");
      return;
    }
    if (parsedDraft.invalidAttendeeTokens.length > 0) {
      setLocalError(
        `Check attendee email address: ${parsedDraft.invalidAttendeeTokens.join(", ")}`,
      );
      mainInputRef.current?.focus();
      return;
    }
    if (!parsedDraft.title.trim()) {
      setLocalError("Enter an event title before pressing Enter.");
      mainInputRef.current?.focus();
      return;
    }

    const request = draftToCreateEventRequest(parsedDraft, {
      accountId: activeOption.account.id,
      ...(activeSubCalendar ? { subCalendarId: activeSubCalendar.id } : {}),
      extraAttendeeEmails: extraAttendees,
      createMeetLink,
    });

    const submitEpoch = openEpochRef.current;
    setLocalError(null);
    setLocalSubmitting(true);
    try {
      const idempotencyKey = idempotencyKeyRef.current;
      if (onSubmit) {
        await onSubmit(request, { idempotencyKey, draft: parsedDraft });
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
    parsedDraft,
    isSubmitting,
    localSubmitting,
    selectionInvalid,
    activeOption,
    activeSubCalendar,
    extraAttendees,
    createMeetLink,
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

      if ((e.metaKey && e.shiftKey && e.key.toLowerCase() === "m") || (e.altKey && e.key.toLowerCase() === "m")) {
        e.preventDefault();
        setCreateMeetLink((prev) => !prev);
        return;
      }

      if (
        isActiveOverlay &&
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
    [targetOptions, selectTargetOption, isActiveOverlay, handleEscape],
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

  if (!open || !parsedDraft) {
    return null;
  }

  const busy = isSubmitting || localSubmitting;
  const invalidEmailError =
    parsedDraft.invalidAttendeeTokens.length > 0
      ? `Invalid attendee email: ${parsedDraft.invalidAttendeeTokens.join(", ")}`
      : null;
  const visibleError = localError || errorMessage || invalidEmailError;
  const showSubCalendarChip =
    Boolean(activeSubCalendar) &&
    Boolean(activeOption) &&
    (!activeSubCalendar?.primary || (activeOption?.writableCalendars.length ?? 0) > 1);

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
      className="app-no-drag fixed inset-0 z-50 flex items-end justify-center bg-black/15 px-4 pb-5"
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
          if (
            accountMenuOpen &&
            accountMenuContainerRef.current &&
            !accountMenuContainerRef.current.contains(e.target as Node)
          ) {
            setAccountMenuOpen(false);
          }
        }}
        className="relative w-full max-w-3xl rounded-2xl border border-white/15 bg-[#121621]/95 p-3 shadow-2xl shadow-black/60 backdrop-blur-xl outline-none"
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
                className="flex max-w-[min(100%,260px)] items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold tracking-tight transition focus:outline-none focus:ring-2 focus:ring-white/30"
                style={
                  activeOption
                    ? {
                        borderColor: activeOption.account.colorHex,
                        backgroundColor: `${activeOption.account.colorHex}26`,
                        color: "#f9fafb",
                      }
                    : {
                        borderColor: "#f59e0b",
                        backgroundColor: "rgba(245, 158, 11, 0.16)",
                        color: "#fde68a",
                      }
                }
              >
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{
                    backgroundColor: activeOption ? activeOption.account.colorHex : "#f59e0b",
                  }}
                />
                <span
                  className={`truncate ${
                    showSubCalendarChip && activeSubCalendar ? "max-w-[110px] shrink-0" : ""
                  }`}
                >
                  {activeOption ? activeOption.account.shortLabel : "Select target account"}
                </span>
                {showSubCalendarChip && activeSubCalendar ? (
                  <span className="min-w-0 truncate rounded bg-black/30 px-1.5 py-0.5 text-[10px] font-medium text-gray-200">
                    {activeSubCalendar.summary}
                  </span>
                ) : null}
              </button>

              {accountMenuOpen && (
                <div
                  role="listbox"
                  aria-label="Target Google account"
                  data-testid="target-account-menu"
                  className="absolute bottom-full left-0 z-50 mb-1.5 max-h-[min(40vh,300px)] w-[min(calc(100vw-3.5rem),340px)] overflow-y-auto rounded-xl border border-white/15 bg-[#161b28] p-1.5 shadow-2xl"
                >
                  {targetOptions.length === 0 ? (
                    <div className="px-2.5 py-2 text-xs text-amber-300">
                      No enabled writable Google calendars available.
                    </div>
                  ) : (
                    targetOptions.map((option, idx) => {
                      const selected = activeOption?.account.id === option.account.id;
                      return (
                        <div key={option.account.id} className="space-y-1">
                          <button
                            type="button"
                            role="option"
                            aria-selected={selected}
                            onClick={() => selectTargetOption(option)}
                            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                              selected ? "bg-white/10 text-white" : "text-gray-300 hover:bg-white/5"
                            }`}
                          >
                            <span className="flex min-w-0 flex-1 items-center gap-2">
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full"
                                style={{ backgroundColor: option.account.colorHex }}
                              />
                              <span className="shrink-0 font-medium">{option.account.shortLabel}</span>
                              <span className="min-w-0 truncate text-[11px] text-gray-400">
                                {option.account.email}
                              </span>
                            </span>
                            {idx < 9 && (
                              <kbd className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-gray-300">
                                ⌘{idx + 1}
                              </kbd>
                            )}
                          </button>

                          {selected && option.writableCalendars.length > 1 && (
                            <div className="ml-5 space-y-0.5 border-l border-white/10 pl-2">
                              {option.writableCalendars.map((cal) => {
                                const calSelected = activeSubCalendar?.id === cal.id;
                                return (
                                  <button
                                    key={cal.id}
                                    type="button"
                                    onClick={() => selectTargetOption(option, cal.id)}
                                    className={`block w-full truncate rounded px-2 py-1 text-left text-[11px] ${
                                      calSelected
                                        ? "bg-white/10 font-medium text-white"
                                        : "text-gray-400 hover:bg-white/5"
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
                setInputText(e.target.value);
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
              className="min-w-[140px] flex-1 basis-[180px] bg-transparent px-1 py-1 text-sm text-white placeholder-gray-500 focus:outline-none"
            />

            <div className="flex shrink-0 items-center gap-1.5">
              {/* 1-toggle Google Meet link generator */}
              <button
                type="button"
                data-testid="quick-create-meet-toggle"
                aria-pressed={createMeetLink}
                onClick={() => setCreateMeetLink((prev) => !prev)}
                className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                  createMeetLink
                    ? "border-emerald-400/60 bg-emerald-500/20 text-emerald-200"
                    : "border-white/10 bg-white/5 text-gray-400 hover:text-gray-200"
                }`}
              >
                {createMeetLink ? "Meet ON" : "+ Meet"}
              </button>

              <button
                type="button"
                data-testid="quick-create-submit"
                disabled={
                  busy ||
                  selectionInvalid ||
                  !activeOption ||
                  parsedDraft.invalidAttendeeTokens.length > 0 ||
                  !parsedDraft.title.trim()
                }
                onClick={() => void handleSubmit()}
                className="rounded-lg bg-white px-3 py-1 text-xs font-semibold text-gray-950 transition hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-40"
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
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base leading-none text-gray-400 transition hover:bg-white/10 hover:text-white focus:outline-none focus:ring-2 focus:ring-white/30"
          >
            ×
          </button>
        </div>

        {/* Scrollable body below top row so tall drafts never push the upward-opening account menu off-screen */}
        <div className="mt-2.5 max-h-[38vh] overflow-y-auto border-t border-white/10 pt-2">
          {/* Live parsed preview badge & metadata chips */}
          <div
            data-testid="quick-create-preview"
            className="flex flex-wrap items-center gap-2 text-xs text-gray-300"
          >
        <span className="rounded-md bg-white/5 px-2 py-0.5 font-medium text-gray-100">
          {parsedDraft.title || "Untitled event"}
        </span>
        <span className="rounded-md bg-white/5 px-2 py-0.5 text-gray-300">
          {formatPreviewTimeRange(parsedDraft)}
        </span>
        {!parsedDraft.isAllDay && (
          <span className="rounded-md bg-white/5 px-2 py-0.5 text-gray-400">
            {parsedDraft.durationMinutes}m
          </span>
        )}
        {parsedDraft.location && (
          <span className="rounded-md bg-sky-500/15 px-2 py-0.5 text-sky-200">
            @{parsedDraft.location}
          </span>
        )}
        {combinedAttendeeEmails.map((email) => (
          <span
            key={email}
            className="inline-flex items-center gap-1 rounded-md bg-violet-500/15 px-2 py-0.5 text-violet-200"
          >
            <span>{email}</span>
            {extraAttendees.includes(email) && (
              <button
                type="button"
                aria-label={`Remove ${email}`}
                onClick={() =>
                  setExtraAttendees((prev) => prev.filter((item) => item !== email))
                }
                className="text-violet-300 hover:text-white"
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
          className="w-32 bg-transparent px-1 py-0.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none"
        />
        <span className="ml-auto text-[11px] text-gray-500">
          Tab / ⌘1–9 switch account · ⌘⇧M Meet · Esc close
        </span>
      </div>

      {/* Attendee autocomplete suggestions */}
      {suggestions.length > 0 && (
        <div
          role="listbox"
          aria-label="Attendee suggestions"
          data-testid="attendee-autocomplete-list"
          className="mt-1.5 max-h-40 overflow-y-auto rounded-lg border border-white/10 bg-[#0d1018] p-1"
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
                  ? "bg-white/10 text-white"
                  : "text-gray-300 hover:bg-white/5"
              }`}
            >
              <span>
                {suggestion.displayName ? (
                  <>
                    <span className="font-medium">{suggestion.displayName}</span>{" "}
                    <span className="text-gray-400">&lt;{suggestion.email}&gt;</span>
                  </>
                ) : (
                  suggestion.email
                )}
              </span>
              <span className="text-[10px] text-gray-500">Enter / Tab</span>
            </button>
          ))}
        </div>
      )}

      {visibleError && (
        <div
          role="alert"
          data-testid="quick-create-error"
          className="mt-2 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs text-rose-200"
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
