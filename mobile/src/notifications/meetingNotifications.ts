import type * as ExpoNotifications from "expo-notifications";
import { getVisibleAccounts } from "@/client/accounts/visibility";
import {
  extractConferenceUrl,
  filterInvitedMergedEvents,
  formatTimeRangeLabel,
  makeOccurrenceKey,
  type MenuBarSnapshot,
  resolveMenuBarSnapshot,
  type TrayAgendaItem,
} from "@/client/agenda/meetingAgenda";
import { resolveEventDateKey } from "@/client/keyboard/dates";
import type {
  AccountRecord,
  CalendarEventRecord,
  MergedCalendarEvent,
  SubCalendarRecord,
} from "@/types/calendar";
import type { ConnectionTarget } from "../storage/migrations";
import { sha256Hex } from "../storage/sha256";

declare const require: ((moduleId: string) => unknown) | undefined;

export const PREMEETING_NOTIFICATION_ID_PREFIX = "davecal-premeeting:";
export const PREMEETING_NOTIFICATION_SOURCE = "davecal-premeeting";
export const PREMEETING_CATEGORY_ID = "DAVECAL_PREMEETING";
export const PREMEETING_ACTION_JOIN_CALL = "JOIN_CALL";
export const PREMEETING_DEFAULT_ACTION = "expo.modules.notifications.actions.DEFAULT";
export const MAX_SCHEDULED_PRE_MEETING_ALERTS = 48;
export const PRE_MEETING_LOOKAHEAD_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

export function formatConnectionTargetKey(target: ConnectionTarget | null): string | null {
  if (!target) return null;
  return target.mode === "standalone" ? "standalone" : `cloud:${target.origin}`;
}

export interface EligibleInvitedAgendaBundle {
  readonly visibleAccounts: readonly AccountRecord[];
  readonly ownEmails: readonly string[];
  readonly invitedEvents: readonly MergedCalendarEvent[];
  readonly menuBarSnapshot: MenuBarSnapshot;
  /**
   * Joinable meetings strictly belonging to the currently displayed active/next meeting
   * or its overlapping conflict block (never falling back to tomorrow's video call when
   * the displayed appointment is e.g. `1m · Dentist` with no video link).
   */
  readonly pillJoinTargets: readonly TrayAgendaItem[];
}

export function computeMobileMeetingAgendaBundle(params: {
  accounts: readonly AccountRecord[];
  mergedEvents: readonly MergedCalendarEvent[];
  soloAccountId: string | null;
  nowMs: number;
  timeZone: string;
}): EligibleInvitedAgendaBundle {
  const visibleAccounts = getVisibleAccounts(params.accounts, params.soloAccountId);
  const ownEmails = visibleAccounts
    .map((a) => a.email.trim().toLowerCase())
    .filter(Boolean);
  const invitedEvents = filterInvitedMergedEvents(params.mergedEvents, ownEmails);
  const menuBarSnapshot = resolveMenuBarSnapshot(invitedEvents, params.nowMs, {
    timeZone: params.timeZone,
    ownEmails,
  });

  const pillJoinTargets = menuBarSnapshot.conflictingEvents.filter(
    (item) => item.conferenceUrl !== null,
  );

  return {
    visibleAccounts,
    ownEmails,
    invitedEvents,
    menuBarSnapshot,
    pillJoinTargets,
  };
}

export interface DesiredPreMeetingAlert {
  readonly identifier: string;
  readonly fingerprint: string;
  readonly targetKey: string;
  readonly occurrenceKey: string;
  readonly mergeKey: string;
  readonly primaryEventId: string;
  readonly primaryAccountId: string;
  readonly conferenceAccountId: string | null;
  readonly title: string;
  readonly subtitle: string;
  readonly body: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly triggerAtMs: number;
  readonly conferenceUrl: string | null;
}

/**
 * Finds which participating account copy actually supplies the validated HTTPS conference URL
 * on a merged event (since cross-account merging can extract a meeting link from a secondary copy).
 */
export function resolveConferenceSourceAccountId(
  mergedEvent: MergedCalendarEvent,
  rawEventsById: ReadonlyMap<string, CalendarEventRecord>,
): string | null {
  const mergedUrl = extractConferenceUrl(mergedEvent);
  if (!mergedUrl) return null;

  for (const p of mergedEvent.participations) {
    const raw = rawEventsById.get(p.eventId);
    if (raw && extractConferenceUrl(raw) === mergedUrl) {
      return p.accountId;
    }
  }
  return mergedEvent.primaryAccountId;
}

/**
 * Selects timed invited or self-organized personal appointments eligible for pre-meeting
 * local notifications, strictly matching `meetingAgenda.ts` rules:
 * - Excludes unrelated shared calendars without an invitation to `ownEmails`, subscription feeds,
 *   coworker solo reminder blocks, cancelled events, declined invites, muted-only calendars, and all-day events.
 * - Includes 0-attendee personal appointments (e.g. Dentist) even without a conference URL!
 * - Caps at the nearest 48 upcoming triggers within the next 14 days.
 */
export function buildDesiredPreMeetingAlerts(params: {
  target: ConnectionTarget | null;
  invalidatedReason: string | null;
  keychainLockedError: string | null;
  accounts: readonly AccountRecord[];
  rawEvents: readonly CalendarEventRecord[];
  mergedEvents: readonly MergedCalendarEvent[];
  soloAccountId: string | null;
  leadMinutes: number;
  nowMs: number;
  timeZone: string;
  maxAlerts?: number;
  horizonMs?: number;
}): DesiredPreMeetingAlert[] {
  const targetKey = formatConnectionTargetKey(params.target);
  if (
    !targetKey ||
    params.invalidatedReason !== null ||
    params.keychainLockedError !== null ||
    !Number.isFinite(params.leadMinutes) ||
    params.leadMinutes <= 0
  ) {
    return [];
  }

  const visibleAccounts = getVisibleAccounts(params.accounts, params.soloAccountId);
  const ownEmails = visibleAccounts
    .map((a) => a.email.trim().toLowerCase())
    .filter(Boolean);
  if (ownEmails.length === 0) {
    return [];
  }

  const invited = filterInvitedMergedEvents(params.mergedEvents, ownEmails);
  const rawById = new Map(params.rawEvents.map((e) => [e.id, e]));
  const leadMs = Math.round(params.leadMinutes * 60_000);
  const horizonLimitMs =
    params.nowMs + (params.horizonMs ?? PRE_MEETING_LOOKAHEAD_WINDOW_MS);
  const maxAlerts = Math.max(1, params.maxAlerts ?? MAX_SCHEDULED_PRE_MEETING_ALERTS);

  const candidates: DesiredPreMeetingAlert[] = [];

  for (const event of invited) {
    if (
      event.isAllDay ||
      event.status === "cancelled" ||
      event.isDeclinedAll ||
      event.isMutedOnly
    ) {
      continue;
    }

    const startMs = Date.parse(event.startIso);
    const endMs = Date.parse(event.endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      continue;
    }
    if (startMs <= params.nowMs || startMs > horizonLimitMs) {
      continue;
    }

    const triggerAtMs = startMs - leadMs;
    if (triggerAtMs <= params.nowMs) {
      continue;
    }

    const occurrenceKey = makeOccurrenceKey(event);
    const idHash = sha256Hex(`${targetKey}::${occurrenceKey}`).slice(0, 28);
    const identifier = `${PREMEETING_NOTIFICATION_ID_PREFIX}${idHash}`;
    const conferenceUrl = extractConferenceUrl(event);
    const conferenceAccountId = conferenceUrl
      ? resolveConferenceSourceAccountId(event, rawById)
      : null;

    const cleanTitle = (event.title || "").trim() || "(Untitled)";
    const timeLabel = formatTimeRangeLabel(
      startMs,
      endMs,
      false,
      "en-US",
      params.timeZone,
    );
    const leadLabel =
      params.leadMinutes === 1 ? "Starts in 1 min" : `Starts in ${params.leadMinutes} mins`;
    const subtitle = `${leadLabel} · ${event.primaryShortLabel}`;
    const body = conferenceUrl
      ? `${timeLabel} · Video call ready`
      : event.location
        ? `${timeLabel} · ${event.location}`
        : timeLabel;

    const fingerprint = sha256Hex(
      JSON.stringify({
        targetKey,
        occurrenceKey,
        mergeKey: event.mergeKey,
        primaryEventId: event.primaryEventId,
        primaryAccountId: event.primaryAccountId,
        conferenceAccountId,
        title: cleanTitle,
        subtitle,
        body,
        startIso: event.startIso,
        endIso: event.endIso,
        triggerAtMs,
        conferenceUrl,
      }),
    ).slice(0, 32);

    candidates.push({
      identifier,
      fingerprint,
      targetKey,
      occurrenceKey,
      mergeKey: event.mergeKey,
      primaryEventId: event.primaryEventId,
      primaryAccountId: event.primaryAccountId,
      conferenceAccountId,
      title: cleanTitle,
      subtitle,
      body,
      startIso: event.startIso,
      endIso: event.endIso,
      startMs,
      endMs,
      triggerAtMs,
      conferenceUrl,
    });
  }

  candidates.sort((a, b) => {
    if (a.triggerAtMs !== b.triggerAtMs) return a.triggerAtMs - b.triggerAtMs;
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    return a.identifier.localeCompare(b.identifier);
  });

  return candidates.slice(0, maxAlerts);
}

export interface ScheduledNotificationRecordLike {
  readonly identifier: string;
  readonly data?: Record<string, unknown>;
}

export interface NotificationResponseLike {
  readonly actionIdentifier: string;
  readonly notification: {
    readonly date: number;
    readonly request: {
      readonly identifier: string;
      readonly content: {
        readonly data?: Record<string, unknown>;
      };
    };
  };
}

export type NotificationPermissionState = "granted" | "denied" | "undetermined";

export interface MobileNotificationsAdapter {
  configureForegroundHandler(): void;
  ensurePreMeetingCategoryRegistered(): Promise<void>;
  getPermissionStatus(): Promise<NotificationPermissionState>;
  requestPermission(): Promise<NotificationPermissionState>;
  getAllScheduled(): Promise<ScheduledNotificationRecordLike[]>;
  schedule(alert: DesiredPreMeetingAlert): Promise<void>;
  cancelScheduled(identifier: string): Promise<void>;
  getLastResponse(): NotificationResponseLike | null;
  clearLastResponse(): void;
  addResponseListener(
    listener: (response: NotificationResponseLike) => void,
  ): { remove(): void };
}

function mapExpoPermission(status: unknown, granted?: boolean): NotificationPermissionState {
  if (granted === true || status === "granted") return "granted";
  if (status === "denied") return "denied";
  return "undetermined";
}

export function createDefaultExpoNotificationsAdapter(): MobileNotificationsAdapter {
  let cachedMod: typeof ExpoNotifications | null | undefined;
  const getMod = (): typeof ExpoNotifications | null => {
    if (cachedMod !== undefined) return cachedMod;
    try {
      cachedMod =
        typeof require === "function"
          ? (require("expo-notifications") as typeof ExpoNotifications)
          : null;
    } catch {
      cachedMod = null;
    }
    return cachedMod;
  };

  let handlerConfigured = false;
  let categoryRegistered = false;

  return {
    configureForegroundHandler() {
      if (handlerConfigured) return;
      const mod = getMod();
      if (!mod || typeof mod.setNotificationHandler !== "function") return;
      handlerConfigured = true;
      mod.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true,
          shouldShowList: true,
          shouldPlaySound: true,
          shouldSetBadge: false,
        }),
      });
    },
    async ensurePreMeetingCategoryRegistered() {
      if (categoryRegistered) return;
      const mod = getMod();
      if (!mod || typeof mod.setNotificationCategoryAsync !== "function") return;
      await mod.setNotificationCategoryAsync(PREMEETING_CATEGORY_ID, [
        {
          identifier: PREMEETING_ACTION_JOIN_CALL,
          buttonTitle: "Join Call",
          options: { opensAppToForeground: true },
        },
      ]);
      categoryRegistered = true;
    },
    async getPermissionStatus() {
      const mod = getMod();
      if (!mod || typeof mod.getPermissionsAsync !== "function") {
        return "undetermined";
      }
      const res = await mod.getPermissionsAsync();
      return mapExpoPermission(res.status, res.granted);
    },
    async requestPermission() {
      const mod = getMod();
      if (!mod || typeof mod.requestPermissionsAsync !== "function") {
        return "denied";
      }
      const res = await mod.requestPermissionsAsync();
      return mapExpoPermission(res.status, res.granted);
    },
    async getAllScheduled() {
      const mod = getMod();
      if (!mod || typeof mod.getAllScheduledNotificationsAsync !== "function") {
        return [];
      }
      const list = await mod.getAllScheduledNotificationsAsync();
      return list.map((item) => ({
        identifier: item.identifier,
        data:
          item.content?.data && typeof item.content.data === "object"
            ? (item.content.data as Record<string, unknown>)
            : undefined,
      }));
    },
    async schedule(alert) {
      const mod = getMod();
      if (!mod || typeof mod.scheduleNotificationAsync !== "function") return;
      await mod.scheduleNotificationAsync({
        identifier: alert.identifier,
        content: {
          title: alert.title,
          subtitle: alert.subtitle,
          body: alert.body,
          sound: "default",
          ...(alert.conferenceUrl
            ? { categoryIdentifier: PREMEETING_CATEGORY_ID }
            : {}),
          data: {
            source: PREMEETING_NOTIFICATION_SOURCE,
            fingerprint: alert.fingerprint,
            targetKey: alert.targetKey,
            occurrenceKey: alert.occurrenceKey,
            mergeKey: alert.mergeKey,
            primaryEventId: alert.primaryEventId,
            primaryAccountId: alert.primaryAccountId,
            conferenceAccountId: alert.conferenceAccountId,
            startIso: alert.startIso,
            endIso: alert.endIso,
            triggerAtMs: alert.triggerAtMs,
          },
        },
        trigger: {
          type: mod.SchedulableTriggerInputTypes.DATE,
          date: new Date(alert.triggerAtMs),
        },
      });
    },
    async cancelScheduled(identifier) {
      const mod = getMod();
      if (!mod || typeof mod.cancelScheduledNotificationAsync !== "function") return;
      await mod.cancelScheduledNotificationAsync(identifier);
    },
    getLastResponse() {
      const mod = getMod() as
        | (typeof ExpoNotifications & {
            getLastNotificationResponse?: () => NotificationResponseLike | null;
          })
        | null;
      if (!mod || typeof mod.getLastNotificationResponse !== "function") {
        return null;
      }
      return mod.getLastNotificationResponse() ?? null;
    },
    clearLastResponse() {
      const mod = getMod() as
        | (typeof ExpoNotifications & {
            clearLastNotificationResponse?: () => void;
          })
        | null;
      if (mod && typeof mod.clearLastNotificationResponse === "function") {
        mod.clearLastNotificationResponse();
      }
    },
    addResponseListener(listener) {
      const mod = getMod();
      if (!mod || typeof mod.addNotificationResponseReceivedListener !== "function") {
        return { remove() {} };
      }
      return mod.addNotificationResponseReceivedListener(
        listener as unknown as (event: ExpoNotifications.NotificationResponse) => void,
      );
    },
  };
}

export interface ReconcilePreMeetingInput {
  readonly ready: boolean;
  readonly isBootProbeActive?: boolean;
  readonly target: ConnectionTarget | null;
  readonly invalidatedReason: string | null;
  readonly keychainLockedError: string | null;
  readonly accounts: readonly AccountRecord[];
  readonly calendars: readonly SubCalendarRecord[];
  readonly rawEvents: readonly CalendarEventRecord[];
  readonly mergedEvents: readonly MergedCalendarEvent[];
  readonly soloAccountId: string | null;
  readonly leadMinutes: number;
  readonly nowMs: number;
  readonly timeZone: string;
  readonly allowPermissionPrompt?: boolean;
}

export interface ReconcilePreMeetingSummary {
  readonly status: "uninitialized" | "cleared" | "permission-denied" | "reconciled";
  readonly permission: NotificationPermissionState;
  readonly scheduledCount: number;
  readonly addedIds: string[];
  readonly cancelledIds: string[];
  readonly unchangedIds: string[];
}

function isManagedNotification(item: ScheduledNotificationRecordLike): boolean {
  return (
    item.identifier.startsWith(PREMEETING_NOTIFICATION_ID_PREFIX) ||
    item.data?.source === PREMEETING_NOTIFICATION_SOURCE
  );
}

/**
 * Latest-state coalescing reconciler for local pre-meeting notifications:
 * - Never cancels or reconciles while `ready === false` (protecting valid alerts during app cold-start hydration).
 * - Coalesces rapid mutations so an older snapshot can NEVER overwrite a newer disconnect, disable, or cancellation.
 * - Compares stored `data.fingerprint` to avoid churning unchanged alerts across 30s ticks.
 */
export class PreMeetingNotificationCoordinator {
  private latestInput: ReconcilePreMeetingInput | null = null;
  private dirty = false;
  private activeLoop: Promise<ReconcilePreMeetingSummary> | null = null;
  private promptedForPermission = false;
  private lastPermission: NotificationPermissionState = "undetermined";

  constructor(private readonly adapter: MobileNotificationsAdapter) {
    this.adapter.configureForegroundHandler();
  }

  getLastKnownPermission(): NotificationPermissionState {
    return this.lastPermission;
  }

  async refreshPermissionStatus(): Promise<NotificationPermissionState> {
    this.lastPermission = await this.adapter.getPermissionStatus();
    return this.lastPermission;
  }

  async requestPermissionExplicitly(): Promise<NotificationPermissionState> {
    this.promptedForPermission = true;
    this.lastPermission = await this.adapter.requestPermission();
    return this.lastPermission;
  }

  reconcile(input: ReconcilePreMeetingInput): Promise<ReconcilePreMeetingSummary> {
    this.latestInput = input;
    this.dirty = true;
    if (this.activeLoop) {
      return this.activeLoop;
    }

    const loop = (async () => {
      let lastSummary: ReconcilePreMeetingSummary = {
        status: "uninitialized",
        permission: this.lastPermission,
        scheduledCount: 0,
        addedIds: [],
        cancelledIds: [],
        unchangedIds: [],
      };
      let lastError: unknown = null;
      while (this.dirty && this.latestInput) {
        this.dirty = false;
        const current = this.latestInput;
        try {
          lastSummary = await this.executeSinglePass(current);
          lastError = null;
        } catch (err) {
          lastError = err;
        }
      }
      if (lastError !== null) {
        throw lastError;
      }
      return lastSummary;
    })().finally(() => {
      this.activeLoop = null;
    });

    this.activeLoop = loop;
    return loop;
  }

  private async cancelAllManagedAlerts(): Promise<string[]> {
    const existing = await this.adapter.getAllScheduled();
    const managed = existing.filter(isManagedNotification);
    const cancelled: string[] = [];
    for (const item of managed) {
      try {
        await this.adapter.cancelScheduled(item.identifier);
        cancelled.push(item.identifier);
      } catch {
        // Continue cancelling remaining managed alerts even if one identifier fails.
      }
    }
    return cancelled;
  }

  private async executeSinglePass(
    input: ReconcilePreMeetingInput,
  ): Promise<ReconcilePreMeetingSummary> {
    if (!input.ready || input.isBootProbeActive) {
      return {
        status: "uninitialized",
        permission: this.lastPermission,
        scheduledCount: 0,
        addedIds: [],
        cancelledIds: [],
        unchangedIds: [],
      };
    }

    const desired = buildDesiredPreMeetingAlerts({
      target: input.target,
      invalidatedReason: input.invalidatedReason,
      keychainLockedError: input.keychainLockedError,
      accounts: input.accounts,
      rawEvents: input.rawEvents,
      mergedEvents: input.mergedEvents,
      soloAccountId: input.soloAccountId,
      leadMinutes: input.leadMinutes,
      nowMs: input.nowMs,
      timeZone: input.timeZone,
    });

    if (
      !input.target ||
      input.invalidatedReason !== null ||
      input.keychainLockedError !== null ||
      input.leadMinutes <= 0 ||
      desired.length === 0
    ) {
      const cancelledIds = await this.cancelAllManagedAlerts();
      return {
        status: "cleared",
        permission: this.lastPermission,
        scheduledCount: 0,
        addedIds: [],
        cancelledIds,
        unchangedIds: [],
      };
    }

    let perm = await this.adapter.getPermissionStatus();
    if (
      perm === "undetermined" &&
      input.allowPermissionPrompt !== false &&
      !this.promptedForPermission
    ) {
      this.promptedForPermission = true;
      perm = await this.adapter.requestPermission();
    }
    this.lastPermission = perm;

    if (perm !== "granted") {
      const cancelledIds = await this.cancelAllManagedAlerts();
      return {
        status: "permission-denied",
        permission: perm,
        scheduledCount: 0,
        addedIds: [],
        cancelledIds,
        unchangedIds: [],
      };
    }

    await this.adapter.ensurePreMeetingCategoryRegistered();

    const existing = (await this.adapter.getAllScheduled()).filter(isManagedNotification);
    const existingById = new Map(existing.map((e) => [e.identifier, e]));
    const desiredById = new Map(desired.map((d) => [d.identifier, d]));

    const cancelledIds: string[] = [];
    const addedIds: string[] = [];
    const unchangedIds: string[] = [];

    for (const oldItem of existing) {
      const targetAlert = desiredById.get(oldItem.identifier);
      if (!targetAlert || oldItem.data?.fingerprint !== targetAlert.fingerprint) {
        await this.adapter.cancelScheduled(oldItem.identifier);
        cancelledIds.push(oldItem.identifier);
      }
    }

    for (const alert of desired) {
      const oldItem = existingById.get(alert.identifier);
      if (oldItem && oldItem.data?.fingerprint === alert.fingerprint) {
        unchangedIds.push(alert.identifier);
        continue;
      }
      await this.adapter.schedule(alert);
      addedIds.push(alert.identifier);
    }

    return {
      status: "reconciled",
      permission: perm,
      scheduledCount: desired.length,
      addedIds,
      cancelledIds,
      unchangedIds,
    };
  }
}

export interface NotificationTapStoreContext {
  getSnapshot(): {
    readonly connection: {
      readonly ready: boolean;
      readonly connectionEpoch: number;
      readonly activeTarget: ConnectionTarget | null;
      readonly invalidatedReason: string | null;
    };
    readonly accounts: readonly AccountRecord[];
    readonly events: readonly CalendarEventRecord[];
    readonly mergedEvents: readonly MergedCalendarEvent[];
    readonly soloAccountId: string | null;
    readonly syncError: string | null;
    readonly timeZone: string;
  };
  syncNowWithReport(options?: {
    triggerProviderSync?: boolean;
    accountId?: string;
  }): Promise<{
    readonly ok: boolean;
    readonly syncedAccountIds: ReadonlySet<string>;
    readonly error: string | null;
  }>;
  refreshActiveSnapshot(expectedEpoch?: number): Promise<unknown>;
  setAnchorDateKey(dateKey: string): void;
  getNowMs?: () => number;
}

export type PreMeetingTapResolution =
  | { readonly outcome: "ignored"; readonly reason: string }
  | {
      readonly outcome: "stale-or-cancelled";
      readonly message: string;
    }
  | {
      readonly outcome: "focused-detail";
      readonly mergeKey: string;
      readonly dateKey: string;
      readonly message?: string;
    }
  | {
      readonly outcome: "joined-call";
      readonly mergeKey: string;
      readonly dateKey: string;
      readonly conferenceUrl: string;
    };

/**
 * Handles a notification tap or explicit "Join Call" action button:
 * - Requires an affirmative `"synced"` refresh result for the account(s) owning the event
 *   and its conference URL before auto-opening any external video call URL.
 * - Re-applies `filterInvitedMergedEvents` after refresh so losing an invitation on a shared
 *   calendar, declining, muting, cancelling, or ending the meeting prevents auto-join.
 * - Ordinary notification taps (`DEFAULT_ACTION_IDENTIFIER`) open EventDetailSheet; only
 *   the explicit `JOIN_CALL` category action auto-opens the validated HTTPS call link.
 */
export async function resolvePreMeetingNotificationTap(params: {
  response: NotificationResponseLike;
  store: NotificationTapStoreContext;
  seenResponseKeys: Set<string>;
}): Promise<PreMeetingTapResolution> {
  const { response, store, seenResponseKeys } = params;
  const req = response.notification?.request;
  const rawData = req?.content?.data;
  if (!req || !rawData || rawData.source !== PREMEETING_NOTIFICATION_SOURCE) {
    return { outcome: "ignored", reason: "not-premeeting-notification" };
  }

  const dedupeKey = `${req.identifier}::${response.notification.date ?? 0}::${response.actionIdentifier}`;
  if (seenResponseKeys.has(dedupeKey)) {
    return { outcome: "ignored", reason: "duplicate-response" };
  }

  const initialSnap = store.getSnapshot();
  if (!initialSnap.connection.ready) {
    return { outcome: "ignored", reason: "store-not-ready" };
  }
  seenResponseKeys.add(dedupeKey);

  try {
    const activeTargetKey = formatConnectionTargetKey(
      initialSnap.connection.activeTarget,
    );
    if (
      !activeTargetKey ||
      initialSnap.connection.invalidatedReason !== null ||
      rawData.targetKey !== activeTargetKey
    ) {
      return { outcome: "ignored", reason: "connection-mismatch" };
    }

    const capturedEpoch = initialSnap.connection.connectionEpoch;
    const primaryAccountId =
      typeof rawData.primaryAccountId === "string"
        ? rawData.primaryAccountId
        : undefined;
    const conferenceAccountId =
      typeof rawData.conferenceAccountId === "string"
        ? rawData.conferenceAccountId
        : undefined;
    const syncScopeAccountId =
      primaryAccountId &&
      (!conferenceAccountId || conferenceAccountId === primaryAccountId)
        ? primaryAccountId
        : undefined;

    const syncReport = await store.syncNowWithReport({
      triggerProviderSync: true,
      accountId: syncScopeAccountId,
    });
    await store.refreshActiveSnapshot(capturedEpoch);

  const snap = store.getSnapshot();
  if (
    snap.connection.connectionEpoch !== capturedEpoch ||
    snap.connection.invalidatedReason !== null ||
    formatConnectionTargetKey(snap.connection.activeTarget) !== activeTargetKey
  ) {
    return { outcome: "ignored", reason: "connection-changed-during-refresh" };
  }

  const nowMs = store.getNowMs ? store.getNowMs() : Date.now();
  const visibleAccounts = getVisibleAccounts(snap.accounts, snap.soloAccountId);
  const ownEmails = visibleAccounts
    .map((a) => a.email.trim().toLowerCase())
    .filter(Boolean);
  const invitedEvents = filterInvitedMergedEvents(snap.mergedEvents, ownEmails);

  const targetOccurrenceKey =
    typeof rawData.occurrenceKey === "string" ? rawData.occurrenceKey : "";
  const targetPrimaryEventId =
    typeof rawData.primaryEventId === "string" ? rawData.primaryEventId : "";
  const targetMergeKey =
    typeof rawData.mergeKey === "string" ? rawData.mergeKey : "";

  const liveEvent =
    invitedEvents.find((ev) => makeOccurrenceKey(ev) === targetOccurrenceKey) ??
    invitedEvents.find(
      (ev) =>
        (targetPrimaryEventId &&
          ev.participations.some((p) => p.eventId === targetPrimaryEventId)) ||
        (targetMergeKey && ev.mergeKey === targetMergeKey),
    ) ??
    null;

  if (
    !liveEvent ||
    liveEvent.isAllDay ||
    liveEvent.status === "cancelled" ||
    liveEvent.isDeclinedAll ||
    liveEvent.isMutedOnly
  ) {
    return {
      outcome: "stale-or-cancelled",
      message: "This meeting was cancelled, declined, or removed from your calendar.",
    };
  }

  const liveEndMs = Date.parse(liveEvent.endIso);
  if (!Number.isFinite(liveEndMs) || liveEndMs <= nowMs) {
    return {
      outcome: "stale-or-cancelled",
      message: `"${liveEvent.title || "Meeting"}" has already ended.`,
    };
  }

  const dateKey = resolveEventDateKey(liveEvent, snap.timeZone);
  store.setAnchorDateKey(dateKey);

  const wantsAutoJoin = response.actionIdentifier === PREMEETING_ACTION_JOIN_CALL;
  if (!wantsAutoJoin) {
    return {
      outcome: "focused-detail",
      mergeKey: liveEvent.mergeKey,
      dateKey,
    };
  }

  const rawById = new Map(snap.events.map((e) => [e.id, e]));
  const liveConferenceUrl = extractConferenceUrl(liveEvent);
  if (!liveConferenceUrl) {
    return {
      outcome: "focused-detail",
      mergeKey: liveEvent.mergeKey,
      dateKey,
      message: "Video call link is no longer attached to this meeting.",
    };
  }

  const liveUrlAccountId =
    resolveConferenceSourceAccountId(liveEvent, rawById) ?? liveEvent.primaryAccountId;
  const requiredAccountsSynced =
    syncReport.ok &&
    syncReport.syncedAccountIds.has(liveEvent.primaryAccountId) &&
    syncReport.syncedAccountIds.has(liveUrlAccountId);
  const startTimeUnchanged =
    typeof rawData.startIso === "string" && liveEvent.startIso === rawData.startIso;

  if (!requiredAccountsSynced) {
    return {
      outcome: "focused-detail",
      mergeKey: liveEvent.mergeKey,
      dateKey,
      message: "Could not verify latest server status — review meeting details to join.",
    };
  }

  if (!startTimeUnchanged) {
    return {
      outcome: "focused-detail",
      mergeKey: liveEvent.mergeKey,
      dateKey,
      message: "Meeting time was updated — review details and tap Join.",
    };
  }

  return {
    outcome: "joined-call",
    mergeKey: liveEvent.mergeKey,
    dateKey,
    conferenceUrl: liveConferenceUrl,
  };
  } catch (err) {
    // Allow retrying this notification tap if a transient SQLite or refresh error occurred.
    seenResponseKeys.delete(dedupeKey);
    throw err;
  }
}
