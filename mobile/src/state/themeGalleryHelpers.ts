import {
  GALLERY_NATIVE_THEME_EDITIONS,
  getNativeThemeEdition,
  type NativeThemeEdition,
  type ThemeId,
} from "../theme/nativeTheme";

/**
 * Pure, DOM-free gallery navigation stepper shared between ThemeGallerySheet and hardware keyboard.
 */
export function stepMobileGalleryIndex(
  currentIndex: number,
  key: string,
  total: number = GALLERY_NATIVE_THEME_EDITIONS.length,
  columns = 2,
): number | null {
  if (total <= 0) return null;
  const clamped = Math.max(0, Math.min(total - 1, currentIndex));
  if (key === "ArrowRight") {
    return (clamped + 1) % total;
  }
  if (key === "ArrowLeft") {
    return (clamped - 1 + total) % total;
  }
  if (key === "ArrowDown") {
    const next = clamped + columns;
    return next < total ? next : clamped % columns;
  }
  if (key === "ArrowUp") {
    const prev = clamped - columns;
    if (prev >= 0) return prev;
    const col = clamped % columns;
    const lastRowStart = Math.floor((total - 1) / columns) * columns;
    const candidate = lastRowStart + col;
    return candidate < total ? candidate : Math.max(0, candidate - columns);
  }
  return null;
}

export function resolveEffectiveMobileTheme(params: {
  committedThemeId: ThemeId;
  previewThemeId: ThemeId | null;
}): NativeThemeEdition {
  return getNativeThemeEdition(params.previewThemeId ?? params.committedThemeId);
}

export function stepPreviewedThemeId(params: {
  committedThemeId: ThemeId;
  previewThemeId: ThemeId | null;
  key: string;
  columns?: number;
}): ThemeId | null {
  const activeId = params.previewThemeId ?? params.committedThemeId;
  const curIdx = GALLERY_NATIVE_THEME_EDITIONS.findIndex((e) => e.id === activeId);
  const safeIdx = curIdx >= 0 ? curIdx : 0;
  const nextIdx = stepMobileGalleryIndex(
    safeIdx,
    params.key,
    GALLERY_NATIVE_THEME_EDITIONS.length,
    params.columns ?? 2,
  );
  if (nextIdx === null) return null;
  return GALLERY_NATIVE_THEME_EDITIONS[nextIdx]?.id ?? null;
}
