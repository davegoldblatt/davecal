import {
  ALL_VARIANT_SPECS,
  CANONICAL_ACCOUNT_COLOR_PALETTE,
  computeRelativeLuminance,
  GALLERY_VARIANT_SPECS,
  getVariantSpec,
  isValidThemeId,
  parseHexRgb,
  resolveAccountChord,
  resolveAccountChordFromColorHex,
  resolveAccountIndicatorColors,
  resolveThemeId,
  rgbToHex,
  type AccountChordSpec,
  type AccountIndicatorColors,
  type CuffStyle,
  type HourBandSpec,
  type MonthDaySummaryStyle,
  type NowEndpointStyle,
  type SimpleSurfaceChord,
  type ThemeId,
  type VariantId,
  type VariantSpec,
} from "../../../electron/theme-catalog";

export {
  CANONICAL_ACCOUNT_COLOR_PALETTE,
  isValidThemeId,
  resolveThemeId,
  type AccountChordSpec,
  type AccountIndicatorColors,
  type CuffStyle,
  type HourBandSpec,
  type MonthDaySummaryStyle,
  type NowEndpointStyle,
  type SimpleSurfaceChord,
  type ThemeId,
  type VariantId,
  type VariantSpec,
};

export type NativeFontWeight =
  | "400"
  | "500"
  | "600"
  | "700"
  | "800"
  | "900";

export type NativeStatusBarStyle = "light" | "dark";

export type NativeIosFontFamily = "System" | "Georgia" | "Menlo";

export interface NativeWeekdayTypography {
  fontFamily: NativeIosFontFamily;
  fontSize: number;
  fontWeight: NativeFontWeight;
  letterSpacing: number;
  fontStyle: "normal" | "italic";
  textTransform: "uppercase" | "none";
}

export interface NativeTypographyTokens {
  bodyFontFamily: NativeIosFontFamily;
  dateHeaderFontFamily: NativeIosFontFamily;
  monoFontFamily: NativeIosFontFamily;
  stickyHeaderHeight: number;
  dayNumberFontSize: number;
  dayNumberFontWeight: NativeFontWeight;
  dayNumberLetterSpacing: number;
  weekday: NativeWeekdayTypography;
  use24HourLabels: boolean;
  todayHeaderStyle: VariantSpec["typography"]["todayHeaderStyle"];
}

export interface NativeShadowStyle {
  shadowColor: string;
  shadowOffset: { width: number; height: number };
  shadowOpacity: number;
  shadowRadius: number;
  elevation: number;
}

export interface NativeCuffSpec {
  style: CuffStyle;
  borderRadius: number;
  leadingBarWidth: number;
  hasSecondaryLining: boolean;
  secondaryLiningWidth: number;
  perimeterWidth: number;
  hasHardOffsetShadow: boolean;
}

export interface NativeHourBand {
  startHour: number;
  endHour: number;
  label: string;
  bg: string;
  gutterBg: string;
  gutterInk: string;
  gutterMuted: string;
  seamColor: string;
  subSeamColor: string;
  halftoneDot: string | null;
}

export interface NativeThemeEdition {
  id: VariantId;
  code: string;
  name: string;
  subtitle: string;
  inspiration: string;
  favoritePartTitle: string;
  favoritePartReason: string;
  recommended: boolean;
  isDefault: boolean;
  renderMode: VariantSpec["renderMode"];
  isLightCanvas: boolean;
  statusBarStyle: NativeStatusBarStyle;
  topSafeAreaBg: string;
  bottomSafeAreaBg: string;
  canvas: Omit<VariantSpec["canvas"], "hourBands">;
  palette: VariantSpec["palette"];
  typography: NativeTypographyTokens;
  cuff: NativeCuffSpec;
  seams: {
    seamColor: string;
    subSeamColor: string;
    columnBorderColor: string;
    showQuarterHourTicks: boolean;
    quarterTickColor: string;
  };
  currentTime: VariantSpec["currentTime"];
  availability: VariantSpec["availability"];
  tentativePattern: VariantSpec["texture"]["tentativePattern"];
  offMonthHalftone: boolean;
  cardShadow: NativeShadowStyle;
  hourBands: readonly NativeHourBand[];
  spec: VariantSpec;
}

export function mapCssFontStackToIosFamily(cssStack: string): NativeIosFontFamily {
  const lower = cssStack.toLowerCase();
  if (
    lower.includes("iowan") ||
    lower.includes("palatino") ||
    lower.includes("georgia") ||
    (lower.includes("serif") && !lower.includes("sans-serif"))
  ) {
    return "Georgia";
  }
  if (
    lower.includes("sf mono") ||
    lower.includes("menlo") ||
    lower.includes("jetbrains mono") ||
    lower.includes("monospace")
  ) {
    return "Menlo";
  }
  return "System";
}

export function mapNumericFontWeight(weight: number): NativeFontWeight {
  if (weight >= 900) return "900";
  if (weight >= 800) return "800";
  if (weight >= 700) return "700";
  if (weight >= 600) return "600";
  if (weight >= 500) return "500";
  return "400";
}

export function parseCssTrackingToPoints(tracking: string, fontSizePx: number): number {
  const trimmed = tracking.trim();
  if (!trimmed || trimmed === "0" || trimmed === "0em" || trimmed === "0px" || trimmed === "normal") {
    return 0;
  }
  const emMatch = /^(-?\d+(?:\.\d+)?)em$/i.exec(trimmed);
  if (emMatch) {
    const raw = Number.parseFloat(emMatch[1]) * fontSizePx;
    return Math.round(raw * 1000) / 1000;
  }
  const pxMatch = /^(-?\d+(?:\.\d+)?)px$/i.exec(trimmed);
  if (pxMatch) {
    return Number.parseFloat(pxMatch[1]);
  }
  return 0;
}

function parseWeekdayClassToNative(
  weekdayClass: string,
  dateHeaderFontFamily: NativeIosFontFamily,
): NativeWeekdayTypography {
  const fontSize = weekdayClass.includes("text-[10px]") ? 10 : 11;
  const fontWeight: NativeFontWeight = weekdayClass.includes("font-extrabold")
    ? "800"
    : weekdayClass.includes("font-bold")
      ? "700"
      : weekdayClass.includes("font-semibold")
        ? "600"
        : "500";
  const trackingEm = weekdayClass.includes("tracking-[0.14em]")
    ? 0.14
    : weekdayClass.includes("tracking-wide") && !weekdayClass.includes("tracking-wider")
      ? 0.025
      : 0.05;
  const letterSpacing = Math.round(trackingEm * fontSize * 1000) / 1000;
  const fontStyle = weekdayClass.includes("italic") ? "italic" : "normal";
  const textTransform = weekdayClass.includes("uppercase") ? "uppercase" : "none";

  return {
    fontFamily: dateHeaderFontFamily,
    fontSize,
    fontWeight,
    letterSpacing,
    fontStyle,
    textTransform,
  };
}

function resolveColorToOpaqueHex(color: string, backdropHex: string): string {
  const trimmed = color.trim();
  if (/^#[0-9A-Fa-f]{3}$|^#[0-9A-Fa-f]{6}$/.test(trimmed)) {
    const [r, g, b] = parseHexRgb(trimmed);
    return rgbToHex(r, g, b);
  }
  const rgbaMatch =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(\d*(?:\.\d+)?))?\s*\)$/i.exec(
      trimmed,
    );
  if (rgbaMatch) {
    const r = Number.parseInt(rgbaMatch[1], 10);
    const g = Number.parseInt(rgbaMatch[2], 10);
    const b = Number.parseInt(rgbaMatch[3], 10);
    const alpha = rgbaMatch[4] !== undefined ? Math.max(0, Math.min(1, Number.parseFloat(rgbaMatch[4]))) : 1;
    const [br, bg, bb] = /^#[0-9A-Fa-f]{3,6}$/.test(backdropHex.trim())
      ? parseHexRgb(backdropHex)
      : [11, 13, 18];
    return rgbToHex(
      Math.round(r * alpha + br * (1 - alpha)),
      Math.round(g * alpha + bg * (1 - alpha)),
      Math.round(b * alpha + bb * (1 - alpha)),
    );
  }
  return /^#[0-9A-Fa-f]{3,6}$/.test(backdropHex.trim()) ? backdropHex : "#0B0D12";
}

export function resolveStatusBarStyleForSurface(
  surfaceColor: string,
  fallbackBackdropHex: string,
): NativeStatusBarStyle {
  const opaqueHex = resolveColorToOpaqueHex(surfaceColor, fallbackBackdropHex);
  return computeRelativeLuminance(opaqueHex) < 0.28 ? "light" : "dark";
}

export function parseCssBoxShadowToNative(cssShadow: string): NativeShadowStyle {
  const trimmed = cssShadow.trim();
  if (!trimmed || trimmed === "none") {
    return {
      shadowColor: "#000000",
      shadowOffset: { width: 0, height: 0 },
      shadowOpacity: 0,
      shadowRadius: 0,
      elevation: 0,
    };
  }

  // Match `<offsetX> <offsetY> <blur> [spread] <color>`
  const shadowMatch =
    /^(-?\d+(?:\.\d+)?)(?:px)?\s+(-?\d+(?:\.\d+)?)(?:px)?\s+(\d+(?:\.\d+)?)(?:px)?(?:\s+-?\d+(?:\.\d+)?(?:px)?)?\s+(.+)$/i.exec(
      trimmed,
    );
  if (!shadowMatch) {
    return {
      shadowColor: "#000000",
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: 0.16,
      shadowRadius: 2,
      elevation: 2,
    };
  }

  const width = Number.parseFloat(shadowMatch[1]);
  const height = Number.parseFloat(shadowMatch[2]);
  const blur = Number.parseFloat(shadowMatch[3]);
  const rawColor = shadowMatch[4].trim();

  const rgbaMatch =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(\d*(?:\.\d+)?))?\s*\)$/i.exec(
      rawColor,
    );
  if (rgbaMatch) {
    const hex = rgbToHex(
      Number.parseInt(rgbaMatch[1], 10),
      Number.parseInt(rgbaMatch[2], 10),
      Number.parseInt(rgbaMatch[3], 10),
    );
    const alpha =
      rgbaMatch[4] !== undefined
        ? Math.max(0, Math.min(1, Number.parseFloat(rgbaMatch[4])))
        : 1;
    const radius = Math.round((blur / 2) * 100) / 100;
    return {
      shadowColor: hex,
      shadowOffset: { width, height },
      shadowOpacity: alpha,
      shadowRadius: radius,
      elevation: alpha > 0 ? Math.max(1, Math.round(Math.max(Math.abs(height), radius))) : 0,
    };
  }

  const hexColor = /^#[0-9A-Fa-f]{3,6}$/.test(rawColor)
    ? resolveColorToOpaqueHex(rawColor, "#000000")
    : "#000000";
  const radius = Math.round((blur / 2) * 100) / 100;
  return {
    shadowColor: hexColor,
    shadowOffset: { width, height },
    shadowOpacity: 1,
    shadowRadius: radius,
    elevation: Math.max(1, Math.round(Math.max(Math.abs(width), Math.abs(height), radius))),
  };
}

function mapCuffGeometry(radiusPx: number, cuffStyle: CuffStyle): NativeCuffSpec {
  switch (cuffStyle) {
    case "kasane-dual":
      return {
        style: cuffStyle,
        borderRadius: radiusPx,
        leadingBarWidth: 3.5,
        hasSecondaryLining: true,
        secondaryLiningWidth: 2,
        perimeterWidth: 1,
        hasHardOffsetShadow: false,
      };
    case "wada-print":
    case "bezold-thread":
      return {
        style: cuffStyle,
        borderRadius: radiusPx,
        leadingBarWidth: 3,
        hasSecondaryLining: true,
        secondaryLiningWidth: 1.5,
        perimeterWidth: 1,
        hasHardOffsetShadow: false,
      };
    case "barragan-slab":
      return {
        style: cuffStyle,
        borderRadius: radiusPx,
        leadingBarWidth: 6,
        hasSecondaryLining: false,
        secondaryLiningWidth: 0,
        perimeterWidth: 1,
        hasHardOffsetShadow: false,
      };
    case "stendig-frame":
      return {
        style: cuffStyle,
        borderRadius: radiusPx,
        leadingBarWidth: 4,
        hasSecondaryLining: true,
        secondaryLiningWidth: 1.5,
        perimeterWidth: 1.5,
        hasHardOffsetShadow: false,
      };
    case "marey-plate":
      return {
        style: cuffStyle,
        borderRadius: radiusPx,
        leadingBarWidth: 3,
        hasSecondaryLining: true,
        secondaryLiningWidth: 1,
        perimeterWidth: 1,
        hasHardOffsetShadow: false,
      };
    case "riso-hard-shadow":
      return {
        style: cuffStyle,
        borderRadius: radiusPx,
        leadingBarWidth: 3.5,
        hasSecondaryLining: false,
        secondaryLiningWidth: 0,
        perimeterWidth: 1.5,
        hasHardOffsetShadow: true,
      };
    case "turrell-filament":
      return {
        style: cuffStyle,
        borderRadius: radiusPx,
        leadingBarWidth: 2.5,
        hasSecondaryLining: true,
        secondaryLiningWidth: 1,
        perimeterWidth: 1,
        hasHardOffsetShadow: false,
      };
    case "single":
    default:
      return {
        style: cuffStyle,
        borderRadius: radiusPx,
        leadingBarWidth: 3,
        hasSecondaryLining: false,
        secondaryLiningWidth: 0,
        perimeterWidth: 1,
        hasHardOffsetShadow: false,
      };
  }
}

const VALID_NATIVE_COLOR_LITERAL_RE =
  /^#[0-9A-Fa-f]{6}$|^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*\d*(?:\.\d+)?)?\s*\)$|^transparent$/i;

const FIRST_GRADIENT_COLOR_STOP_RE =
  /rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*\d*(?:\.\d+)?)?\s*\)|#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3}\b/i;

export function sanitizeNativeSurfaceColor(
  rawColor: string | null | undefined,
  fallback = "transparent",
): string {
  const trimmed = rawColor?.trim() ?? "";
  if (!trimmed) {
    return fallback;
  }
  if (VALID_NATIVE_COLOR_LITERAL_RE.test(trimmed)) {
    return trimmed;
  }
  if (/^#[0-9A-Fa-f]{3}$/.test(trimmed)) {
    const [r, g, b] = parseHexRgb(trimmed);
    return rgbToHex(r, g, b);
  }
  if (/^linear-gradient\(/i.test(trimmed)) {
    const stopMatch = FIRST_GRADIENT_COLOR_STOP_RE.exec(trimmed);
    if (stopMatch) {
      const stop = stopMatch[0];
      if (/^#[0-9A-Fa-f]{3}$/.test(stop)) {
        const [r, g, b] = parseHexRgb(stop);
        return rgbToHex(r, g, b);
      }
      return stop;
    }
  }
  return fallback;
}

export interface NativeTodayHeaderTokens {
  headerCellBg: string;
  weekdayInk: string;
  badgeBg: string;
  badgeInk: string;
  badgeRadius: number;
  badgePadH: number;
  badgePadV: number;
  badgeBorderWidth: number;
  badgeBorderColor: string;
  badgeShadow: NativeShadowStyle | null;
}

export function resolveNativeTodayHeaderTokens(
  edition: NativeThemeEdition,
): NativeTodayHeaderTokens {
  const style = edition.typography.todayHeaderStyle;
  const c = edition.canvas;

  if (style === "stendig-block") {
    return {
      headerCellBg: c.todayBadgeBg,
      weekdayInk: c.todayBadgeInk,
      badgeBg: "transparent",
      badgeInk: c.todayBadgeInk,
      badgeRadius: 0,
      badgePadH: 0,
      badgePadV: 0,
      badgeBorderWidth: 0,
      badgeBorderColor: "transparent",
      badgeShadow: null,
    };
  }
  if (style === "riso-stamp") {
    return {
      headerCellBg: "transparent",
      weekdayInk: c.todayWeekdayInk,
      badgeBg: c.todayBadgeBg,
      badgeInk: c.todayBadgeInk,
      badgeRadius: 0,
      badgePadH: 6,
      badgePadV: 2,
      badgeBorderWidth: 1.5,
      badgeBorderColor: "#121216",
      badgeShadow: parseCssBoxShadowToNative("2px 2px 0 #121216"),
    };
  }
  if (style === "architectural-plate") {
    return {
      headerCellBg: "transparent",
      weekdayInk: c.todayWeekdayInk,
      badgeBg: c.todayBadgeBg,
      badgeInk: c.todayBadgeInk,
      badgeRadius: 2,
      badgePadH: 6,
      badgePadV: 2,
      badgeBorderWidth: 0,
      badgeBorderColor: "transparent",
      badgeShadow: null,
    };
  }
  if (style === "halo") {
    return {
      headerCellBg: "transparent",
      weekdayInk: c.todayWeekdayInk,
      badgeBg: c.todayBadgeBg,
      badgeInk: c.todayBadgeInk,
      badgeRadius: 999,
      badgePadH: 8,
      badgePadV: 3,
      badgeBorderWidth: 1.5,
      badgeBorderColor: c.focusRing,
      badgeShadow: null,
    };
  }
  return {
    headerCellBg: "transparent",
    weekdayInk: c.todayWeekdayInk,
    badgeBg: c.todayBadgeBg,
    badgeInk: c.todayBadgeInk,
    badgeRadius: 999,
    badgePadH: 8,
    badgePadV: 3,
    badgeBorderWidth: 0,
    badgeBorderColor: "transparent",
    badgeShadow: null,
  };
}

function mapHourBands(bands?: readonly HourBandSpec[]): readonly NativeHourBand[] {
  if (!bands || bands.length === 0) {
    return [];
  }
  return bands.map((b) => ({
    startHour: b.startHour,
    endHour: b.endHour,
    label: b.label,
    bg: b.bg,
    gutterBg: b.gutterBg,
    gutterInk: b.gutterInk,
    gutterMuted: b.gutterMuted,
    seamColor: b.seamColor,
    subSeamColor: b.subSeamColor,
    halftoneDot: b.halftoneDot ?? null,
  }));
}

export function mapVariantSpecToNativeTheme(spec: VariantSpec): NativeThemeEdition {
  const { hourBands: rawHourBands, ...canvasRest } = spec.canvas;
  const bodyFontFamily = mapCssFontStackToIosFamily(spec.typography.fontFamily);
  const dateHeaderFontFamily = mapCssFontStackToIosFamily(spec.typography.dateHeaderFontFamily);
  const monoFontFamily = mapCssFontStackToIosFamily(spec.typography.monoFontFamily);

  return {
    id: spec.id,
    code: spec.code,
    name: spec.name,
    subtitle: spec.subtitle,
    inspiration: spec.inspiration,
    favoritePartTitle: spec.favoritePartTitle,
    favoritePartReason: spec.favoritePartReason,
    recommended: Boolean(spec.recommended),
    isDefault: Boolean(spec.isDefault),
    renderMode: spec.renderMode,
    isLightCanvas: spec.isLightCanvas,
    statusBarStyle: resolveStatusBarStyleForSurface(spec.canvas.headerBg, spec.canvas.appBg),
    topSafeAreaBg: spec.canvas.headerBg,
    bottomSafeAreaBg: spec.canvas.appBg,
    canvas: canvasRest,
    palette: spec.palette,
    typography: {
      bodyFontFamily,
      dateHeaderFontFamily,
      monoFontFamily,
      stickyHeaderHeight: spec.typography.stickyHeaderHeightPx,
      dayNumberFontSize: spec.typography.dayNumberSizePx,
      dayNumberFontWeight: mapNumericFontWeight(spec.typography.dayNumberWeight),
      dayNumberLetterSpacing: parseCssTrackingToPoints(
        spec.typography.dayNumberTracking,
        spec.typography.dayNumberSizePx,
      ),
      weekday: parseWeekdayClassToNative(spec.typography.weekdayClass, dateHeaderFontFamily),
      use24HourLabels: spec.typography.use24HourLabels,
      todayHeaderStyle: spec.typography.todayHeaderStyle,
    },
    cuff: mapCuffGeometry(spec.geometry.radiusPx, spec.geometry.cuffStyle),
    seams: {
      seamColor: spec.geometry.seamColor,
      subSeamColor: spec.geometry.subSeamColor,
      columnBorderColor: spec.geometry.columnBorderColor,
      showQuarterHourTicks: spec.geometry.showQuarterHourTicks,
      quarterTickColor: spec.geometry.quarterTickColor,
    },
    currentTime: spec.currentTime,
    availability: {
      ...spec.availability,
      freeChamberBg: sanitizeNativeSurfaceColor(spec.availability.freeChamberBg),
    },
    tentativePattern: spec.texture.tentativePattern,
    offMonthHalftone: spec.texture.offMonthHalftone,
    cardShadow: parseCssBoxShadowToNative(spec.texture.cardShadow),
    hourBands: mapHourBands(rawHourBands),
    spec,
  };
}

export const ALL_NATIVE_THEME_EDITIONS: readonly NativeThemeEdition[] =
  ALL_VARIANT_SPECS.map(mapVariantSpecToNativeTheme);

export const GALLERY_NATIVE_THEME_EDITIONS: readonly NativeThemeEdition[] =
  GALLERY_VARIANT_SPECS.map(mapVariantSpecToNativeTheme);

const NATIVE_THEMES_BY_ID: Record<string, NativeThemeEdition> = Object.assign(
  Object.create(null) as Record<string, NativeThemeEdition>,
  Object.fromEntries(ALL_NATIVE_THEME_EDITIONS.map((edition) => [edition.id, edition])),
);

export function getNativeThemeEdition(themeId?: unknown): NativeThemeEdition {
  if (isValidThemeId(themeId)) {
    return NATIVE_THEMES_BY_ID[themeId];
  }
  return NATIVE_THEMES_BY_ID[getVariantSpec(themeId).id];
}

export function resolveNativeHourBand(
  edition: NativeThemeEdition,
  hour0To23: number,
): NativeHourBand | null {
  const clamped = Math.max(0, Math.min(23, Math.floor(hour0To23)));
  for (const band of edition.hourBands) {
    if (clamped >= band.startHour && clamped < band.endHour) {
      return band;
    }
  }
  return null;
}

export function resolveNativeAccountChord(
  edition: NativeThemeEdition,
  params: {
    accountId?: string | null;
    fallbackColorHex?: string | null;
    accountColorById?: ReadonlyMap<string, string>;
  },
): AccountChordSpec {
  if (!params.accountId && !params.accountColorById) {
    return resolveAccountChordFromColorHex(edition.spec, params.fallbackColorHex);
  }
  return resolveAccountChord(edition.spec, params);
}

export function resolveNativeAccountIndicator(
  edition: NativeThemeEdition,
  colorHex: string | null | undefined,
  surfaceBgHex?: string,
): AccountIndicatorColors {
  return resolveAccountIndicatorColors(
    edition.spec,
    colorHex,
    surfaceBgHex ?? edition.canvas.headerBg,
  );
}
