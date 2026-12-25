import { DEFAULT_PRE_MEETING_LEAD_MS } from "@/client/agenda/meetingAgenda";
import { clampNDays } from "@/client/layout/dateGrid";
import { isValidIanaTimeZone, normalizeTimeZones } from "@/client/slots/timezones";
import {
  type AutoVideoCallPolicy,
  DEFAULT_VIDEO_CALL_PREFERENCES,
  type KeyValueStorageLike,
  loadVideoCallPreferences,
  removeVideoCallPreset,
  upsertVideoCallPreset,
  VIDEO_CALL_PREFS_STORAGE_KEY,
  type VideoCallPreferences,
  type VideoCallPreset,
} from "@/client/video/videoCallPreferences";
import type { CalendarViewMode } from "@/types/calendar";
import { getNativeThemeEdition, isValidThemeId, type ThemeId } from "../theme/nativeTheme";
import {
  type BootConfigStore,
  DEFAULT_MOBILE_NDAYS,
  DEFAULT_MOBILE_VIEW_MODE,
  isValidCalendarViewMode,
} from "./localDatabase";
import type { SqliteExecutor } from "./sqliteDriver";

export const PREF_KEY_THEME_ID = "theme_id";
export const PREF_KEY_PINNED_THEME_ID = "pinned_theme_id";
export const PREF_KEY_VIEW_MODE = "view_mode";
export const PREF_KEY_VIEW_NDAYS = "view_ndays";
export const PREF_KEY_TZ_GUTTER_OPEN = "timezone_gutter_open";
export const PREF_KEY_SECONDARY_TIMEZONES = "secondary_timezones_json";
export const PREF_KEY_VIDEO_CALL_PREFS = VIDEO_CALL_PREFS_STORAGE_KEY;
export const PREF_KEY_ALERT_LEAD_MINUTES = "pre_meeting_alert_lead_minutes";

export const DEFAULT_MOBILE_THEME_ID: ThemeId = "remix";
export const DEFAULT_PRE_MEETING_ALERT_LEAD_MINUTES = Math.max(
  1,
  Math.round(DEFAULT_PRE_MEETING_LEAD_MS / 60_000),
);
export const MAX_PRE_MEETING_ALERT_LEAD_MINUTES = 120;

export function computeDefaultPinnedThemeId(activeThemeId: ThemeId): ThemeId {
  return activeThemeId === "remix" ? "baseline" : "remix";
}

export function sanitizeSecondaryTimeZones(
  zones: readonly string[],
  primaryTimeZone?: string,
): string[] {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  const trimmedPrimary = primaryTimeZone?.trim() || "";
  if (trimmedPrimary) {
    seen.add(trimmedPrimary);
  }
  for (const entry of zones) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed) || !isValidIanaTimeZone(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    cleaned.push(trimmed);
    if (cleaned.length >= 4) {
      break;
    }
  }
  return cleaned;
}

export function clampPreMeetingAlertLeadMinutes(raw: number): number {
  if (!Number.isFinite(raw)) {
    return DEFAULT_PRE_MEETING_ALERT_LEAD_MINUTES;
  }
  return Math.max(0, Math.min(MAX_PRE_MEETING_ALERT_LEAD_MINUTES, Math.round(raw)));
}

function parseStoredAlertLeadMinutes(raw: string | null): number {
  if (raw === null || raw.trim() === "") {
    return DEFAULT_PRE_MEETING_ALERT_LEAD_MINUTES;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_PRE_MEETING_ALERT_LEAD_MINUTES;
  }
  return clampPreMeetingAlertLeadMinutes(parsed);
}

function parseRawVideoCallPreferences(rawJson: string | null): VideoCallPreferences {
  const memReader = {
    getItem(key: string): string | null {
      return key === VIDEO_CALL_PREFS_STORAGE_KEY ? rawJson : null;
    },
  };
  return loadVideoCallPreferences(memReader);
}

function clonePreferencesSnapshot(
  snap: MobilePreferencesSnapshot,
): MobilePreferencesSnapshot {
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

async function writePrefInTx(
  tx: SqliteExecutor,
  key: string,
  value: string,
  nowIso: string,
): Promise<void> {
  await tx.run(
    `INSERT INTO kv_prefs (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE
     SET value = excluded.value,
         updated_at = excluded.updated_at`,
    [key, value, nowIso],
  );
}

export interface MobilePreferencesSnapshot {
  readonly themeId: ThemeId;
  readonly pinnedThemeId: ThemeId;
  readonly viewMode: CalendarViewMode;
  readonly nDays: number;
  readonly timezoneGutterOpen: boolean;
  readonly secondaryTimeZones: readonly string[];
  readonly videoCallPreferences: VideoCallPreferences;
  readonly preMeetingAlertLeadMinutes: number;
}

/**
 * Durable SQLite `kv_prefs` preference store backed by `BootConfigStore` (`davecal-boot-v1.db`).
 * Owns a single hydrated snapshot, executes multi-key updates atomically inside `withTransaction`
 * (without mutex re-entrancy), serializes writes, and rolls back memory on SQLite write failure.
 */
export class MobilePreferencesStore {
  private snapshot: MobilePreferencesSnapshot;
  private confirmedSnapshot: MobilePreferencesSnapshot;
  private readonly listeners = new Set<(snapshot: MobilePreferencesSnapshot) => void>();
  private writeQueue: Promise<void> = Promise.resolve();
  private pendingWriteCount = 0;
  private lastUnobservedAdapterError: unknown = null;

  private constructor(
    private readonly bootStore: BootConfigStore,
    initialSnapshot: MobilePreferencesSnapshot,
  ) {
    this.snapshot = clonePreferencesSnapshot(initialSnapshot);
    this.confirmedSnapshot = clonePreferencesSnapshot(initialSnapshot);
  }

  static async open(bootStore: BootConfigStore): Promise<MobilePreferencesStore> {
    const [
      rawTheme,
      rawPinnedTheme,
      viewPrefs,
      rawVideoPrefs,
      rawAlertLead,
    ] = await Promise.all([
      bootStore.getPref(PREF_KEY_THEME_ID),
      bootStore.getPref(PREF_KEY_PINNED_THEME_ID),
      bootStore.getViewPreferences(),
      bootStore.getPref(PREF_KEY_VIDEO_CALL_PREFS),
      bootStore.getPref(PREF_KEY_ALERT_LEAD_MINUTES),
    ]);

    const themeId = getNativeThemeEdition(
      isValidThemeId(rawTheme) ? rawTheme : DEFAULT_MOBILE_THEME_ID,
    ).id;
    const pinnedThemeId = isValidThemeId(rawPinnedTheme)
      ? getNativeThemeEdition(rawPinnedTheme).id
      : computeDefaultPinnedThemeId(themeId);
    const videoCallPreferences = parseRawVideoCallPreferences(rawVideoPrefs);
    const preMeetingAlertLeadMinutes = parseStoredAlertLeadMinutes(rawAlertLead);

    return new MobilePreferencesStore(bootStore, {
      themeId,
      pinnedThemeId,
      viewMode: viewPrefs.viewMode,
      nDays: viewPrefs.nDays,
      timezoneGutterOpen: viewPrefs.timezoneGutterOpen,
      secondaryTimeZones: [...viewPrefs.secondaryTimeZones],
      videoCallPreferences,
      preMeetingAlertLeadMinutes,
    });
  }

  getSnapshot(): MobilePreferencesSnapshot {
    return this.snapshot;
  }

  getDisplayTimeZones(primaryTimeZone: string): string[] {
    return normalizeTimeZones(
      [primaryTimeZone, ...this.snapshot.secondaryTimeZones],
      primaryTimeZone,
    );
  }

  getPreMeetingAlertLeadMs(): number {
    return this.snapshot.preMeetingAlertLeadMinutes * 60_000;
  }

  subscribe(listener: (snapshot: MobilePreferencesSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const current = this.snapshot;
    for (const listener of this.listeners) {
      listener(current);
    }
  }

  private enqueueAtomicMutation<T>(params: {
    optimisticPatch: Partial<MobilePreferencesSnapshot>;
    persistInTx: (tx: SqliteExecutor, nowIso: string) => Promise<void>;
    selectResult: (snap: MobilePreferencesSnapshot) => T;
    trackUnobservedError?: boolean;
  }): Promise<T> {
    this.snapshot = clonePreferencesSnapshot({
      ...this.snapshot,
      ...params.optimisticPatch,
    });
    this.emit();

    this.pendingWriteCount += 1;
    const run = this.writeQueue
      .catch(() => {
        // Recover queue chain so a previous failed write never blocks future writes.
      })
      .then(async () => {
        const nowIso = new Date().toISOString();
        const candidateConfirmed = clonePreferencesSnapshot({
          ...this.confirmedSnapshot,
          ...params.optimisticPatch,
        });
        try {
          await this.bootStore.driver.withTransaction(async (tx) => {
            await params.persistInTx(tx, nowIso);
          });
          this.confirmedSnapshot = candidateConfirmed;
          if (this.pendingWriteCount === 1) {
            this.snapshot = clonePreferencesSnapshot(this.confirmedSnapshot);
            this.emit();
          }
          return params.selectResult(this.confirmedSnapshot);
        } catch (err) {
          if (this.pendingWriteCount === 1) {
            this.snapshot = clonePreferencesSnapshot(this.confirmedSnapshot);
            this.emit();
          }
          if (params.trackUnobservedError) {
            this.lastUnobservedAdapterError = err;
          }
          throw err;
        } finally {
          this.pendingWriteCount = Math.max(0, this.pendingWriteCount - 1);
        }
      });

    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Synchronous `KeyValueStorageLike` bridge for `loadVideoCallPreferences(adapter)`
   * and `saveVideoCallPreferences(prefs, adapter)`, backed by the serialized SQLite queue.
   * Call `await flush()` to await completion and surface any background SQLite error.
   */
  createVideoPrefsStorageAdapter(): KeyValueStorageLike {
    return {
      getItem: (key: string): string | null => {
        if (key !== VIDEO_CALL_PREFS_STORAGE_KEY) {
          return null;
        }
        return JSON.stringify(this.snapshot.videoCallPreferences);
      },
      setItem: (key: string, value: string): void => {
        if (key !== VIDEO_CALL_PREFS_STORAGE_KEY) {
          return;
        }
        const normalized = parseRawVideoCallPreferences(value);
        const serialized = JSON.stringify(normalized);
        void this.enqueueAtomicMutation({
          optimisticPatch: { videoCallPreferences: normalized },
          persistInTx: async (tx, nowIso) => {
            await writePrefInTx(tx, PREF_KEY_VIDEO_CALL_PREFS, serialized, nowIso);
          },
          selectResult: (s) => s.videoCallPreferences,
          trackUnobservedError: true,
        }).catch(() => {
          // Recorded in `lastUnobservedAdapterError` so `await flush()` surfaces it cleanly.
        });
      },
    };
  }

  async flush(): Promise<void> {
    await this.writeQueue;
    if (this.lastUnobservedAdapterError !== null) {
      const err = this.lastUnobservedAdapterError;
      this.lastUnobservedAdapterError = null;
      throw err;
    }
  }

  async commitTheme(
    rawThemeId: ThemeId,
  ): Promise<{ themeId: ThemeId; pinnedThemeId: ThemeId }> {
    const nextThemeId = getNativeThemeEdition(rawThemeId).id;
    const prevThemeId = this.snapshot.themeId;
    const nextPinnedId =
      this.snapshot.pinnedThemeId === nextThemeId && prevThemeId !== nextThemeId
        ? prevThemeId
        : this.snapshot.pinnedThemeId;

    return this.enqueueAtomicMutation({
      optimisticPatch: {
        themeId: nextThemeId,
        pinnedThemeId: nextPinnedId,
      },
      persistInTx: async (tx, nowIso) => {
        await writePrefInTx(tx, PREF_KEY_THEME_ID, nextThemeId, nowIso);
        await writePrefInTx(tx, PREF_KEY_PINNED_THEME_ID, nextPinnedId, nowIso);
      },
      selectResult: (s) => ({
        themeId: s.themeId,
        pinnedThemeId: s.pinnedThemeId,
      }),
    });
  }

  async setPinnedTheme(rawThemeId: ThemeId): Promise<ThemeId> {
    const nextPinnedId = getNativeThemeEdition(rawThemeId).id;
    return this.enqueueAtomicMutation({
      optimisticPatch: { pinnedThemeId: nextPinnedId },
      persistInTx: async (tx, nowIso) => {
        await writePrefInTx(tx, PREF_KEY_PINNED_THEME_ID, nextPinnedId, nowIso);
      },
      selectResult: (s) => s.pinnedThemeId,
    });
  }

  async swapPinnedTheme(): Promise<{ themeId: ThemeId; pinnedThemeId: ThemeId }> {
    const prevActive = this.snapshot.themeId;
    const nextActive =
      this.snapshot.pinnedThemeId !== prevActive
        ? this.snapshot.pinnedThemeId
        : computeDefaultPinnedThemeId(prevActive);
    const nextPinned = prevActive;

    return this.enqueueAtomicMutation({
      optimisticPatch: {
        themeId: nextActive,
        pinnedThemeId: nextPinned,
      },
      persistInTx: async (tx, nowIso) => {
        await writePrefInTx(tx, PREF_KEY_THEME_ID, nextActive, nowIso);
        await writePrefInTx(tx, PREF_KEY_PINNED_THEME_ID, nextPinned, nowIso);
      },
      selectResult: (s) => ({
        themeId: s.themeId,
        pinnedThemeId: s.pinnedThemeId,
      }),
    });
  }

  async setViewModePreferences(params: {
    viewMode: CalendarViewMode;
    nDays: number;
  }): Promise<{ viewMode: CalendarViewMode; nDays: number }> {
    const safeMode = isValidCalendarViewMode(params.viewMode)
      ? params.viewMode
      : DEFAULT_MOBILE_VIEW_MODE;
    const safeNDays = Number.isFinite(params.nDays)
      ? clampNDays(params.nDays)
      : DEFAULT_MOBILE_NDAYS;

    return this.enqueueAtomicMutation({
      optimisticPatch: {
        viewMode: safeMode,
        nDays: safeNDays,
      },
      persistInTx: async (tx, nowIso) => {
        await writePrefInTx(tx, PREF_KEY_VIEW_MODE, safeMode, nowIso);
        await writePrefInTx(tx, PREF_KEY_VIEW_NDAYS, String(safeNDays), nowIso);
      },
      selectResult: (s) => ({
        viewMode: s.viewMode,
        nDays: s.nDays,
      }),
    });
  }

  async setTimezonePreferences(params: {
    timezoneGutterOpen: boolean;
    secondaryTimeZones: readonly string[];
    primaryTimeZone?: string;
  }): Promise<{ timezoneGutterOpen: boolean; secondaryTimeZones: string[] }> {
    const cleaned = sanitizeSecondaryTimeZones(
      params.secondaryTimeZones,
      params.primaryTimeZone,
    );
    const open = Boolean(params.timezoneGutterOpen);

    return this.enqueueAtomicMutation({
      optimisticPatch: {
        timezoneGutterOpen: open,
        secondaryTimeZones: cleaned,
      },
      persistInTx: async (tx, nowIso) => {
        await writePrefInTx(tx, PREF_KEY_TZ_GUTTER_OPEN, open ? "1" : "0", nowIso);
        await writePrefInTx(
          tx,
          PREF_KEY_SECONDARY_TIMEZONES,
          JSON.stringify(cleaned),
          nowIso,
        );
      },
      selectResult: (s) => ({
        timezoneGutterOpen: s.timezoneGutterOpen,
        secondaryTimeZones: [...s.secondaryTimeZones],
      }),
    });
  }

  async setDisplayTimeZones(
    displayZones: readonly string[],
    primaryTimeZone: string,
    options?: { timezoneGutterOpen?: boolean },
  ): Promise<string[]> {
    const normalized = normalizeTimeZones(displayZones, primaryTimeZone);
    const secondaries = normalized.filter((tz) => tz !== primaryTimeZone).slice(0, 4);
    const open = options?.timezoneGutterOpen ?? this.snapshot.timezoneGutterOpen;
    await this.setTimezonePreferences({
      timezoneGutterOpen: open,
      secondaryTimeZones: secondaries,
      primaryTimeZone,
    });
    return normalizeTimeZones([primaryTimeZone, ...secondaries], primaryTimeZone);
  }

  async setVideoCallPreferences(
    prefs: VideoCallPreferences,
  ): Promise<VideoCallPreferences> {
    const normalized = parseRawVideoCallPreferences(JSON.stringify(prefs));
    const serialized = JSON.stringify(normalized);

    return this.enqueueAtomicMutation({
      optimisticPatch: { videoCallPreferences: normalized },
      persistInTx: async (tx, nowIso) => {
        await writePrefInTx(tx, PREF_KEY_VIDEO_CALL_PREFS, serialized, nowIso);
      },
      selectResult: (s) => s.videoCallPreferences,
    });
  }

  async setAutoVideoCallPolicy(
    policy: AutoVideoCallPolicy,
  ): Promise<VideoCallPreferences> {
    return this.setVideoCallPreferences({
      ...this.snapshot.videoCallPreferences,
      autoAddPolicy: policy,
    });
  }

  async setPreferredVideoProvider(
    preferredProvider: string,
  ): Promise<VideoCallPreferences> {
    return this.setVideoCallPreferences({
      ...this.snapshot.videoCallPreferences,
      preferredProvider,
    });
  }

  async upsertVideoPreset(input: {
    url: string;
    label?: string;
    makePreferred?: boolean;
  }): Promise<
    | { ok: true; prefs: VideoCallPreferences; preset: VideoCallPreset }
    | { ok: false; error: string }
  > {
    const res = upsertVideoCallPreset(this.snapshot.videoCallPreferences, input);
    if (!res.ok) {
      return res;
    }
    const saved = await this.setVideoCallPreferences(res.prefs);
    return {
      ok: true,
      prefs: saved,
      preset: res.preset,
    };
  }

  async removeVideoPreset(presetId: string): Promise<VideoCallPreferences> {
    const nextPrefs = removeVideoCallPreset(
      this.snapshot.videoCallPreferences,
      presetId,
    );
    return this.setVideoCallPreferences(nextPrefs);
  }

  async setPreMeetingAlertLeadMinutes(minutes: number): Promise<number> {
    const clamped = clampPreMeetingAlertLeadMinutes(minutes);
    return this.enqueueAtomicMutation({
      optimisticPatch: { preMeetingAlertLeadMinutes: clamped },
      persistInTx: async (tx, nowIso) => {
        await writePrefInTx(
          tx,
          PREF_KEY_ALERT_LEAD_MINUTES,
          String(clamped),
          nowIso,
        );
      },
      selectResult: (s) => s.preMeetingAlertLeadMinutes,
    });
  }
}

export { DEFAULT_VIDEO_CALL_PREFERENCES };
