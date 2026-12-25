import type { VideoCallMode } from "../../types/calendar";
import {
  detectConferenceProvider,
  normalizeHttpsConferenceUrl,
  type ConferenceProvider,
} from "../layout/safeLinks";

export const VIDEO_CALL_PREFS_STORAGE_KEY = "davecal:video-call-prefs:v1";
export const MAX_CONFERENCE_URL_LENGTH = 1024;

export type AutoVideoCallPolicy = "guests" | "always" | "manual";

export interface VideoCallPreset {
  id: string;
  label: string;
  url: string;
  provider: ConferenceProvider;
}

export interface VideoCallPreferences {
  autoAddPolicy: AutoVideoCallPolicy;
  /** `"google_meet"` or `"preset:<presetId>"` */
  preferredProvider: string;
  presets: VideoCallPreset[];
}

export type QuickCreateVideoSelection =
  | { mode: "none" }
  | { mode: "google_meet" }
  | { mode: "custom_url"; url: string; label?: string };

export const DEFAULT_VIDEO_CALL_PREFERENCES: VideoCallPreferences = {
  autoAddPolicy: "guests",
  preferredProvider: "google_meet",
  presets: [],
};

export function shortConferenceProviderName(provider: ConferenceProvider): string {
  switch (provider) {
    case "Google Meet":
      return "Meet";
    case "Microsoft Teams":
      return "Teams";
    case "Amazon Chime":
      return "Chime";
    case "Jitsi Meet":
      return "Jitsi";
    case "Cal.com Video":
      return "Cal.com";
    case "Slack Huddle":
      return "Huddle";
    case "Video Call":
      return "Video";
    default:
      return provider;
  }
}

export function isGoogleMeetConferenceUrl(url: string | null | undefined): boolean {
  const normalized = normalizeHttpsConferenceUrl(url);
  if (!normalized) return false;
  return detectConferenceProvider(normalized) === "Google Meet";
}

function sanitizePresets(raw: unknown): VideoCallPreset[] {
  if (!Array.isArray(raw)) return [];
  const out: VideoCallPreset[] = [];
  const seenUrls = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const normalizedUrl = normalizeHttpsConferenceUrl(
      typeof rec.url === "string" ? rec.url : null,
    );
    if (
      !normalizedUrl ||
      normalizedUrl.length > MAX_CONFERENCE_URL_LENGTH ||
      seenUrls.has(normalizedUrl)
    ) {
      continue;
    }
    seenUrls.add(normalizedUrl);
    const provider = detectConferenceProvider(normalizedUrl);
    const rawId = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : "";
    const id = rawId || `preset-${out.length + 1}`;
    const rawLabel =
      typeof rec.label === "string" && rec.label.trim()
        ? rec.label.trim().slice(0, 48)
        : provider === "Video Call"
          ? "Personal Room"
          : `${provider} Room`;
    out.push({
      id,
      label: rawLabel,
      url: normalizedUrl,
      provider,
    });
    if (out.length >= 10) break;
  }
  return out;
}

export interface KeyValueStorageReader {
  getItem(key: string): string | null;
}

export interface KeyValueStorageWriter {
  setItem(key: string, value: string): void;
}

export interface KeyValueStorageLike extends KeyValueStorageReader, KeyValueStorageWriter {}

export function createSyncKeyValueStorageAdapter(syncStore: {
  getItemSync(key: string): string | null;
  setItemSync(key: string, value: string): void;
}): KeyValueStorageLike {
  return {
    getItem(key: string): string | null {
      return syncStore.getItemSync(key);
    },
    setItem(key: string, value: string): void {
      syncStore.setItemSync(key, value);
    },
  };
}

function resolveDefaultLocalStorage(): KeyValueStorageLike | null {
  try {
    const globals = globalThis as unknown as {
      window?: { localStorage?: Partial<KeyValueStorageLike> };
      localStorage?: Partial<KeyValueStorageLike>;
    };
    const candidate = globals.window?.localStorage ?? globals.localStorage;
    if (
      candidate &&
      typeof candidate.getItem === "function" &&
      typeof candidate.setItem === "function"
    ) {
      return candidate as KeyValueStorageLike;
    }
  } catch {
    // Ignore restricted storage access.
  }
  return null;
}

export function loadVideoCallPreferences(
  storage?: KeyValueStorageReader | null,
): VideoCallPreferences {
  const targetStorage =
    storage !== undefined ? storage : resolveDefaultLocalStorage();

  if (!targetStorage) {
    return { ...DEFAULT_VIDEO_CALL_PREFERENCES };
  }

  try {
    const raw = targetStorage.getItem(VIDEO_CALL_PREFS_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_VIDEO_CALL_PREFERENCES };
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const policy: AutoVideoCallPolicy =
      parsed.autoAddPolicy === "always" ||
      parsed.autoAddPolicy === "manual" ||
      parsed.autoAddPolicy === "guests"
        ? parsed.autoAddPolicy
        : "guests";
    const presets = sanitizePresets(parsed.presets);
    const rawPref =
      typeof parsed.preferredProvider === "string" ? parsed.preferredProvider : "google_meet";
    const preferredProvider =
      rawPref.startsWith("preset:") &&
      presets.some((p) => `preset:${p.id}` === rawPref)
        ? rawPref
        : "google_meet";
    return {
      autoAddPolicy: policy,
      preferredProvider,
      presets,
    };
  } catch {
    return { ...DEFAULT_VIDEO_CALL_PREFERENCES };
  }
}

export function saveVideoCallPreferences(
  prefs: VideoCallPreferences,
  storage?: KeyValueStorageWriter | null,
): void {
  const targetStorage =
    storage !== undefined ? storage : resolveDefaultLocalStorage();

  if (!targetStorage) return;
  try {
    targetStorage.setItem(VIDEO_CALL_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore quota or restricted storage errors.
  }
}

export function upsertVideoCallPreset(
  prefs: VideoCallPreferences,
  input: { url: string; label?: string; makePreferred?: boolean },
): { ok: true; prefs: VideoCallPreferences; preset: VideoCallPreset } | { ok: false; error: string } {
  const normalizedUrl = normalizeHttpsConferenceUrl(input.url);
  if (!normalizedUrl) {
    return { ok: false, error: "Enter a valid https:// video call link" };
  }
  if (normalizedUrl.length > MAX_CONFERENCE_URL_LENGTH) {
    return {
      ok: false,
      error: "Custom video call link exceeds Google Calendar's 1,024-character limit",
    };
  }
  const provider = detectConferenceProvider(normalizedUrl);
  const existingIdx = prefs.presets.findIndex((p) => p.url === normalizedUrl);
  const fallbackLabel =
    provider === "Video Call" ? "Custom Video Room" : `${provider} Room`;
  const cleanLabel = input.label?.trim().slice(0, 48) || fallbackLabel;

  if (existingIdx !== -1) {
    const updatedPreset: VideoCallPreset = {
      ...prefs.presets[existingIdx],
      label: input.label?.trim() ? cleanLabel : prefs.presets[existingIdx].label,
      provider,
    };
    const nextPresets = prefs.presets.map((p, idx) =>
      idx === existingIdx ? updatedPreset : p,
    );
    return {
      ok: true,
      preset: updatedPreset,
      prefs: {
        ...prefs,
        presets: nextPresets,
        preferredProvider: input.makePreferred
          ? `preset:${updatedPreset.id}`
          : prefs.preferredProvider,
      },
    };
  }

  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const id =
    cryptoObj && typeof cryptoObj.randomUUID === "function"
      ? cryptoObj.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const preset: VideoCallPreset = {
    id,
    label: cleanLabel,
    url: normalizedUrl,
    provider,
  };
  const nextPresets = [...prefs.presets, preset].slice(-10);
  const candidatePreferred = input.makePreferred
    ? `preset:${preset.id}`
    : prefs.preferredProvider;
  const effectivePreferred =
    candidatePreferred.startsWith("preset:") &&
    !nextPresets.some((p) => `preset:${p.id}` === candidatePreferred)
      ? "google_meet"
      : candidatePreferred;
  return {
    ok: true,
    preset,
    prefs: {
      ...prefs,
      presets: nextPresets,
      preferredProvider: effectivePreferred,
    },
  };
}

export function removeVideoCallPreset(
  prefs: VideoCallPreferences,
  presetId: string,
): VideoCallPreferences {
  const nextPresets = prefs.presets.filter((p) => p.id !== presetId);
  const nextPreferred =
    prefs.preferredProvider === `preset:${presetId}`
      ? "google_meet"
      : prefs.preferredProvider;
  return {
    ...prefs,
    presets: nextPresets,
    preferredProvider: nextPreferred,
  };
}

export function resolvePreferredVideoSelection(
  prefs: VideoCallPreferences,
): Exclude<QuickCreateVideoSelection, { mode: "none" }> {
  if (prefs.preferredProvider.startsWith("preset:")) {
    const presetId = prefs.preferredProvider.slice("preset:".length);
    const found = prefs.presets.find((p) => p.id === presetId);
    if (found) {
      return {
        mode: "custom_url",
        url: found.url,
        label: found.label,
      };
    }
  }
  return { mode: "google_meet" };
}

export function resolveEffectiveQuickCreateVideo(params: {
  prefs: VideoCallPreferences;
  hasAttendees: boolean;
  inlineVideoCall:
    | { mode: "google_meet" }
    | { mode: "custom_url"; url: string }
    | null;
  manualOverride: QuickCreateVideoSelection | null;
  defaultCreateMeetLink?: boolean;
}): QuickCreateVideoSelection {
  if (params.manualOverride !== null) {
    return params.manualOverride;
  }
  if (params.inlineVideoCall) {
    if (params.inlineVideoCall.mode === "google_meet") {
      return { mode: "google_meet" };
    }
    return {
      mode: "custom_url",
      url: params.inlineVideoCall.url,
    };
  }
  if (params.defaultCreateMeetLink) {
    return { mode: "google_meet" };
  }
  if (params.prefs.autoAddPolicy === "always") {
    return resolvePreferredVideoSelection(params.prefs);
  }
  if (params.prefs.autoAddPolicy === "guests" && params.hasAttendees) {
    return resolvePreferredVideoSelection(params.prefs);
  }
  return { mode: "none" };
}

export function formatQuickCreateVideoPill(
  selection: QuickCreateVideoSelection,
  prefs: VideoCallPreferences,
): { active: boolean; label: string; providerLabel: string } {
  if (selection.mode === "google_meet") {
    return {
      active: true,
      label: "Meet ON",
      providerLabel: "Google Meet",
    };
  }
  if (selection.mode === "custom_url") {
    const provider = detectConferenceProvider(selection.url);
    const short = shortConferenceProviderName(provider);
    return {
      active: true,
      label: `${short} ON`,
      providerLabel: selection.label || provider,
    };
  }
  const preferred = resolvePreferredVideoSelection(prefs);
  if (preferred.mode === "custom_url") {
    const provider = detectConferenceProvider(preferred.url);
    const short = shortConferenceProviderName(provider);
    return {
      active: false,
      label: `+ ${short}`,
      providerLabel: preferred.label || provider,
    };
  }
  return {
    active: false,
    label: "+ Meet",
    providerLabel: "Google Meet",
  };
}
