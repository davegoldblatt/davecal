import { createHash } from "node:crypto";
import type {
  AccountRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  MergedCalendarEvent,
  SubCalendarRecord,
} from "../src/types/calendar";
import {
  createPreMeetingHudTracker,
  DEFAULT_LOOKAHEAD_MS,
  DEFAULT_MAX_TITLE_LENGTH,
  DEFAULT_PRE_MEETING_LEAD_MS,
  dismissHudOccurrence,
  evaluatePreMeetingHud,
  extractConferenceUrl,
  filterInvitedMergedEvents,
  formatCountdownTitle,
  formatTimeRangeLabel,
  isAccountVisible,
  isInvitedAppointment,
  makeOccurrenceKey,
  markHudOccurrenceJoined,
  mergeRawEventsForDesktop,
  resolveEffectiveSoloAccountId,
  resolveJoinTarget,
  resolveMenuBarSnapshot,
  sortAccountsDeterministically,
  truncateTrayTitle,
  validateConferenceUrl,
  type MenuBarSnapshot,
  type PreMeetingHudCandidate,
  type PreMeetingHudTracker,
  type TrayAgendaItem,
} from "../src/client/agenda/meetingAgenda";

export {
  createPreMeetingHudTracker,
  DEFAULT_LOOKAHEAD_MS,
  DEFAULT_MAX_TITLE_LENGTH,
  DEFAULT_PRE_MEETING_LEAD_MS,
  dismissHudOccurrence,
  evaluatePreMeetingHud,
  extractConferenceUrl,
  filterInvitedMergedEvents,
  formatCountdownTitle,
  formatTimeRangeLabel,
  isAccountVisible,
  isInvitedAppointment,
  makeOccurrenceKey,
  markHudOccurrenceJoined,
  mergeRawEventsForDesktop,
  resolveEffectiveSoloAccountId,
  resolveJoinTarget,
  resolveMenuBarSnapshot,
  sortAccountsDeterministically,
  truncateTrayTitle,
  validateConferenceUrl,
  type MenuBarSnapshot,
  type PreMeetingHudCandidate,
  type PreMeetingHudTracker,
  type TrayAgendaItem,
};

export interface RendererSyncPayload {
  origin?: string;
  documentId: string;
  isHydrated: boolean;
  authRequired?: boolean;
  resetPending?: boolean;
  revision: number;
  serverCursor: string | null;
  soloAccountId: string | null;
  accounts?: AccountRecord[];
  calendars?: SubCalendarRecord[];
  events?: CalendarEventRecord[];
  mergedEvents?: MergedCalendarEvent[];
}

export interface DesktopStatusSnapshot {
  isDesktop: true;
  appUrl: string;
  origin: string;
  authMode: "cookie" | "bearer-fallback" | "unauthenticated";
  recoveryRequired: boolean;
  recoveryReason: string | null;
  shortcutRegistered: boolean;
  launchAtLogin: boolean;
  soloAccountId: string | null;
  lastSyncedAt: string | null;
}

export interface DavecalDesktopBridge {
  syncState(payload: RendererSyncPayload): void;
  setTheme?(themeId: string): void;
  getInitialThemeId?(): string;
  openExternalMeeting(url: string): Promise<{ ok: boolean; error?: string }>;
  startGoogleOAuth(startPath?: string): Promise<{ ok: boolean; error?: string }>;
  getDesktopStatus(): Promise<DesktopStatusSnapshot>;
  setLaunchAtLogin(enabled: boolean): Promise<{ ok: boolean; launchAtLogin: boolean }>;
  retryAuth(): Promise<{ ok: boolean; error?: string }>;
  onFocusEvent(cb: (eventId: string) => void): () => void;
  onRefreshRequested(cb: () => void): () => void;
  onWindowShown?(cb: () => void): () => void;
}

export interface PreMeetingHudWindowOptions {
  width: number;
  height: number;
  frame: false;
  resizable: false;
  minimizable: false;
  maximizable: false;
  fullscreenable: false;
  alwaysOnTop: true;
  skipTaskbar: true;
  focusable: false;
  acceptFirstMouse: true;
  hiddenInMissionControl?: true;
  type?: "panel";
  backgroundColor: string;
  show: false;
  webPreferences: {
    preload: string;
    sandbox: true;
    contextIsolation: true;
    nodeIntegration: false;
  };
}

export interface DiskCacheSnapshot {
  version: 1;
  origin: string;
  savedAt: string;
  cursor: string | null;
  accounts: AccountRecord[];
  calendars: SubCalendarRecord[];
  events: CalendarEventRecord[];
}

/**
 * Builds BrowserWindow options for the pre-meeting toast HUD so clicking Dismiss or Join
 * works on the first click without activating the davecal app or raising the main window.
 */
export function buildPreMeetingHudWindowOptions(input: {
  platform: NodeJS.Platform;
  preloadPath: string;
  backgroundColor?: string;
}): PreMeetingHudWindowOptions {
  const isMac = input.platform === "darwin";
  const bg =
    typeof input.backgroundColor === "string" && /^#[0-9A-Fa-f]{6}$/.test(input.backgroundColor)
      ? input.backgroundColor
      : "#111520";
  return {
    width: 360,
    height: 122,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    acceptFirstMouse: true,
    ...(isMac ? { type: "panel" as const, hiddenInMissionControl: true as const } : {}),
    backgroundColor: bg,
    show: false,
    webPreferences: {
      preload: input.preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
}

export function getOriginCacheFilename(origin: string): string {
  const digest = createHash("sha256").update(origin).digest("hex").slice(0, 16);
  return `calendar-cache-${digest}.json`;
}

export interface OriginThemePreferenceRecord {
  version: 1;
  origin: string;
  themeId: string;
  savedAt: string;
}

export function getOriginThemeFilename(origin: string): string {
  const digest = createHash("sha256").update(origin).digest("hex").slice(0, 16);
  return `theme-pref-${digest}.json`;
}

export function serializeOriginThemePreference(
  origin: string,
  themeId: string,
  nowIso: string = new Date().toISOString(),
): OriginThemePreferenceRecord {
  return {
    version: 1,
    origin,
    themeId,
    savedAt: nowIso,
  };
}

export function parseOriginThemePreference<T extends string>(
  raw: unknown,
  expectedOrigin: string,
  isValidThemeId: (value: unknown) => value is T,
): T | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Partial<OriginThemePreferenceRecord>;
  if (record.version !== 1 || record.origin !== expectedOrigin) {
    return null;
  }
  return isValidThemeId(record.themeId) ? record.themeId : null;
}

/**
 * Pure IPC validation gate for `davecal:set-theme`.
 * Deliberately decoupled from `DesktopCalendarStore.isAuthLocked()` and `originGeneration`
 * so theme changes can never clear auth locks and auth locks never drop user theme preferences.
 */
export function evaluateDesktopSetThemeRequest<T extends string>(input: {
  isAuthorizedSender: boolean;
  rawThemeId: unknown;
  isValidThemeId: (value: unknown) => value is T;
}): { accepted: boolean; themeId: T | null } {
  if (!input.isAuthorizedSender) {
    return { accepted: false, themeId: null };
  }
  if (!input.isValidThemeId(input.rawThemeId)) {
    return { accepted: false, themeId: null };
  }
  return { accepted: true, themeId: input.rawThemeId };
}

function parseNumericCursor(cursor: string | null | undefined): bigint | null {
  if (typeof cursor !== "string") return null;
  const trimmed = cursor.trim();
  return /^\d+$/.test(trimmed) ? BigInt(trimmed) : null;
}

export class DesktopCalendarStore {
  private origin: string;
  private originGeneration = 0;
  private authLocked = false;
  private resetBootstrapPending = false;
  private preResetCursorBig: bigint | null = null;
  private backwardResetCapBig: bigint | null = null;
  private stateVersion = 0;
  private cursor: string | null = null;
  private accounts = new Map<string, AccountRecord>();
  private calendars = new Map<string, SubCalendarRecord>();
  private events = new Map<string, CalendarEventRecord>();
  private soloAccountId: string | null = null;
  private localAccountEnabledOverrides = new Map<string, boolean>();

  private rendererDocumentId: string | null = null;
  private rendererRevision = -1;
  private rendererHydrated = false;
  private rendererServerCursor: string | null = null;
  private rendererMergedEvents: MergedCalendarEvent[] | null = null;
  private rendererMergedSoloAccountId: string | null = null;
  private rendererAccounts: AccountRecord[] | null = null;
  private rendererCalendars: SubCalendarRecord[] | null = null;
  private rendererEvents: CalendarEventRecord[] | null = null;

  private cachedEffectiveMergedVersion = -1;
  private cachedEffectiveMerged: MergedCalendarEvent[] = [];
  private cachedVisibleAccountsVersion = -1;
  private cachedVisibleAccounts: AccountRecord[] = [];
  private cachedInvitedMergedVersion = -1;
  private cachedInvitedMerged: MergedCalendarEvent[] = [];

  constructor(origin: string) {
    this.origin = origin;
  }

  private invalidateDerivedCache(): void {
    this.stateVersion += 1;
  }

  getOrigin(): string {
    return this.origin;
  }

  getOriginGeneration(): number {
    return this.originGeneration;
  }

  isAuthLocked(): boolean {
    return this.authLocked;
  }

  unlockAuth(): void {
    this.authLocked = false;
  }

  recordLockedRendererRevision(documentId: string, revision: number): void {
    this.rendererDocumentId = documentId;
    this.rendererRevision = revision;
  }

  getCursor(): string | null {
    return this.cursor;
  }

  getSoloAccountId(): string | null {
    return this.soloAccountId;
  }

  getAccounts(): AccountRecord[] {
    return Array.from(this.accounts.values());
  }

  setOrigin(nextOrigin: string): void {
    if (this.origin === nextOrigin) return;
    this.origin = nextOrigin;
    this.authLocked = false;
    this.clearAll();
  }

  clearAll(): void {
    this.originGeneration += 1;
    this.resetBootstrapPending = false;
    this.preResetCursorBig = null;
    this.backwardResetCapBig = null;
    this.cursor = null;
    this.accounts.clear();
    this.calendars.clear();
    this.events.clear();
    this.soloAccountId = null;
    this.localAccountEnabledOverrides.clear();
    this.clearRendererProjection();
    this.invalidateDerivedCache();
  }

  private enterResetPendingState(previousCursorBig: bigint | null): void {
    this.originGeneration += 1;
    this.resetBootstrapPending = true;
    if (previousCursorBig !== null) {
      this.preResetCursorBig =
        this.preResetCursorBig === null || previousCursorBig > this.preResetCursorBig
          ? previousCursorBig
          : this.preResetCursorBig;
    }
    this.backwardResetCapBig = null;
    this.cursor = null;
    this.accounts.clear();
    this.calendars.clear();
    this.events.clear();
    this.localAccountEnabledOverrides.clear();
    this.invalidateStaleRendererState();
  }

  clearForAuthLock(): void {
    const shouldBumpGeneration =
      !this.authLocked ||
      this.resetBootstrapPending ||
      this.cursor !== null ||
      this.accounts.size > 0 ||
      this.calendars.size > 0 ||
      this.events.size > 0 ||
      this.rendererMergedEvents !== null ||
      this.rendererAccounts !== null ||
      this.rendererCalendars !== null ||
      this.rendererEvents !== null;
    this.authLocked = true;
    this.resetBootstrapPending = false;
    this.preResetCursorBig = null;
    this.backwardResetCapBig = null;
    if (shouldBumpGeneration) {
      this.originGeneration += 1;
    }
    this.accounts.clear();
    this.calendars.clear();
    this.events.clear();
    this.cursor = null;
    this.soloAccountId = null;
    this.localAccountEnabledOverrides.clear();
    this.clearRendererProjection();
    this.invalidateDerivedCache();
  }

  private clearRendererProjection(): void {
    this.rendererDocumentId = null;
    this.rendererRevision = -1;
    this.rendererHydrated = false;
    this.rendererServerCursor = null;
    this.rendererMergedEvents = null;
    this.rendererMergedSoloAccountId = null;
    this.rendererAccounts = null;
    this.rendererCalendars = null;
    this.rendererEvents = null;
  }

  private invalidateStaleRendererState(): void {
    this.rendererMergedEvents = null;
    this.rendererMergedSoloAccountId = null;
    this.rendererAccounts = null;
    this.rendererCalendars = null;
    this.rendererEvents = null;
    this.invalidateDerivedCache();
  }

  applyPollBootstrap(
    bootstrap: BootstrapResponse,
    options: { expectedGeneration?: number; forceReset?: boolean } = {},
  ): { applied: boolean } {
    if (
      options.expectedGeneration !== undefined &&
      options.expectedGeneration !== this.originGeneration
    ) {
      return { applied: false };
    }

    const currentBig = parseNumericCursor(this.cursor);
    const incomingBig = parseNumericCursor(bootstrap.cursor);
    if (
      !options.forceReset &&
      currentBig !== null &&
      incomingBig !== null &&
      incomingBig < currentBig
    ) {
      return { applied: false };
    }

    this.authLocked = false;
    const wasResetPending = this.resetBootstrapPending;
    this.resetBootstrapPending = false;
    if (
      wasResetPending &&
      this.preResetCursorBig !== null &&
      incomingBig !== null &&
      incomingBig < this.preResetCursorBig
    ) {
      this.backwardResetCapBig = incomingBig;
    } else {
      this.backwardResetCapBig = null;
    }
    this.preResetCursorBig = null;

    this.accounts.clear();
    for (const acc of bootstrap.accounts) {
      this.accounts.set(acc.id, acc);
    }
    this.calendars.clear();
    for (const cal of bootstrap.calendars) {
      this.calendars.set(cal.id, cal);
    }
    this.events.clear();
    for (const ev of bootstrap.events) {
      if (ev.deletedAt === null && ev.status !== "cancelled") {
        this.events.set(ev.id, ev);
      }
    }
    this.cursor = bootstrap.cursor;
    this.localAccountEnabledOverrides.clear();

    // Preserve local soloAccountId across polls unless that account no longer exists.
    this.soloAccountId = resolveEffectiveSoloAccountId(
      Array.from(this.accounts.values()),
      this.soloAccountId,
    );

    if (this.rendererServerCursor !== bootstrap.cursor) {
      this.invalidateStaleRendererState();
    } else {
      this.invalidateDerivedCache();
    }
    return { applied: true };
  }

  applyPollDeltas(
    deltas: DeltasResponse,
    options: { expectedGeneration?: number; expectedSinceCursor?: string | null } = {},
  ): { applied: boolean; resetRequired: boolean; changed: boolean } {
    if (
      options.expectedGeneration !== undefined &&
      options.expectedGeneration !== this.originGeneration
    ) {
      return { applied: false, resetRequired: false, changed: false };
    }
    if (
      options.expectedSinceCursor !== undefined &&
      options.expectedSinceCursor !== this.cursor
    ) {
      return { applied: false, resetRequired: false, changed: false };
    }

    this.authLocked = false;

    if (deltas.resetRequired) {
      const priorBig =
        parseNumericCursor(this.cursor) ?? parseNumericCursor(this.rendererServerCursor);
      this.enterResetPendingState(priorBig);
      return { applied: true, resetRequired: true, changed: true };
    }

    const currentBig = parseNumericCursor(this.cursor);
    const incomingBig = parseNumericCursor(deltas.cursor);
    if (currentBig !== null && incomingBig !== null && incomingBig < currentBig) {
      return { applied: false, resetRequired: false, changed: false };
    }

    const prevCursor = this.cursor;
    const hasEventChanges =
      deltas.events.length > 0 ||
      deltas.deletedEventIds.length > 0 ||
      deltas.accounts.length > 0 ||
      deltas.calendars.length > 0;

    if (!hasEventChanges && deltas.cursor === prevCursor) {
      return { applied: true, resetRequired: false, changed: false };
    }

    for (const acc of deltas.accounts) {
      const existing = this.accounts.get(acc.id);
      const exSeq = parseNumericCursor(existing?.changeSeq);
      const inSeq = parseNumericCursor(acc.changeSeq);
      if (!existing || exSeq === null || inSeq === null || inSeq >= exSeq) {
        this.accounts.set(acc.id, acc);
        this.localAccountEnabledOverrides.delete(acc.id);
      }
    }
    for (const cal of deltas.calendars) {
      const existing = this.calendars.get(cal.id);
      const exSeq = parseNumericCursor(existing?.changeSeq);
      const inSeq = parseNumericCursor(cal.changeSeq);
      if (!existing || exSeq === null || inSeq === null || inSeq >= exSeq) {
        this.calendars.set(cal.id, cal);
      }
    }
    for (const ev of deltas.events) {
      if (ev.deletedAt !== null || ev.status === "cancelled") {
        this.events.delete(ev.id);
      } else {
        this.events.set(ev.id, ev);
      }
    }
    for (const deletedId of deltas.deletedEventIds) {
      this.events.delete(deletedId);
    }
    this.cursor = deltas.cursor;

    // Preserve local soloAccountId across polls unless deleted.
    this.soloAccountId = resolveEffectiveSoloAccountId(
      Array.from(this.accounts.values()),
      this.soloAccountId,
    );

    if (
      hasEventChanges ||
      (this.rendererServerCursor !== null && this.rendererServerCursor !== deltas.cursor)
    ) {
      this.invalidateStaleRendererState();
    } else {
      this.invalidateDerivedCache();
    }

    return {
      applied: true,
      resetRequired: false,
      changed: hasEventChanges || deltas.cursor !== prevCursor,
    };
  }

  applyRendererSync(payload: RendererSyncPayload): { accepted: boolean } {
    if (payload.origin && payload.origin !== this.origin) {
      return { accepted: false };
    }
    if (payload.documentId !== this.rendererDocumentId) {
      this.rendererDocumentId = payload.documentId;
      this.rendererRevision = -1;
      this.rendererHydrated = false;
    }
    if (payload.revision < this.rendererRevision) {
      return { accepted: false };
    }
    this.rendererRevision = payload.revision;

    if (payload.authRequired) {
      const docId = payload.documentId;
      const rev = payload.revision;
      this.clearForAuthLock();
      this.rendererDocumentId = docId;
      this.rendererRevision = rev;
      return { accepted: true };
    }

    if (this.authLocked) {
      return { accepted: false };
    }

    if (payload.resetPending) {
      const docId = payload.documentId;
      const rev = payload.revision;
      const priorBig =
        parseNumericCursor(this.cursor) ?? parseNumericCursor(this.rendererServerCursor);
      this.enterResetPendingState(priorBig);
      this.rendererDocumentId = docId;
      this.rendererRevision = rev;
      this.rendererHydrated = false;
      this.rendererServerCursor = null;
      this.soloAccountId = payload.soloAccountId ?? this.soloAccountId;
      return { accepted: true };
    }

    const knownAccounts = payload.accounts ?? Array.from(this.accounts.values());
    if (knownAccounts.length > 0 || payload.accounts !== undefined) {
      this.soloAccountId = resolveEffectiveSoloAccountId(knownAccounts, payload.soloAccountId);
    } else {
      this.soloAccountId = payload.soloAccountId ?? null;
    }

    if (this.resetBootstrapPending) {
      this.invalidateStaleRendererState();
      return { accepted: false };
    }

    if (payload.accounts) {
      this.localAccountEnabledOverrides.clear();
      for (const acc of payload.accounts) {
        this.localAccountEnabledOverrides.set(acc.id, acc.enabled);
      }
    }

    // Do not wipe disk-cached/polled events with empty pre-hydration arrays before IDB/bootstrap settles.
    if (!payload.isHydrated) {
      this.invalidateDerivedCache();
      return { accepted: true };
    }

    const storeBig = parseNumericCursor(this.cursor);
    const payloadBig = parseNumericCursor(payload.serverCursor);
    if (this.backwardResetCapBig !== null) {
      if (payloadBig === null || payloadBig > this.backwardResetCapBig) {
        // Renderer is still holding a pre-wipe higher cursor from before a backward DB reset.
        this.invalidateStaleRendererState();
        return { accepted: false };
      }
      this.backwardResetCapBig = null;
    }
    const isStaleEventSnapshot =
      storeBig !== null && (payloadBig === null || payloadBig < storeBig);

    if (isStaleEventSnapshot) {
      // Keep the newer solo/visibility selections while discarding stale event rows from an older cursor.
      this.invalidateStaleRendererState();
      return { accepted: true };
    }

    this.rendererHydrated = true;
    this.rendererServerCursor = payload.serverCursor;

    if (payload.accounts) {
      this.rendererAccounts = payload.accounts;
    }
    if (payload.calendars) {
      this.rendererCalendars = payload.calendars;
    }
    this.rendererEvents = payload.events ?? null;
    this.rendererMergedEvents = payload.mergedEvents ?? null;
    this.rendererMergedSoloAccountId = payload.mergedEvents ? this.soloAccountId : null;
    this.invalidateDerivedCache();
    return { accepted: true };
  }

  getEffectiveMergedEvents(): MergedCalendarEvent[] {
    if (this.cachedEffectiveMergedVersion === this.stateVersion) {
      return this.cachedEffectiveMerged;
    }

    let computed: MergedCalendarEvent[];
    if (
      this.rendererHydrated &&
      this.rendererMergedEvents !== null &&
      this.rendererMergedSoloAccountId === this.soloAccountId
    ) {
      computed = this.rendererMergedEvents;
    } else {
      const baseAccounts = this.rendererAccounts ?? Array.from(this.accounts.values());
      const accounts =
        this.localAccountEnabledOverrides.size > 0
          ? baseAccounts.map((acc) => {
              const override = this.localAccountEnabledOverrides.get(acc.id);
              return override === undefined ? acc : { ...acc, enabled: override };
            })
          : baseAccounts;
      const calendars = this.rendererCalendars ?? Array.from(this.calendars.values());
      const events = this.rendererEvents ?? Array.from(this.events.values());

      computed = mergeRawEventsForDesktop({
        accounts,
        calendars,
        events,
        soloAccountId: this.soloAccountId,
      });
    }

    this.cachedEffectiveMerged = computed;
    this.cachedEffectiveMergedVersion = this.stateVersion;
    return computed;
  }

  getEffectiveVisibleAccounts(): AccountRecord[] {
    if (this.cachedVisibleAccountsVersion === this.stateVersion) {
      return this.cachedVisibleAccounts;
    }
    const baseAccounts = this.rendererAccounts ?? Array.from(this.accounts.values());
    const withOverrides =
      this.localAccountEnabledOverrides.size > 0
        ? baseAccounts.map((acc) => {
            const override = this.localAccountEnabledOverrides.get(acc.id);
            return override === undefined ? acc : { ...acc, enabled: override };
          })
        : baseAccounts;
    const effectiveSolo = resolveEffectiveSoloAccountId(withOverrides, this.soloAccountId);
    const visible = withOverrides.filter((acc) => isAccountVisible(acc, effectiveSolo));
    this.cachedVisibleAccounts = visible;
    this.cachedVisibleAccountsVersion = this.stateVersion;
    return visible;
  }

  getInvitedMergedEvents(): MergedCalendarEvent[] {
    if (this.cachedInvitedMergedVersion === this.stateVersion) {
      return this.cachedInvitedMerged;
    }
    const merged = this.getEffectiveMergedEvents();
    const visibleEmails = this.getEffectiveVisibleAccounts().map((acc) => acc.email);
    const invited = filterInvitedMergedEvents(merged, visibleEmails);
    this.cachedInvitedMerged = invited;
    this.cachedInvitedMergedVersion = this.stateVersion;
    return invited;
  }

  exportDiskSnapshot(nowIso: string = new Date().toISOString()): DiskCacheSnapshot {
    return {
      version: 1,
      origin: this.origin,
      savedAt: nowIso,
      cursor: this.cursor,
      accounts: Array.from(this.accounts.values()),
      calendars: Array.from(this.calendars.values()),
      events: Array.from(this.events.values()),
    };
  }

  importDiskSnapshot(snapshot: unknown): boolean {
    if (this.authLocked) {
      return false;
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      return false;
    }
    const snap = snapshot as Partial<DiskCacheSnapshot>;
    if (snap.version !== 1 || snap.origin !== this.origin) {
      return false;
    }
    if (!Array.isArray(snap.accounts) || !Array.isArray(snap.calendars) || !Array.isArray(snap.events)) {
      return false;
    }
    this.accounts.clear();
    for (const acc of snap.accounts) {
      this.accounts.set(acc.id, acc);
    }
    this.calendars.clear();
    for (const cal of snap.calendars) {
      this.calendars.set(cal.id, cal);
    }
    this.events.clear();
    for (const ev of snap.events) {
      if (ev.deletedAt === null && ev.status !== "cancelled") {
        this.events.set(ev.id, ev);
      }
    }
    this.cursor = typeof snap.cursor === "string" ? snap.cursor : null;
    this.soloAccountId = resolveEffectiveSoloAccountId(
      Array.from(this.accounts.values()),
      this.soloAccountId,
    );
    this.invalidateDerivedCache();
    return true;
  }
}
