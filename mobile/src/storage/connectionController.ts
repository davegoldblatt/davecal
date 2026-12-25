import { compareChangeSeq } from "@/client/cache/seq";
import { clampNDays } from "@/client/layout/dateGrid";
import {
  type KeyValueStorageLike,
  type VideoCallPreferences,
} from "@/client/video/videoCallPreferences";
import type {
  AccountRecord,
  CalendarEventRecord,
  CalendarViewMode,
  SubCalendarRecord,
} from "@/types/calendar";
import {
  CloudAuthRejectedError,
  type CloudAppStateAdapter,
  type CloudBrowserAdapter,
  type CloudFetchLike,
  type ConnectCloudAccountViaHandoffResult,
  connectCloudAccountViaHandoff,
  deleteCloudAccount,
  fetchCloudDeltas,
  patchCloudAccount,
  probeCloudBootstrap,
  validateCanonicalCloudOrigin,
  validateCloudOwnerSecret,
} from "../auth/cloudConnection";
import {
  type AuthSessionAdapter,
  type ConnectStandaloneGoogleAccountResult,
  connectStandaloneGoogleAccount,
  formatGoogleOAuthGuidance,
  GoogleOAuthError,
  GoogleTokenManager,
  type PkceCryptoAdapter,
  resolveBundledIosGoogleClientId,
  resolveEffectiveIosGoogleClient,
  validateIosGoogleClientId,
} from "../auth/googlePkceOAuth";
import { generateMobileUuid } from "../engine/googleTransport";
import {
  KeychainUnavailableError,
  KeychainVault,
  type StoredGoogleOAuthCredential,
} from "../auth/keychainVault";
import { getNativeThemeEdition, type ThemeId } from "../theme/nativeTheme";
import {
  BootConfigStore,
  DEFAULT_MOBILE_NDAYS,
  DEFAULT_MOBILE_VIEW_MODE,
  isValidCalendarViewMode,
  LocalCalendarDatabase,
  StaleSnapshotError,
  type SyncCursorRecord,
} from "./localDatabase";
import {
  computeDefaultPinnedThemeId,
  DEFAULT_MOBILE_THEME_ID,
  DEFAULT_PRE_MEETING_ALERT_LEAD_MINUTES,
  DEFAULT_VIDEO_CALL_PREFERENCES,
  type MobilePreferencesSnapshot,
  MobilePreferencesStore,
} from "./mobilePreferences";
import {
  BOOT_DATABASE_FILENAME,
  type ConnectionTarget,
  resolveConnectionDatabaseInfo,
  STANDALONE_DATABASE_FILENAME,
  STANDALONE_NAMESPACE,
} from "./migrations";
import {
  AsyncMutex,
  ExpoSqliteDriver,
  type SqliteDriverOpener,
} from "./sqliteDriver";

export class SwitchCancelledError extends Error {
  constructor(message = "Connection switch was cancelled.") {
    super(message);
    this.name = "SwitchCancelledError";
  }
}

export interface ConnectionSwitchSignal {
  readonly aborted: boolean;
}

export interface ConnectionScope {
  readonly connectionEpoch: number;
  readonly snapshotGeneration: number;
  readonly cloudResetEpoch: number;
  readonly target: ConnectionTarget;
  readonly db: LocalCalendarDatabase;
  isCurrentConnection(): boolean;
  isCurrentCloudTimeline(): boolean;
  isCurrentSnapshot(): boolean;
}

export interface ConnectionControllerState {
  ready: boolean;
  connectionEpoch: number;
  snapshotGeneration: number;
  activeTarget: ConnectionTarget | null;
  accounts: AccountRecord[];
  calendars: SubCalendarRecord[];
  events: CalendarEventRecord[];
  syncCursors: SyncCursorRecord[];
  cloudCursor: string | null;
  invalidatedReason: string | null;
  lastSyncedAt: string | null;
  themeId: ThemeId;
  pinnedThemeId: ThemeId;
  viewMode: CalendarViewMode;
  nDays: number;
  timezoneGutterOpen: boolean;
  secondaryTimeZones: string[];
  videoCallPreferences: VideoCallPreferences;
  preMeetingAlertLeadMinutes: number;
  savedStandaloneClientId: string | null;
  bundledStandaloneClientId: string | null;
  reinstalledCleanedOrphans: number;
  keychainLockedError: string | null;
  recoveryBannerMessage: string | null;
}

export interface ConnectionControllerOptions {
  openDriver?: SqliteDriverOpener;
  vault?: KeychainVault;
  cryptoAdapter?: PkceCryptoAdapter;
  authSessionAdapter?: AuthSessionAdapter;
  browserAdapter?: CloudBrowserAdapter;
  appStateAdapter?: CloudAppStateAdapter;
  fetchImpl?: CloudFetchLike;
  bundledClientId?: string | null;
  appBundleIdentifier?: string;
  settleRetryDelayMs?: number;
  beforeCloudSwitchSqliteCommit?: () => Promise<void> | void;
  beforeSwitchBootPointerCommit?: () => Promise<void> | void;
  beforeStandalonePostConnectCommit?: () => Promise<void> | void;
}

function deriveRecoveryBannerMessage(params: {
  keychainLockedError: string | null;
  invalidatedReason: string | null;
  accounts: readonly AccountRecord[];
}): string | null {
  if (params.keychainLockedError) {
    return params.keychainLockedError;
  }
  if (params.invalidatedReason === "auth_rejected") {
    return "Cloud server rejected your Owner Secret. Local cached events were cleared — reconnect in Settings.";
  }
  if (params.invalidatedReason === "missing_cloud_secret") {
    return "Cloud Owner Secret is missing on this device. Re-enter your Owner Secret in Settings to sync.";
  }
  if (params.invalidatedReason === "reset_required") {
    return "Cloud calendar snapshot requires refresh. Reconnect or refresh in Settings.";
  }
  const errored = params.accounts.find((a) => Boolean(a.syncError));
  if (errored) {
    return `${errored.email}: ${errored.syncError}`;
  }
  return null;
}

export class ConnectionController {
  private readonly openDriver: SqliteDriverOpener;
  readonly vault: KeychainVault;
  readonly tokenManager: GoogleTokenManager;
  private readonly cryptoAdapter?: PkceCryptoAdapter;
  private readonly authSessionAdapter?: AuthSessionAdapter;
  private readonly browserAdapter?: CloudBrowserAdapter;
  private readonly appStateAdapter?: CloudAppStateAdapter;
  private readonly fetchImpl?: CloudFetchLike;
  private readonly bundledClientId: string | null;
  private readonly appBundleIdentifier: string;
  private readonly settleRetryDelayMs?: number;
  private readonly beforeCloudSwitchSqliteCommit?: () => Promise<void> | void;
  private readonly beforeSwitchBootPointerCommit?: () => Promise<void> | void;
  private readonly beforeStandalonePostConnectCommit?: () => Promise<void> | void;

  private readonly switchMutex = new AsyncMutex();
  private readonly cloudSyncMutex = new AsyncMutex();
  private readonly listeners = new Set<(state: ConnectionControllerState) => void>();

  private bootStore: BootConfigStore | null = null;
  private mobilePrefs: MobilePreferencesStore | null = null;
  private unsubMobilePrefs: (() => void) | null = null;
  private activeDb: LocalCalendarDatabase | null = null;
  private vaultReconciled = false;
  private connectionEpoch = 0;
  private snapshotGeneration = 0;
  private cloudResetEpoch = 0;

  private state: ConnectionControllerState;

  constructor(options: ConnectionControllerOptions = {}) {
    this.openDriver = options.openDriver ?? ((name) => ExpoSqliteDriver.open(name));
    this.vault = options.vault ?? new KeychainVault();
    this.cryptoAdapter = options.cryptoAdapter;
    this.authSessionAdapter = options.authSessionAdapter;
    this.browserAdapter = options.browserAdapter;
    this.appStateAdapter = options.appStateAdapter;
    this.fetchImpl = options.fetchImpl;
    this.bundledClientId =
      options.bundledClientId !== undefined
        ? options.bundledClientId
        : resolveBundledIosGoogleClientId();
    this.appBundleIdentifier = options.appBundleIdentifier ?? "com.example.davecal.ios";
    this.settleRetryDelayMs = options.settleRetryDelayMs;
    this.beforeCloudSwitchSqliteCommit = options.beforeCloudSwitchSqliteCommit;
    this.beforeSwitchBootPointerCommit = options.beforeSwitchBootPointerCommit;
    this.beforeStandalonePostConnectCommit = options.beforeStandalonePostConnectCommit;

    this.tokenManager = new GoogleTokenManager(this.vault, {
      fetchImpl: this.fetchImpl,
    });

    this.state = {
      ready: false,
      connectionEpoch: 0,
      snapshotGeneration: 0,
      activeTarget: null,
      accounts: [],
      calendars: [],
      events: [],
      syncCursors: [],
      cloudCursor: null,
      invalidatedReason: null,
      lastSyncedAt: null,
      themeId: DEFAULT_MOBILE_THEME_ID,
      pinnedThemeId: computeDefaultPinnedThemeId(DEFAULT_MOBILE_THEME_ID),
      viewMode: DEFAULT_MOBILE_VIEW_MODE,
      nDays: DEFAULT_MOBILE_NDAYS,
      timezoneGutterOpen: false,
      secondaryTimeZones: [],
      videoCallPreferences: { ...DEFAULT_VIDEO_CALL_PREFERENCES },
      preMeetingAlertLeadMinutes: DEFAULT_PRE_MEETING_ALERT_LEAD_MINUTES,
      savedStandaloneClientId: null,
      bundledStandaloneClientId: this.bundledClientId,
      reinstalledCleanedOrphans: 0,
      keychainLockedError: null,
      recoveryBannerMessage: null,
    };
  }

  getState(): ConnectionControllerState {
    return this.state;
  }

  getFetchImpl(): CloudFetchLike | undefined {
    return this.fetchImpl;
  }

  getAppBundleIdentifier(): string {
    return this.appBundleIdentifier;
  }

  getActiveScope(): ConnectionScope | null {
    const target = this.state.activeTarget;
    const db = this.activeDb;
    if (!target || !db) {
      return null;
    }
    const capturedEpoch = this.connectionEpoch;
    const capturedSnapGen = this.snapshotGeneration;
    const capturedResetEpoch = this.cloudResetEpoch;
    return {
      connectionEpoch: capturedEpoch,
      snapshotGeneration: capturedSnapGen,
      cloudResetEpoch: capturedResetEpoch,
      target,
      db,
      isCurrentConnection: () =>
        this.connectionEpoch === capturedEpoch && this.activeDb === db,
      isCurrentCloudTimeline: () =>
        this.connectionEpoch === capturedEpoch &&
        this.activeDb === db &&
        this.cloudResetEpoch === capturedResetEpoch,
      isCurrentSnapshot: () =>
        this.connectionEpoch === capturedEpoch &&
        this.activeDb === db &&
        this.snapshotGeneration === capturedSnapGen,
    };
  }

  bumpSnapshotGeneration(): number {
    this.snapshotGeneration += 1;
    return this.snapshotGeneration;
  }

  bumpCloudResetEpoch(): number {
    this.cloudResetEpoch += 1;
    this.snapshotGeneration += 1;
    return this.cloudResetEpoch;
  }

  async refreshActiveSnapshot(expectedEpoch?: number): Promise<ConnectionControllerState> {
    const target = this.state.activeTarget;
    const db = this.activeDb;
    if (!target || !db) {
      return this.state;
    }
    if (expectedEpoch !== undefined && this.connectionEpoch !== expectedEpoch) {
      return this.state;
    }
    return this.hydrateFromActiveDb(target, db, undefined, expectedEpoch ?? this.connectionEpoch);
  }

  async invalidateActiveCloudForAuthRejection(
    expectedEpoch: number,
  ): Promise<ConnectionControllerState> {
    const active = this.state.activeTarget;
    const db = this.activeDb;
    if (
      !active ||
      active.mode !== "cloud" ||
      !db ||
      this.connectionEpoch !== expectedEpoch
    ) {
      return this.state;
    }
    this.cloudResetEpoch += 1;
    this.snapshotGeneration += 1;
    await db.invalidateCloudSnapshot("auth_rejected");
    return this.hydrateFromActiveDb(active, db, undefined, expectedEpoch);
  }

  subscribe(listener: (state: ConnectionControllerState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publishState(patch: Partial<ConnectionControllerState>): ConnectionControllerState {
    const merged: ConnectionControllerState = {
      ...this.state,
      ...patch,
      connectionEpoch: this.connectionEpoch,
      snapshotGeneration: this.snapshotGeneration,
    };
    merged.recoveryBannerMessage = deriveRecoveryBannerMessage({
      keychainLockedError: merged.keychainLockedError,
      invalidatedReason: merged.invalidatedReason,
      accounts: merged.accounts,
    });
    this.state = merged;
    for (const listener of this.listeners) {
      listener(merged);
    }
    return merged;
  }

  private generateUuid(): string {
    return this.cryptoAdapter ? this.cryptoAdapter.randomUUID() : generateMobileUuid();
  }

  private toControllerPrefPatch(
    snap: MobilePreferencesSnapshot,
  ): Pick<
    ConnectionControllerState,
    | "themeId"
    | "pinnedThemeId"
    | "viewMode"
    | "nDays"
    | "timezoneGutterOpen"
    | "secondaryTimeZones"
    | "videoCallPreferences"
    | "preMeetingAlertLeadMinutes"
  > {
    return {
      themeId: snap.themeId,
      pinnedThemeId: snap.pinnedThemeId,
      viewMode: snap.viewMode,
      nDays: snap.nDays,
      timezoneGutterOpen: snap.timezoneGutterOpen,
      secondaryTimeZones: [...snap.secondaryTimeZones],
      videoCallPreferences: {
        autoAddPolicy: snap.videoCallPreferences.autoAddPolicy,
        preferredProvider: snap.videoCallPreferences.preferredProvider,
        presets: snap.videoCallPreferences.presets.map((p) => ({ ...p })),
      },
      preMeetingAlertLeadMinutes: snap.preMeetingAlertLeadMinutes,
    };
  }

  private async ensureBootStore(): Promise<BootConfigStore> {
    if (!this.bootStore) {
      const driver = await this.openDriver(BOOT_DATABASE_FILENAME);
      this.bootStore = await BootConfigStore.open(driver);
    }
    return this.bootStore;
  }

  async ensureMobilePrefs(): Promise<MobilePreferencesStore> {
    if (!this.mobilePrefs) {
      const boot = await this.ensureBootStore();
      const prefs = await MobilePreferencesStore.open(boot);
      this.mobilePrefs = prefs;
      this.unsubMobilePrefs?.();
      this.unsubMobilePrefs = prefs.subscribe((snap) => {
        if (this.mobilePrefs === prefs) {
          this.publishState(this.toControllerPrefPatch(snap));
        }
      });
    }
    return this.mobilePrefs;
  }

  private async ensureVaultReconciledLocked(): Promise<{ reinstalled: boolean; purgedCount: number }> {
    const boot = await this.ensureBootStore();
    if (this.vaultReconciled) {
      return { reinstalled: false, purgedCount: 0 };
    }
    const localInstallId = await boot.getInstallId();
    const reconcile = await this.vault.reconcileVaultOnStartup({
      localInstallId,
      persistLocalInstallId: (id) => boot.setInstallId(id),
      generateInstallId: () => this.generateUuid(),
    });
    this.vaultReconciled = true;
    if (reconcile.reinstalled) {
      await boot.setActiveConnection(null);
    }
    if (this.state.keychainLockedError !== null) {
      this.publishState({ keychainLockedError: null });
    }
    return {
      reinstalled: reconcile.reinstalled,
      purgedCount: reconcile.purgedOrphanKeys.length,
    };
  }

  private async handleActiveCloudAuthError(
    startEpoch: number,
    active: { readonly mode: "cloud"; readonly origin: string },
    db: LocalCalendarDatabase,
    err: unknown,
  ): Promise<never> {
    if (err instanceof CloudAuthRejectedError && this.connectionEpoch === startEpoch) {
      this.cloudResetEpoch += 1;
      this.snapshotGeneration += 1;
      await db.invalidateCloudSnapshot("auth_rejected");
      await this.hydrateFromActiveDb(active, db);
    }
    throw err;
  }

  private async hydrateFromActiveDb(
    target: ConnectionTarget,
    db: LocalCalendarDatabase,
    extraPatch?: Partial<ConnectionControllerState>,
    expectedEpoch?: number,
  ): Promise<ConnectionControllerState> {
    const epochAtRead = expectedEpoch ?? this.connectionEpoch;
    const snap = await db.loadSnapshot();
    if (this.connectionEpoch !== epochAtRead || this.activeDb !== db) {
      return this.state;
    }
    return this.publishState({
      ready: true,
      activeTarget: target,
      accounts: snap.accounts,
      calendars: snap.calendars,
      events: snap.events,
      syncCursors: snap.syncCursors,
      cloudCursor: snap.syncMeta.cloudCursor,
      invalidatedReason: snap.syncMeta.invalidatedReason,
      lastSyncedAt: snap.syncMeta.lastSyncedAt,
      ...extraPatch,
    });
  }

  async initialize(): Promise<ConnectionControllerState> {
    return this.switchMutex.runExclusive(async () => {
      const boot = await this.ensureBootStore();
      const prefs = await this.ensureMobilePrefs();
      const prefPatch = this.toControllerPrefPatch(prefs.getSnapshot());
      const savedStandaloneClientId = await boot.getStandaloneOAuthClientId();
      let activeTarget = await boot.getActiveConnection();

      let reinstalledCleanedOrphans = 0;
      try {
        const reconciled = await this.ensureVaultReconciledLocked();
        if (reconciled.reinstalled) {
          reinstalledCleanedOrphans = reconciled.purgedCount;
          activeTarget = null;
        }
      } catch (err) {
        if (err instanceof KeychainUnavailableError) {
          return this.publishState({
            ready: true,
            activeTarget,
            ...prefPatch,
            savedStandaloneClientId,
            keychainLockedError: err.message,
          });
        }
        throw err;
      }

      if (!activeTarget) {
        return this.publishState({
          ready: true,
          activeTarget: null,
          accounts: [],
          calendars: [],
          events: [],
          syncCursors: [],
          cloudCursor: null,
          invalidatedReason: null,
          lastSyncedAt: null,
          ...prefPatch,
          savedStandaloneClientId,
          reinstalledCleanedOrphans,
          keychainLockedError: null,
        });
      }

      const dbInfo = resolveConnectionDatabaseInfo(activeTarget);
      const driver = await this.openDriver(dbInfo.filename);
      const db = await LocalCalendarDatabase.open(driver);
      this.activeDb = db;

      if (activeTarget.mode === "standalone") {
        const accounts = await db.listAccounts();
        const acctReconcile = await this.vault.reconcileVaultOnStartup({
          localInstallId: await boot.getInstallId(),
          persistLocalInstallId: (id) => boot.setInstallId(id),
          generateInstallId: () => this.generateUuid(),
          activeNamespace: STANDALONE_NAMESPACE,
          activeStandaloneAccountIds: accounts
            .filter((a) => (a.provider ?? "google") === "google")
            .map((a) => a.id),
        });
        for (const missingId of acctReconcile.missingCredentialAccountIds) {
          await db.setAccountSyncError(
            missingId,
            "Stored credential missing on this device. Tap Reconnect to restore access.",
          );
        }
      } else {
        const secret = await this.vault.getCloudOwnerSecret(activeTarget.origin);
        if (!secret) {
          await db.invalidateCloudSnapshot("missing_cloud_secret");
        }
      }

      return this.hydrateFromActiveDb(activeTarget, db, {
        ...prefPatch,
        savedStandaloneClientId,
        reinstalledCleanedOrphans,
        keychainLockedError: null,
      });
    });
  }

  async setThemeId(themeId: ThemeId): Promise<void> {
    const edition = getNativeThemeEdition(themeId);
    if (this.mobilePrefs) {
      await this.mobilePrefs.commitTheme(edition.id);
      return;
    }
    this.publishState({ themeId: edition.id });
    const prefs = await this.ensureMobilePrefs();
    await prefs.commitTheme(edition.id);
  }

  async setPinnedThemeId(themeId: ThemeId): Promise<ThemeId> {
    const edition = getNativeThemeEdition(themeId);
    const prefs = await this.ensureMobilePrefs();
    return prefs.setPinnedTheme(edition.id);
  }

  async swapPinnedTheme(): Promise<{ themeId: ThemeId; pinnedThemeId: ThemeId }> {
    const prefs = await this.ensureMobilePrefs();
    return prefs.swapPinnedTheme();
  }

  async setViewModePreferences(params: {
    viewMode: CalendarViewMode;
    nDays: number;
  }): Promise<void> {
    const safeMode = isValidCalendarViewMode(params.viewMode)
      ? params.viewMode
      : DEFAULT_MOBILE_VIEW_MODE;
    const safeNDays = clampNDays(params.nDays);
    if (this.mobilePrefs) {
      await this.mobilePrefs.setViewModePreferences({
        viewMode: safeMode,
        nDays: safeNDays,
      });
      return;
    }
    this.publishState({ viewMode: safeMode, nDays: safeNDays });
    const prefs = await this.ensureMobilePrefs();
    await prefs.setViewModePreferences({ viewMode: safeMode, nDays: safeNDays });
  }

  async setTimezonePreferences(params: {
    timezoneGutterOpen: boolean;
    secondaryTimeZones: readonly string[];
    primaryTimeZone?: string;
  }): Promise<void> {
    if (this.mobilePrefs) {
      await this.mobilePrefs.setTimezonePreferences(params);
      return;
    }
    const prefs = await this.ensureMobilePrefs();
    await prefs.setTimezonePreferences(params);
  }

  async setVideoCallPreferences(
    prefsInput: VideoCallPreferences,
  ): Promise<VideoCallPreferences> {
    const prefs = await this.ensureMobilePrefs();
    return prefs.setVideoCallPreferences(prefsInput);
  }

  async setPreMeetingAlertLeadMinutes(minutes: number): Promise<number> {
    const prefs = await this.ensureMobilePrefs();
    return prefs.setPreMeetingAlertLeadMinutes(minutes);
  }

  getVideoPrefsStorageAdapter(): KeyValueStorageLike | null {
    return this.mobilePrefs ? this.mobilePrefs.createVideoPrefsStorageAdapter() : null;
  }

  async flushPreferences(): Promise<void> {
    if (this.mobilePrefs) {
      await this.mobilePrefs.flush();
    }
  }

  async setSavedStandaloneClientId(rawClientId: string | null): Promise<string | null> {
    const trimmed = rawClientId?.trim() ?? "";
    if (trimmed.length > 0) {
      const checked = validateIosGoogleClientId(trimmed);
      if (!checked.ok) {
        throw new Error(checked.error);
      }
      const boot = await this.ensureBootStore();
      await boot.setStandaloneOAuthClientId(checked.config.clientId);
      this.publishState({ savedStandaloneClientId: checked.config.clientId });
      return checked.config.clientId;
    }
    const boot = await this.ensureBootStore();
    await boot.setStandaloneOAuthClientId(null);
    this.publishState({ savedStandaloneClientId: null });
    return null;
  }

  async switchToCloud(params: {
    rawUrl: string;
    rawOwnerSecret: string;
    signal?: ConnectionSwitchSignal;
  }): Promise<ConnectionControllerState> {
    const originCheck = validateCanonicalCloudOrigin(params.rawUrl);
    if (!originCheck.ok) {
      throw new Error(originCheck.error);
    }
    const secretCheck = validateCloudOwnerSecret(params.rawOwnerSecret);
    if (!secretCheck.ok) {
      throw new Error(secretCheck.error);
    }
    if (params.signal?.aborted) {
      throw new SwitchCancelledError();
    }

    const canonicalOrigin = originCheck.value.origin;
    const ownerSecret = secretCheck.ownerSecret;

    const wasSameOriginBeforeProbe =
      this.state.activeTarget?.mode === "cloud" &&
      this.state.activeTarget.origin === canonicalOrigin;
    const preProbeGeneration = this.snapshotGeneration;
    const preProbeCursor = wasSameOriginBeforeProbe ? this.state.cloudCursor : undefined;

    // 1. Read-only network probe BEFORE acquiring commit lock or touching local storage.
    const probed = await probeCloudBootstrap({
      origin: canonicalOrigin,
      ownerSecret,
      fetchImpl: this.fetchImpl,
    });
    if (params.signal?.aborted) {
      throw new SwitchCancelledError();
    }

    return this.switchMutex.runExclusive(async () => {
      if (params.signal?.aborted) {
        throw new SwitchCancelledError();
      }
      // Require startup vault reconciliation before persisting any new credentials.
      await this.ensureVaultReconciledLocked();

      const boot = await this.ensureBootStore();
      const target: ConnectionTarget = { mode: "cloud", origin: canonicalOrigin };
      const dbInfo = resolveConnectionDatabaseInfo(target);

      const isSameActiveOrigin =
        this.state.activeTarget?.mode === "cloud" &&
        this.state.activeTarget.origin === canonicalOrigin &&
        this.activeDb !== null;

      if (
        isSameActiveOrigin &&
        wasSameOriginBeforeProbe &&
        this.snapshotGeneration !== preProbeGeneration
      ) {
        throw new StaleSnapshotError(
          "Cloud data changed while verifying server credentials; retry to avoid overwriting newer changes.",
        );
      }

      const targetDb = isSameActiveOrigin
        ? this.activeDb!
        : await LocalCalendarDatabase.open(await this.openDriver(dbInfo.filename));

      const previousSecret = await this.vault.getCloudOwnerSecret(canonicalOrigin);
      const previousSnapshot = isSameActiveOrigin ? await targetDb.loadSnapshot() : null;
      const allowRegression =
        !isSameActiveOrigin || previousSnapshot?.syncMeta.cloudCursor === null;
      let secretWritten = false;
      let snapshotWritten = false;

      try {
        await this.vault.saveCloudOwnerSecret(canonicalOrigin, ownerSecret);
        secretWritten = true;

        await this.beforeCloudSwitchSqliteCommit?.();
        if (params.signal?.aborted) {
          throw new SwitchCancelledError();
        }

        await targetDb.replaceBootstrapSnapshot(probed.bootstrap, {
          allowCursorRegression: allowRegression,
          expectedPrevCursor:
            isSameActiveOrigin && wasSameOriginBeforeProbe ? preProbeCursor : undefined,
        });
        snapshotWritten = true;

        await this.beforeSwitchBootPointerCommit?.();
        if (params.signal?.aborted) {
          throw new SwitchCancelledError();
        }

        await boot.setActiveConnection(target);
      } catch (err) {
        if (snapshotWritten && isSameActiveOrigin && previousSnapshot) {
          if (previousSnapshot.syncMeta.cloudCursor !== null) {
            await targetDb
              .replaceBootstrapSnapshot(
                {
                  accounts: previousSnapshot.accounts,
                  calendars: previousSnapshot.calendars,
                  events: previousSnapshot.events,
                  cursor: previousSnapshot.syncMeta.cloudCursor,
                  serverTimeIso: previousSnapshot.syncMeta.updatedAt,
                },
                { allowCursorRegression: true },
              )
              .catch(() => {});
          } else if (previousSnapshot.syncMeta.invalidatedReason) {
            await targetDb
              .invalidateCloudSnapshot(previousSnapshot.syncMeta.invalidatedReason)
              .catch(() => {});
          }
        }
        if (secretWritten) {
          if (previousSecret) {
            await this.vault
              .saveCloudOwnerSecret(
                canonicalOrigin,
                previousSecret.ownerSecret,
                previousSecret.updatedAt,
              )
              .catch(() => {});
          } else {
            await this.vault.deleteCloudOwnerSecret(canonicalOrigin).catch(() => {});
          }
        }
        if (!isSameActiveOrigin) {
          await targetDb.close().catch(() => {});
        }
        throw err;
      }

      const priorDb = this.activeDb;
      const priorTarget = this.state.activeTarget;

      this.connectionEpoch += 1;
      this.cloudResetEpoch += 1;
      this.snapshotGeneration += 1;
      if (priorTarget?.mode === "standalone") {
        this.tokenManager.invalidateNamespace(STANDALONE_NAMESPACE);
      }
      this.activeDb = targetDb;

      if (!isSameActiveOrigin && priorDb) {
        await priorDb.close().catch(() => {});
      }

      return this.hydrateFromActiveDb(target, targetDb, {
        keychainLockedError: null,
      });
    });
  }

  async switchToStandalone(params?: {
    overrideClientId?: string | null;
    useBundledClient?: boolean;
    loginHint?: string;
    signal?: ConnectionSwitchSignal;
  }): Promise<ConnectionControllerState> {
    if (params?.signal?.aborted) {
      throw new SwitchCancelledError();
    }

    return this.switchMutex.runExclusive(async () => {
      if (params?.signal?.aborted) {
        throw new SwitchCancelledError();
      }
      // Require startup vault reconciliation before persisting any new credentials.
      await this.ensureVaultReconciledLocked();

      const boot = await this.ensureBootStore();
      const isAlreadyStandalone =
        this.state.activeTarget?.mode === "standalone" && this.activeDb !== null;

      const candidateDb = isAlreadyStandalone
        ? this.activeDb!
        : await LocalCalendarDatabase.open(await this.openDriver(STANDALONE_DATABASE_FILENAME));

      const prevSavedClientId = this.state.savedStandaloneClientId;
      const priorAccounts = await candidateDb.listAccounts();
      const priorAccountsById = new Map<string, AccountRecord>(
        priorAccounts.map((a) => [a.id, a]),
      );
      const priorCredentialsById = new Map<string, StoredGoogleOAuthCredential | null>();
      for (const acct of priorAccounts) {
        if ((acct.provider ?? "google") === "google") {
          priorCredentialsById.set(
            acct.id,
            await this.vault.getGoogleCredential(STANDALONE_NAMESPACE, acct.id),
          );
        }
      }

      let createdAccountId: string | null = null;
      let mutatedExistingAccountId: string | null = null;

      try {
        let nextSavedClientId = prevSavedClientId;
        if (params?.useBundledClient) {
          nextSavedClientId = null;
        }

        if (priorAccounts.length === 0 || isAlreadyStandalone) {
          const resolvedClient = resolveEffectiveIosGoogleClient({
            overrideClientId: params?.overrideClientId,
            savedClientId: prevSavedClientId,
            bundledClientId: this.bundledClientId,
            useBundledClient: params?.useBundledClient,
          });
          if (!resolvedClient.ok) {
            throw new Error(resolvedClient.error);
          }

          const connected = await connectStandaloneGoogleAccount({
            db: candidateDb,
            vault: this.vault,
            tokenManager: this.tokenManager,
            clientConfig: resolvedClient.config,
            namespace: STANDALONE_NAMESPACE,
            loginHint: params?.loginHint,
            cryptoAdapter: this.cryptoAdapter,
            authSessionAdapter: this.authSessionAdapter,
            fetchImpl: this.fetchImpl,
            isCancelled: () => Boolean(params?.signal?.aborted),
          });
          if (connected.isNewAccount) {
            createdAccountId = connected.account.id;
          } else {
            mutatedExistingAccountId = connected.account.id;
          }

          if (!params?.useBundledClient && params?.overrideClientId?.trim()) {
            nextSavedClientId = resolvedClient.config.clientId;
          }
        } else {
          if (!params?.useBundledClient && params?.overrideClientId?.trim()) {
            const checked = validateIosGoogleClientId(params.overrideClientId);
            if (!checked.ok) {
              throw new Error(checked.error);
            }
            nextSavedClientId = checked.config.clientId;
          }
          for (const acct of priorAccounts) {
            if ((acct.provider ?? "google") === "google") {
              const cred = await this.vault.getGoogleCredential(STANDALONE_NAMESPACE, acct.id);
              if (!cred) {
                await candidateDb.setAccountSyncError(
                  acct.id,
                  "Stored credential missing on this device. Tap Reconnect to restore access.",
                );
              }
            }
          }
        }

        await this.beforeSwitchBootPointerCommit?.();
        if (params?.signal?.aborted) {
          throw new SwitchCancelledError();
        }

        await boot.setStandaloneOAuthClientId(nextSavedClientId);
        const target: ConnectionTarget = { mode: "standalone" };
        await boot.setActiveConnection(target);

        const priorDb = this.activeDb;
        this.connectionEpoch += 1;
        this.cloudResetEpoch += 1;
        this.snapshotGeneration += 1;
        this.activeDb = candidateDb;

        if (!isAlreadyStandalone && priorDb) {
          await priorDb.close().catch(() => {});
        }

        return this.hydrateFromActiveDb(target, candidateDb, {
          savedStandaloneClientId: nextSavedClientId,
          keychainLockedError: null,
        });
      } catch (err) {
        await boot.setStandaloneOAuthClientId(prevSavedClientId).catch(() => {});
        if (createdAccountId) {
          await candidateDb.deleteStandaloneAccount(createdAccountId).catch(() => {});
          await this.vault
            .deleteGoogleCredential(STANDALONE_NAMESPACE, createdAccountId)
            .catch(() => {});
          this.tokenManager.invalidateAccount(STANDALONE_NAMESPACE, createdAccountId);
        }
        if (mutatedExistingAccountId) {
          const prevAccount = priorAccountsById.get(mutatedExistingAccountId);
          if (prevAccount) {
            await candidateDb.restoreStandaloneAccountRow(prevAccount).catch(() => {});
          }
          const prevCred = priorCredentialsById.get(mutatedExistingAccountId);
          if (prevCred) {
            await this.vault.restoreGoogleCredentialSnapshot(prevCred).catch(() => {});
          } else {
            await this.vault
              .deleteGoogleCredential(STANDALONE_NAMESPACE, mutatedExistingAccountId)
              .catch(() => {});
          }
          this.tokenManager.invalidateAccount(STANDALONE_NAMESPACE, mutatedExistingAccountId);
        }
        if (!isAlreadyStandalone) {
          await candidateDb.close().catch(() => {});
        }
        throw err;
      }
    });
  }

  async connectGoogleAccount(params?: {
    overrideClientId?: string | null;
    useBundledClient?: boolean;
    loginHint?: string;
    expectedAccountId?: string;
  }): Promise<
    | { mode: "standalone"; result: ConnectStandaloneGoogleAccountResult }
    | { mode: "cloud"; result: ConnectCloudAccountViaHandoffResult }
  > {
    const active = this.state.activeTarget;
    const targetDb = this.activeDb;
    if (!active || !targetDb) {
      throw new Error("Configure a Standalone or Cloud connection first.");
    }

    const startEpoch = this.connectionEpoch;

    if (active.mode === "standalone") {
      await this.switchMutex.runExclusive(() => this.ensureVaultReconciledLocked());
      if (this.connectionEpoch !== startEpoch || this.activeDb !== targetDb) {
        throw new SwitchCancelledError("Standalone sign-in superseded by connection switch.");
      }

      const resolvedClient = resolveEffectiveIosGoogleClient({
        overrideClientId: params?.overrideClientId,
        savedClientId: this.state.savedStandaloneClientId,
        bundledClientId: this.bundledClientId,
        useBundledClient: params?.useBundledClient,
      });
      if (!resolvedClient.ok) {
        throw new Error(resolvedClient.error);
      }

      try {
        const connected = await connectStandaloneGoogleAccount({
          db: targetDb,
          vault: this.vault,
          tokenManager: this.tokenManager,
          clientConfig: resolvedClient.config,
          namespace: STANDALONE_NAMESPACE,
          loginHint: params?.loginHint,
          expectedAccountId: params?.expectedAccountId,
          cryptoAdapter: this.cryptoAdapter,
          authSessionAdapter: this.authSessionAdapter,
          fetchImpl: this.fetchImpl,
          isCancelled: () => this.connectionEpoch !== startEpoch || this.activeDb !== targetDb,
        });

        await this.beforeStandalonePostConnectCommit?.();

        if (this.connectionEpoch !== startEpoch || this.activeDb !== targetDb) {
          this.tokenManager.invalidateNamespace(STANDALONE_NAMESPACE);
          throw new SwitchCancelledError("Standalone sign-in superseded by connection switch.");
        }

        let savedClientId = this.state.savedStandaloneClientId;
        if (params?.useBundledClient) {
          const boot = await this.ensureBootStore();
          savedClientId = null;
          await boot.setStandaloneOAuthClientId(null);
        } else if (params?.overrideClientId && params.overrideClientId.trim().length > 0) {
          const boot = await this.ensureBootStore();
          savedClientId = resolvedClient.config.clientId;
          await boot.setStandaloneOAuthClientId(savedClientId);
        }

        await this.hydrateFromActiveDb(active, targetDb, {
          savedStandaloneClientId: savedClientId,
        });
        return { mode: "standalone", result: connected };
      } catch (err) {
        if (err instanceof SwitchCancelledError) {
          throw err;
        }
        throw new Error(formatGoogleOAuthGuidance(err, this.appBundleIdentifier));
      }
    }

    // Cloud mode: run browser OAuth handoff and refresh Cloud snapshot on detection.
    const secret = await this.vault.getCloudOwnerSecret(active.origin);
    if (!secret) {
      await targetDb.invalidateCloudSnapshot("missing_cloud_secret");
      await this.hydrateFromActiveDb(active, targetDb);
      throw new Error("Cloud Owner Secret is missing on this device. Re-enter it in Settings.");
    }

    let handoffResult: ConnectCloudAccountViaHandoffResult;
    try {
      handoffResult = await connectCloudAccountViaHandoff({
        origin: active.origin,
        ownerSecret: secret.ownerSecret,
        loginHint: params?.loginHint,
        baselineAccounts: this.state.accounts,
        fetchImpl: this.fetchImpl,
        browserAdapter: this.browserAdapter,
        appStateAdapter: this.appStateAdapter,
        settleRetryDelayMs: this.settleRetryDelayMs,
        isCancelled: () => this.connectionEpoch !== startEpoch,
      });
    } catch (err) {
      return this.handleActiveCloudAuthError(startEpoch, active, targetDb, err);
    }

    if (this.connectionEpoch === startEpoch) {
      await this.syncActiveCloudConnection();
    }

    return { mode: "cloud", result: handoffResult };
  }

  async syncActiveCloudConnection(options?: {
    forceBootstrap?: boolean;
    allowCursorRegression?: boolean;
    isResetRecovery?: boolean;
  }): Promise<ConnectionControllerState> {
    return this.cloudSyncMutex.runExclusive(() =>
      this.runSyncActiveCloudConnectionLocked(options),
    );
  }

  private async runSyncActiveCloudConnectionLocked(options?: {
    forceBootstrap?: boolean;
    allowCursorRegression?: boolean;
    isResetRecovery?: boolean;
  }): Promise<ConnectionControllerState> {
    const active = this.state.activeTarget;
    const db = this.activeDb;
    if (!active || active.mode !== "cloud" || !db) {
      throw new Error("Cloud sync requires an active Cloud connection.");
    }

    const startEpoch = this.connectionEpoch;
    const secret = await this.vault.getCloudOwnerSecret(active.origin);
    if (!secret) {
      await db.invalidateCloudSnapshot("missing_cloud_secret");
      return this.hydrateFromActiveDb(active, db, undefined, startEpoch);
    }

    const meta = await db.getSyncMeta();
    let requiresResetRecovery = Boolean(options?.isResetRecovery) || meta.cloudCursor === null;
    const shouldUseDelta = !options?.forceBootstrap && meta.cloudCursor !== null;

    if (shouldUseDelta && meta.cloudCursor !== null) {
      let delta;
      try {
        delta = await fetchCloudDeltas({
          origin: active.origin,
          ownerSecret: secret.ownerSecret,
          sinceCursor: meta.cloudCursor,
          fetchImpl: this.fetchImpl,
        });
      } catch (err) {
        return this.handleActiveCloudAuthError(startEpoch, active, db, err);
      }

      if (this.connectionEpoch !== startEpoch) {
        throw new StaleSnapshotError("Cloud connection changed during delta sync.");
      }

      // Treat server cursor regression (< local cloudCursor) identically to resetRequired: true!
      const serverCursorRegressed =
        !delta.resetRequired && compareChangeSeq(delta.cursor, meta.cloudCursor) < 0;
      const effectiveDelta = serverCursorRegressed
        ? { ...delta, resetRequired: true }
        : delta;

      const outcome = await db.applyCloudDelta(effectiveDelta, {
        expectedCursor: meta.cloudCursor,
      });
      this.snapshotGeneration += 1;

      if (!outcome.resetRequired) {
        return this.hydrateFromActiveDb(active, db, undefined, startEpoch);
      }

      this.cloudResetEpoch += 1;
      requiresResetRecovery = true;
      // Immediately publish invalidated empty snapshot so revoked events vanish even if replacement bootstrap fails.
      await this.hydrateFromActiveDb(active, db, undefined, startEpoch);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const recoveryGen = this.snapshotGeneration;
      const latestMeta = await db.getSyncMeta();
      let probed;
      try {
        probed = await probeCloudBootstrap({
          origin: active.origin,
          ownerSecret: secret.ownerSecret,
          fetchImpl: this.fetchImpl,
        });
      } catch (err) {
        return this.handleActiveCloudAuthError(startEpoch, active, db, err);
      }

      if (this.connectionEpoch !== startEpoch) {
        throw new StaleSnapshotError("Cloud connection changed during bootstrap sync.");
      }
      if (this.snapshotGeneration !== recoveryGen) {
        if (requiresResetRecovery && attempt === 0) {
          // Retry once if a concurrent change occurred during reset recovery, matching web CalendarCacheStore.
          continue;
        }
        throw new StaleSnapshotError("Bootstrap response superseded by a newer Cloud change.");
      }

      const allowRegression =
        requiresResetRecovery || Boolean(options?.allowCursorRegression);
      await db.replaceBootstrapSnapshot(probed.bootstrap, {
        allowCursorRegression: allowRegression,
        isResetRecovery: requiresResetRecovery,
        expectedPrevCursor: latestMeta.cloudCursor,
      });
      if (allowRegression || Boolean(options?.forceBootstrap)) {
        this.cloudResetEpoch += 1;
      }
      this.snapshotGeneration += 1;
      return this.hydrateFromActiveDb(active, db, undefined, startEpoch);
    }

    throw new StaleSnapshotError("Bootstrap response superseded by concurrent Cloud mutations.");
  }

  async setAccountEnabled(accountId: string, enabled: boolean): Promise<ConnectionControllerState> {
    const active = this.state.activeTarget;
    const db = this.activeDb;
    if (!active || !db) {
      throw new Error("No active connection.");
    }

    if (active.mode === "standalone") {
      const updated = await db.patchStandaloneAccount(accountId, { enabled });
      if (!updated) {
        throw new Error("Account not found.");
      }
      return this.hydrateFromActiveDb(active, db);
    }

    const startEpoch = this.connectionEpoch;
    const secret = await this.vault.getCloudOwnerSecret(active.origin);
    if (!secret) {
      await db.invalidateCloudSnapshot("missing_cloud_secret");
      await this.hydrateFromActiveDb(active, db);
      throw new Error("Cloud Owner Secret is missing on this device.");
    }

    try {
      await patchCloudAccount({
        origin: active.origin,
        ownerSecret: secret.ownerSecret,
        accountId,
        patch: { enabled },
        fetchImpl: this.fetchImpl,
      });
    } catch (err) {
      return this.handleActiveCloudAuthError(startEpoch, active, db, err);
    }
    return this.syncActiveCloudConnection();
  }

  async removeAccount(accountId: string): Promise<ConnectionControllerState> {
    const active = this.state.activeTarget;
    const db = this.activeDb;
    if (!active || !db) {
      throw new Error("No active connection.");
    }

    if (active.mode === "standalone") {
      await db.deleteStandaloneAccount(accountId);
      await this.vault.deleteGoogleCredential(STANDALONE_NAMESPACE, accountId);
      this.tokenManager.invalidateAccount(STANDALONE_NAMESPACE, accountId);
      return this.hydrateFromActiveDb(active, db);
    }

    const startEpoch = this.connectionEpoch;
    const secret = await this.vault.getCloudOwnerSecret(active.origin);
    if (!secret) {
      await db.invalidateCloudSnapshot("missing_cloud_secret");
      await this.hydrateFromActiveDb(active, db);
      throw new Error("Cloud Owner Secret is missing on this device.");
    }

    try {
      await deleteCloudAccount({
        origin: active.origin,
        ownerSecret: secret.ownerSecret,
        accountId,
        fetchImpl: this.fetchImpl,
      });
    } catch (err) {
      return this.handleActiveCloudAuthError(startEpoch, active, db, err);
    }

    // Immediately remove the deleted account & its cascading calendars/events locally before refresh
    // so a transient 503 during post-delete sync cannot leave deleted calendar data on disk.
    await db.deleteCloudAccountLocally(accountId);
    this.snapshotGeneration += 1;
    await this.hydrateFromActiveDb(active, db, undefined, startEpoch);

    return this.syncActiveCloudConnection({
      forceBootstrap: true,
      allowCursorRegression: true,
      isResetRecovery: true,
    });
  }

  async getValidStandaloneAccessToken(
    accountId: string,
    options?: { forceRefresh?: boolean; rejectedAccessToken?: string },
  ): Promise<string> {
    const active = this.state.activeTarget;
    const db = this.activeDb;
    if (!active || active.mode !== "standalone" || !db) {
      throw new Error("Standalone token refresh requires Standalone mode.");
    }
    const startEpoch = this.connectionEpoch;

    try {
      return await this.tokenManager.getValidAccessToken({
        namespace: STANDALONE_NAMESPACE,
        accountId,
        forceRefresh: options?.forceRefresh,
        rejectedAccessToken: options?.rejectedAccessToken,
        fetchImpl: this.fetchImpl,
      });
    } catch (err) {
      if (err instanceof GoogleOAuthError && this.connectionEpoch === startEpoch) {
        const code = (err.oauthCode ?? "").toLowerCase();
        if (
          code === "invalid_grant" ||
          code === "invalid_client" ||
          code === "unauthorized_client" ||
          code === "missing_credential"
        ) {
          const guidance = formatGoogleOAuthGuidance(err, this.appBundleIdentifier);
          await db.setAccountSyncError(accountId, guidance);
          await this.hydrateFromActiveDb(active, db, undefined, startEpoch);
        }
      }
      throw new Error(formatGoogleOAuthGuidance(err, this.appBundleIdentifier));
    }
  }

  async disconnectActiveConnection(options?: {
    purgeCredentials?: boolean;
  }): Promise<ConnectionControllerState> {
    return this.switchMutex.runExclusive(async () => {
      const boot = await this.ensureBootStore();
      const priorTarget = this.state.activeTarget;
      const priorDb = this.activeDb;
      const shouldPurge = options?.purgeCredentials ?? true;

      if (shouldPurge && priorTarget) {
        if (priorTarget.mode === "cloud") {
          await this.vault.deleteCloudOwnerSecret(priorTarget.origin);
          if (priorDb) {
            await priorDb.invalidateCloudSnapshot("disconnected");
          }
        } else if (priorDb) {
          const accts = await priorDb.listAccounts();
          for (const acct of accts) {
            await this.vault.deleteGoogleCredential(STANDALONE_NAMESPACE, acct.id);
            await priorDb.deleteStandaloneAccount(acct.id);
          }
        }
      }

      this.tokenManager.invalidateNamespace(STANDALONE_NAMESPACE);
      this.connectionEpoch += 1;
      this.snapshotGeneration += 1;
      this.activeDb = null;
      await boot.setActiveConnection(null);
      if (priorDb) {
        await priorDb.close().catch(() => {});
      }

      return this.publishState({
        ready: true,
        activeTarget: null,
        accounts: [],
        calendars: [],
        events: [],
        cloudCursor: null,
        invalidatedReason: null,
        lastSyncedAt: null,
      });
    });
  }

  async close(): Promise<void> {
    await this.mobilePrefs?.flush().catch(() => {});
    this.unsubMobilePrefs?.();
    this.unsubMobilePrefs = null;
    this.mobilePrefs = null;
    await this.activeDb?.close().catch(() => {});
    this.activeDb = null;
    await this.bootStore?.close().catch(() => {});
    this.bootStore = null;
  }
}
