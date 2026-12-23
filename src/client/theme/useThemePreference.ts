"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  getVariantSpec,
  isValidThemeId,
  PINNED_THEME_STORAGE_KEY,
  resolveThemeId,
  THEME_STORAGE_KEY,
  type ThemeId,
  type VariantSpec,
} from "./variants";

export interface ThemePreferenceSnapshot {
  committedId: ThemeId;
  pinnedId: ThemeId;
  previewId: ThemeId | null;
  activeId: ThemeId;
  isHydrated: boolean;
}

const SERVER_SNAPSHOT: ThemePreferenceSnapshot = Object.freeze({
  committedId: "baseline",
  pinnedId: "remix",
  previewId: null,
  activeId: "baseline",
  isHydrated: false,
});

interface MutableThemeStoreState {
  initialized: boolean;
  committedId: ThemeId;
  pinnedId: ThemeId;
  previewId: ThemeId | null;
  cachedClientSnapshot: ThemePreferenceSnapshot;
}

const listeners = new Set<() => void>();

const state: MutableThemeStoreState = {
  initialized: false,
  committedId: "baseline",
  pinnedId: "remix",
  previewId: null,
  cachedClientSnapshot: {
    committedId: "baseline",
    pinnedId: "remix",
    previewId: null,
    activeId: "baseline",
    isHydrated: true,
  },
};

function readStoredTheme(key: string): ThemeId | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key);
    return isValidThemeId(raw) ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredTheme(key: string, value: ThemeId): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Proceed cleanly when WebStorage is unavailable or quota-limited.
  }
}

function readDesktopInitialTheme(): ThemeId | null {
  if (typeof window === "undefined") return null;
  try {
    const desktop = (
      window as unknown as {
        davecalDesktop?: { getInitialThemeId?: () => unknown };
      }
    ).davecalDesktop;
    const raw = desktop?.getInitialThemeId?.();
    return isValidThemeId(raw) ? raw : null;
  } catch {
    return null;
  }
}

let lastNotifiedDesktopThemeId: ThemeId | null = null;

function notifyDesktopThemeCommitted(themeId: ThemeId): void {
  if (typeof window === "undefined") return;
  if (lastNotifiedDesktopThemeId === themeId) return;
  try {
    const desktop = (
      window as unknown as {
        davecalDesktop?: { setTheme?: (id: string) => void };
      }
    ).davecalDesktop;
    if (typeof desktop?.setTheme === "function") {
      lastNotifiedDesktopThemeId = themeId;
      desktop.setTheme(themeId);
    }
  } catch {
    // Ignore bridge failures in standalone web tabs.
  }
}

export function applyThemeToDocumentRoot(themeId: ThemeId): void {
  if (typeof document === "undefined") return;
  const spec = getVariantSpec(themeId);
  const root = document.documentElement;
  root.setAttribute("data-davecal-theme", spec.id);
  root.classList.toggle("dark", !spec.isLightCanvas);
}

function rebuildCachedSnapshot(): void {
  const activeId = state.previewId ?? state.committedId;
  const prev = state.cachedClientSnapshot;
  if (
    prev.committedId === state.committedId &&
    prev.pinnedId === state.pinnedId &&
    prev.previewId === state.previewId &&
    prev.activeId === activeId &&
    prev.isHydrated === true
  ) {
    return;
  }
  state.cachedClientSnapshot = Object.freeze({
    committedId: state.committedId,
    pinnedId: state.pinnedId,
    previewId: state.previewId,
    activeId,
    isHydrated: true,
  });
}

function emitChange(): void {
  rebuildCachedSnapshot();
  for (const listener of listeners) {
    listener();
  }
}

function computeDefaultPinnedForCommitted(committed: ThemeId): ThemeId {
  return committed === "remix" ? "baseline" : "remix";
}

function reconcileStoredPreferences(options?: {
  useDomFallback?: boolean;
  emitIfChanged?: boolean;
}): void {
  if (typeof window === "undefined") return;
  const domAttr =
    options?.useDomFallback && typeof document !== "undefined"
      ? document.documentElement.getAttribute("data-davecal-theme")
      : null;
  const storedCommitted = readStoredTheme(THEME_STORAGE_KEY);
  const desktopInitial = !storedCommitted ? readDesktopInitialTheme() : null;

  const nextCommitted: ThemeId =
    storedCommitted ??
    desktopInitial ??
    (isValidThemeId(domAttr) ? domAttr : "baseline");

  if (!storedCommitted && desktopInitial) {
    writeStoredTheme(THEME_STORAGE_KEY, desktopInitial);
  }

  const storedPinned = readStoredTheme(PINNED_THEME_STORAGE_KEY);
  const nextPinned: ThemeId =
    storedPinned ?? computeDefaultPinnedForCommitted(nextCommitted);

  const changed =
    state.committedId !== nextCommitted || state.pinnedId !== nextPinned;
  state.committedId = nextCommitted;
  state.pinnedId = nextPinned;
  rebuildCachedSnapshot();

  // Preserve any active gallery preview on screen until applied or cancelled.
  if (state.previewId === null) {
    applyThemeToDocumentRoot(nextCommitted);
  }
  if (changed && options?.emitIfChanged) {
    emitChange();
  }
}

function ensureClientInitialized(): void {
  if (state.initialized || typeof window === "undefined") return;
  state.initialized = true;
  state.previewId = null;
  reconcileStoredPreferences({ useDomFallback: true, emitIfChanged: false });
}

export function subscribeThemePreference(listener: () => void): () => void {
  ensureClientInitialized();
  if (listeners.size === 0) {
    // Refresh stored selections when the first subscriber attaches or re-attaches.
    reconcileStoredPreferences({ useDomFallback: false, emitIfChanged: false });
  }
  listeners.add(listener);

  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === THEME_STORAGE_KEY ||
      event.key === PINNED_THEME_STORAGE_KEY
    ) {
      reconcileStoredPreferences({ useDomFallback: false, emitIfChanged: true });
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }

  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function getThemePreferenceSnapshot(): ThemePreferenceSnapshot {
  ensureClientInitialized();
  return state.cachedClientSnapshot;
}

function getServerSnapshot(): ThemePreferenceSnapshot {
  return SERVER_SNAPSHOT;
}

export function previewThemePreference(themeId: ThemeId | null): void {
  ensureClientInitialized();
  const nextPreview = themeId && isValidThemeId(themeId) ? themeId : null;
  if (state.previewId === nextPreview) return;
  state.previewId = nextPreview;
  applyThemeToDocumentRoot(nextPreview ?? state.committedId);
  emitChange();
}

export function cancelThemePreview(): void {
  ensureClientInitialized();
  if (state.previewId === null) return;
  state.previewId = null;
  applyThemeToDocumentRoot(state.committedId);
  emitChange();
}

/**
 * Synchronously persists the committed theme ID to localStorage, updates the root DOM attribute,
 * notifies Electron main IPC, and clears any active preview — strictly BEFORE callers close
 * ThemeGalleryModal or release idle auto-reload guards.
 */
export function commitThemePreference(rawThemeId: unknown): ThemeId {
  ensureClientInitialized();
  const nextId = resolveThemeId(rawThemeId);
  const previousCommitted = state.committedId;
  state.committedId = nextId;
  state.previewId = null;
  if (state.pinnedId === nextId && previousCommitted !== nextId) {
    state.pinnedId = previousCommitted;
    writeStoredTheme(PINNED_THEME_STORAGE_KEY, state.pinnedId);
  }
  writeStoredTheme(THEME_STORAGE_KEY, nextId);
  applyThemeToDocumentRoot(nextId);
  notifyDesktopThemeCommitted(nextId);
  emitChange();
  return nextId;
}

export function setPinnedThemePreference(rawThemeId: unknown): ThemeId {
  ensureClientInitialized();
  const nextPin = resolveThemeId(rawThemeId);
  if (state.pinnedId !== nextPin) {
    state.pinnedId = nextPin;
    writeStoredTheme(PINNED_THEME_STORAGE_KEY, nextPin);
    emitChange();
  }
  return nextPin;
}

export function swapPinnedThemePreference(): { nextActive: ThemeId; nextPinned: ThemeId } {
  ensureClientInitialized();
  const prevCommitted = state.committedId;
  const target =
    state.pinnedId !== prevCommitted
      ? state.pinnedId
      : prevCommitted === "remix"
        ? "baseline"
        : "remix";
  state.committedId = target;
  state.pinnedId = prevCommitted;
  state.previewId = null;
  writeStoredTheme(THEME_STORAGE_KEY, target);
  writeStoredTheme(PINNED_THEME_STORAGE_KEY, prevCommitted);
  applyThemeToDocumentRoot(target);
  notifyDesktopThemeCommitted(target);
  emitChange();
  return { nextActive: target, nextPinned: prevCommitted };
}

/** Test-only reset for isolated unit tests */
export function resetThemePreferenceStoreForTests(): void {
  lastNotifiedDesktopThemeId = null;
  state.initialized = false;
  state.committedId = "baseline";
  state.pinnedId = "remix";
  state.previewId = null;
  state.cachedClientSnapshot = {
    committedId: "baseline",
    pinnedId: "remix",
    previewId: null,
    activeId: "baseline",
    isHydrated: true,
  };
}

export interface UseThemePreferenceResult extends ThemePreferenceSnapshot {
  activeSpec: VariantSpec;
  committedSpec: VariantSpec;
  pinnedSpec: VariantSpec;
  setPreviewTheme: (themeId: ThemeId | null) => void;
  cancelPreview: () => void;
  commitTheme: (themeId: ThemeId) => ThemeId;
  pinTheme: (themeId: ThemeId) => ThemeId;
  swapPinnedTheme: () => { nextActive: ThemeId; nextPinned: ThemeId };
}

export function useThemePreference(): UseThemePreferenceResult {
  const snapshot = useSyncExternalStore(
    subscribeThemePreference,
    getThemePreferenceSnapshot,
    getServerSnapshot,
  );

  // Sync desktop bridge once after client hydration so Electron's disk preference matches
  // even when the user previously chose a theme in an earlier session.
  useEffect(() => {
    if (!snapshot.isHydrated) return;
    notifyDesktopThemeCommitted(snapshot.committedId);
  }, [snapshot.committedId, snapshot.isHydrated]);

  const setPreviewTheme = useCallback((id: ThemeId | null) => {
    previewThemePreference(id);
  }, []);

  const cancelPreview = useCallback(() => {
    cancelThemePreview();
  }, []);

  const commitTheme = useCallback((id: ThemeId) => {
    return commitThemePreference(id);
  }, []);

  const pinTheme = useCallback((id: ThemeId) => {
    return setPinnedThemePreference(id);
  }, []);

  const swapPinnedTheme = useCallback(() => {
    return swapPinnedThemePreference();
  }, []);

  return {
    ...snapshot,
    activeSpec: getVariantSpec(snapshot.activeId),
    committedSpec: getVariantSpec(snapshot.committedId),
    pinnedSpec: getVariantSpec(snapshot.pinnedId),
    setPreviewTheme,
    cancelPreview,
    commitTheme,
    pinTheme,
    swapPinnedTheme,
  };
}
