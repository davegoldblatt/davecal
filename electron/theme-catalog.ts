import type { AccountRecord } from "../src/types/calendar";

export const CANONICAL_ACCOUNT_COLOR_PALETTE = [
  "#2563EB", // 0: Bold Blue
  "#059669", // 1: Emerald
  "#D97706", // 2: Amber
  "#7C3AED", // 3: Violet
  "#E11D48", // 4: Rose
  "#0891B2", // 5: Cyan
  "#EA580C", // 6: Deep Orange
  "#4F46E5", // 7: Indigo
] as const;

export const THEME_STORAGE_KEY = "davecal:theme-id";
export const PINNED_THEME_STORAGE_KEY = "davecal:pinned-theme-id";
export const QUICK_CREATE_GHOST_MERGE_KEY = "__quick_create_ghost__";

export type VariantId =
  | "baseline"
  | "v1"
  | "v2"
  | "v3"
  | "v4"
  | "v5"
  | "v6"
  | "v7"
  | "v8"
  | "v9"
  | "v10"
  | "remix";

export type ThemeId = VariantId;

export interface AccountChordSpec {
  name: string;
  /** Solid background fill for confirmed/tentative cards */
  fill: string;
  /** Alternating stripe fill for tentative diagonal/halftone pattern (verified >=4.5:1 with ink & metaInk) */
  hatchFill: string;
  /** Primary title ink (>=4.5:1 against both fill and hatchFill) */
  ink: string;
  /** Secondary timestamp/location ink (>=4.5:1 against both fill and hatchFill) */
  metaInk: string;
  /** Primary leading edge / outer silk (omote) accent */
  edge: string;
  /** Secondary inner lining (ura) / contrasting structural accent */
  lining: string;
  /** Complete 1px card perimeter color (>=3.0:1 against all local canvas/hour backgrounds where fill <3.0:1) */
  perimeter: string;
  /** Badge background for Solo / VC / account short-label pill */
  badgeBg: string;
  /** Badge text ink (>=4.5:1 against badgeBg) */
  badgeInk: string;
}

export interface SimpleSurfaceChord {
  fill: string;
  hatchFill: string;
  ink: string;
  metaInk: string;
  perimeter: string;
  edge: string;
}

export interface HourBandSpec {
  /** Inclusive start hour [0..23] */
  startHour: number;
  /** Exclusive end hour [1..24] */
  endHour: number;
  label: string;
  bg: string;
  gutterBg: string;
  gutterInk: string;
  gutterMuted: string;
  seamColor: string;
  subSeamColor: string;
  /** Optional subtle halftone dot color for V8 Riso hour density */
  halftoneDot?: string;
}

export type CuffStyle =
  | "single"
  | "bezold-thread"
  | "stendig-frame"
  | "wada-print"
  | "kasane-dual"
  | "barragan-slab"
  | "marey-plate"
  | "riso-hard-shadow"
  | "turrell-filament";

export type NowEndpointStyle =
  | "dot"
  | "stendig-square"
  | "riso-crosshair"
  | "turrell-beacon";

export type MonthDaySummaryStyle =
  | "none"
  | "diurnal-pips"
  | "riley-proportions"
  | "turrell-24h-spectrum";

export interface VariantSpec {
  id: VariantId;
  code: string;
  name: string;
  subtitle: string;
  inspiration: string;
  favoritePartTitle: string;
  favoritePartReason: string;
  recommended?: boolean;
  isDefault?: boolean;
  renderMode: "classic-translucent" | "opaque-chord";
  isLightCanvas: boolean;
  /** Slot 1: Event Palette & State Chords */
  palette: {
    chords: readonly [
      AccountChordSpec,
      AccountChordSpec,
      AccountChordSpec,
      AccountChordSpec,
      AccountChordSpec,
      AccountChordSpec,
      AccountChordSpec,
      AccountChordSpec,
    ];
    declined: SimpleSurfaceChord;
    muted: SimpleSurfaceChord;
    draggingSource: SimpleSurfaceChord;
    dragPreview: {
      fill: string;
      ink: string;
      metaInk: string;
      border: string;
    };
    slot: {
      fill: string;
      ink: string;
      border: string;
      previewFill: string;
      previewInk: string;
      previewBorder: string;
      hudBg: string;
      hudInk: string;
      hudMuted: string;
      hudBorder: string;
      hudAccentBg: string;
      hudAccentInk: string;
    };
  };
  /** Slot 2: Date & Time Typography */
  typography: {
    fontFamily: string;
    dateHeaderFontFamily: string;
    monoFontFamily: string;
    stickyHeaderHeightPx: number;
    dayNumberSizePx: number;
    dayNumberWeight: number;
    dayNumberTracking: string;
    dayNumberClass: string;
    weekdayClass: string;
    use24HourLabels: boolean;
    todayHeaderStyle: "pill" | "stendig-block" | "architectural-plate" | "riso-stamp" | "halo";
  };
  /** Slot 3: Canvas, Shell, Modal & Interaction Surfaces */
  canvas: {
    appBg: string;
    appInk: string;
    appMuted: string;
    headerBg: string;
    headerInk: string;
    headerMuted: string;
    headerBorder: string;
    headerControlBg: string;
    headerControlHoverBg: string;
    headerControlBorder: string;
    headerFocusRing: string;
    accountBarBg: string;
    accountBarInk: string;
    accountBarMuted: string;
    accountControlBg: string;
    accountControlHoverBg: string;
    accountControlBorder: string;
    gutterBg: string;
    gutterInk: string;
    gutterMuted: string;
    gutterBorder: string;
    gridBg: string;
    todayColumnBg: string;
    weekendColumnBg: string;
    offMonthCellBg: string;
    stickyDayHeaderBg: string;
    stickyDayHeaderInk: string;
    stickyDayHeaderMuted: string;
    todayBadgeBg: string;
    todayBadgeInk: string;
    todayWeekdayInk: string;
    ctaBg: string;
    ctaInk: string;
    activeTabBg: string;
    activeTabInk: string;
    panelBg: string;
    panelInk: string;
    panelMuted: string;
    panelBorder: string;
    subtleBg: string;
    subtleHoverBg: string;
    subtleBorder: string;
    inputBg: string;
    inputInk: string;
    inputPlaceholder: string;
    inputBorder: string;
    selectedRowBg: string;
    selectedRowInk: string;
    selectedRowBorder: string;
    toastBg: string;
    toastInk: string;
    toastBorder: string;
    focusRing: string;
    focusRingInner: string;
    hourBands?: readonly HourBandSpec[];
  };
  /** Slot 4: Event Geometry & Grid Seams */
  geometry: {
    radiusPx: number;
    cuffStyle: CuffStyle;
    seamColor: string;
    subSeamColor: string;
    columnBorderColor: string;
    showQuarterHourTicks: boolean;
    quarterTickColor: string;
  };
  /** Slot 5: Current-Time Indicator */
  currentTime: {
    lineColor: string;
    endpointBg: string;
    endpointInk: string;
    endpointStyle: NowEndpointStyle;
    showGutterTimestampPill: boolean;
  };
  /** Slot 6: Availability, Conflicts & Time Representation */
  availability: {
    freeChamberThresholdMinutes: 0 | 60 | 90;
    freeChamberBg: string;
    freeChamberBorder: string;
    freeChamberInk: string;
    showFreeChamberLabel: boolean;
    showRileyDayRail: boolean;
    rileyOccupiedColor: string;
    rileyFreeColor: string;
    showConflictRail: boolean;
    conflictPrimaryColor: string;
    conflictSecondaryColor: string;
    showHeader24hSpectrum: boolean;
    monthDaySummary: MonthDaySummaryStyle;
  };
  /** Slot 7: Decorative Texture & Shadow Physics */
  texture: {
    tentativePattern: "diagonal-hatch" | "riso-halftone" | "silk-weave";
    cardShadow: string;
    offMonthHalftone: boolean;
  };
}

const SANS_STACK =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif';
const GROTESQUE_DISPLAY =
  '"Helvetica Neue", "Arial Nova", "Inter", -apple-system, BlinkMacSystemFont, sans-serif';
const EDITORIAL_SERIF =
  '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", Georgia, serif';
const TECHNICAL_MONO =
  '"SF Mono", "JetBrains Mono", "Menlo", ui-monospace, monospace';

const DARK_SLOT_THEME: VariantSpec["palette"]["slot"] = {
  fill: "#0D3B2E",
  ink: "#E6FFF6",
  border: "#34D399",
  previewFill: "#11332A",
  previewInk: "#CCFBF1",
  previewBorder: "#6EE7B7",
  hudBg: "#111622",
  hudInk: "#F3F4F6",
  hudMuted: "#A3ADBF",
  hudBorder: "#2D384F",
  hudAccentBg: "#047857",
  hudAccentInk: "#FFFFFF",
};

const LIGHT_SLOT_THEME: VariantSpec["palette"]["slot"] = {
  fill: "#D5F5EC",
  ink: "#063F30",
  border: "#0B7A5C",
  previewFill: "#E4F9F3",
  previewInk: "#084C3A",
  previewBorder: "#0E8A68",
  hudBg: "#161B24",
  hudInk: "#F5F7FA",
  hudMuted: "#B6C0CC",
  hudBorder: "#333D4F",
  hudAccentBg: "#34D399",
  hudAccentInk: "#052E16",
};

export const BASELINE_VARIANT: VariantSpec = {
  id: "baseline",
  code: "v0.4",
  name: "Classic Charcoal",
  subtitle: "Original davecal dark charcoal grid",
  inspiration: "Keyboard-first v0.4 dark obsidian interface",
  favoritePartTitle: "Keyboard-first density",
  favoritePartReason: "Fast 56px/hr spatial muscle memory with crisp multi-account identity.",
  isDefault: true,
  renderMode: "classic-translucent",
  isLightCanvas: false,
  palette: {
    chords: [
      { name: "Bold Blue", fill: "#14244B", hatchFill: "#1B2E5E", ink: "#F3F6FF", metaInk: "#BFD2FF", edge: "#2563EB", lining: "#60A5FA", perimeter: "#4A78D4", badgeBg: "#122554", badgeInk: "#DBEAFE" },
      { name: "Emerald", fill: "#0F2E26", hatchFill: "#153B31", ink: "#ECFDF5", metaInk: "#A7F3D0", edge: "#059669", lining: "#34D399", perimeter: "#2A8A6E", badgeBg: "#0A261E", badgeInk: "#D1FAE5" },
      { name: "Amber", fill: "#33220E", hatchFill: "#402B12", ink: "#FFFBEB", metaInk: "#FDE68A", edge: "#D97706", lining: "#FBBF24", perimeter: "#A66A1E", badgeBg: "#261909", badgeInk: "#FEF3C7" },
      { name: "Violet", fill: "#261A45", hatchFill: "#312257", ink: "#F5F3FF", metaInk: "#DDD6FE", edge: "#7C3AED", lining: "#A78BFA", perimeter: "#7D5FD1", badgeBg: "#1B1233", badgeInk: "#EDE9FE" },
      { name: "Rose", fill: "#381523", hatchFill: "#471B2C", ink: "#FFF1F2", metaInk: "#FECDD3", edge: "#E11D48", lining: "#FB7185", perimeter: "#C43B5E", badgeBg: "#2B0E1A", badgeInk: "#FFE4E6" },
      { name: "Cyan", fill: "#102B36", hatchFill: "#163845", ink: "#ECFEFF", metaInk: "#A5F3FC", edge: "#0891B2", lining: "#22D3EE", perimeter: "#28859E", badgeBg: "#0B2029", badgeInk: "#CFFAFE" },
      { name: "Deep Orange", fill: "#361B10", hatchFill: "#452315", ink: "#FFF7ED", metaInk: "#FED7AA", edge: "#EA580C", lining: "#FB923C", perimeter: "#BA5620", badgeBg: "#29130A", badgeInk: "#FFEDD5" },
      { name: "Indigo", fill: "#1D1E4A", hatchFill: "#25275E", ink: "#EEF2FF", metaInk: "#C7D2FE", edge: "#4F46E5", lining: "#818CF8", perimeter: "#686BD4", badgeBg: "#141538", badgeInk: "#E0E7FF" },
    ],
    declined: { fill: "#161922", hatchFill: "#1E222E", ink: "#A8B0C2", metaInk: "#959FB5", perimeter: "#4A5268", edge: "#6B7280" },
    muted: { fill: "#151924", hatchFill: "#1C2230", ink: "#C2C9D6", metaInk: "#A3ADBF", perimeter: "#4E5870", edge: "#64748B" },
    draggingSource: { fill: "#171C28", hatchFill: "#1F2533", ink: "#B6C0D4", metaInk: "#9AA6BD", perimeter: "#5C6882", edge: "#60A5FA" },
    dragPreview: { fill: "#172E63", ink: "#FFFFFF", metaInk: "#DBEAFE", border: "#60A5FA" },
    slot: DARK_SLOT_THEME,
  },
  typography: {
    fontFamily: SANS_STACK,
    dateHeaderFontFamily: SANS_STACK,
    monoFontFamily: TECHNICAL_MONO,
    stickyHeaderHeightPx: 40,
    dayNumberSizePx: 12,
    dayNumberWeight: 600,
    dayNumberTracking: "0em",
    dayNumberClass: "text-xs font-semibold",
    weekdayClass: "text-[11px] font-medium uppercase tracking-wider",
    use24HourLabels: false,
    todayHeaderStyle: "pill",
  },
  canvas: {
    appBg: "#0B0D12",
    appInk: "#F3F4F6",
    appMuted: "#9CA3AF",
    headerBg: "#0E1118",
    headerInk: "#F3F4F6",
    headerMuted: "#9CA3AF",
    headerBorder: "#232836",
    headerControlBg: "rgba(255, 255, 255, 0.04)",
    headerControlHoverBg: "rgba(255, 255, 255, 0.10)",
    headerControlBorder: "rgba(255, 255, 255, 0.12)",
    headerFocusRing: "#93C5FD",
    accountBarBg: "#10131A",
    accountBarInk: "#E5E7EB",
    accountBarMuted: "#9CA3AF",
    accountControlBg: "rgba(255, 255, 255, 0.05)",
    accountControlHoverBg: "rgba(255, 255, 255, 0.10)",
    accountControlBorder: "rgba(255, 255, 255, 0.15)",
    gutterBg: "#0B0D12",
    gutterInk: "#A6AFBF",
    gutterMuted: "#8C96A8",
    gutterBorder: "#232836",
    gridBg: "#0B0D12",
    todayColumnBg: "#0F1629",
    weekendColumnBg: "#0B0D12",
    offMonthCellBg: "#080A0E",
    stickyDayHeaderBg: "#0D1017",
    stickyDayHeaderInk: "#E5E7EB",
    stickyDayHeaderMuted: "#9CA3AF",
    todayBadgeBg: "#2563EB",
    todayBadgeInk: "#FFFFFF",
    todayWeekdayInk: "#60A5FA",
    ctaBg: "#2563EB",
    ctaInk: "#FFFFFF",
    activeTabBg: "#2563EB",
    activeTabInk: "#FFFFFF",
    panelBg: "#121621",
    panelInk: "#F3F4F6",
    panelMuted: "#9CA3AF",
    panelBorder: "#2B3245",
    subtleBg: "rgba(255, 255, 255, 0.04)",
    subtleHoverBg: "rgba(255, 255, 255, 0.09)",
    subtleBorder: "rgba(255, 255, 255, 0.12)",
    inputBg: "#0A0D14",
    inputInk: "#F3F4F6",
    inputPlaceholder: "#8A94A6",
    inputBorder: "#323A4F",
    selectedRowBg: "#172A54",
    selectedRowInk: "#FFFFFF",
    selectedRowBorder: "#3B82F6",
    toastBg: "#151A28",
    toastInk: "#F3F4F6",
    toastBorder: "#323B54",
    focusRing: "#60A5FA",
    focusRingInner: "#0B0D12",
  },
  geometry: {
    radiusPx: 5,
    cuffStyle: "single",
    seamColor: "rgba(255,255,255,0.08)",
    subSeamColor: "rgba(255,255,255,0.035)",
    columnBorderColor: "rgba(255,255,255,0.08)",
    showQuarterHourTicks: false,
    quarterTickColor: "rgba(255,255,255,0.16)",
  },
  currentTime: {
    lineColor: "#EF4444",
    endpointBg: "#C81E1E",
    endpointInk: "#FFFFFF",
    endpointStyle: "dot",
    showGutterTimestampPill: false,
  },
  availability: {
    freeChamberThresholdMinutes: 0,
    freeChamberBg: "transparent",
    freeChamberBorder: "transparent",
    freeChamberInk: "#9CA3AF",
    showFreeChamberLabel: false,
    showRileyDayRail: false,
    rileyOccupiedColor: "transparent",
    rileyFreeColor: "transparent",
    showConflictRail: false,
    conflictPrimaryColor: "#EF4444",
    conflictSecondaryColor: "#F59E0B",
    showHeader24hSpectrum: false,
    monthDaySummary: "none",
  },
  texture: {
    tentativePattern: "diagonal-hatch",
    cardShadow: "none",
    offMonthHalftone: false,
  },
};

export const VARIANT_SPECS: readonly VariantSpec[] = [
  // V1 — BEZOLD THREAD
  {
    id: "v1",
    code: "V1",
    name: "Bezold Thread",
    subtitle: "Cacao-aubergine lacquer & sulfur recurring seams",
    inspiration: "Wilhelm von Bezold rug effect (Albers Ch. XIII) & Tanizaki In Praise of Shadows",
    favoritePartTitle: "Single colored recurring seam thread",
    favoritePartReason: "Changing only the repeating grid seams from dead grey to sulfur-olive electrifies the dark field without touching card density.",
    renderMode: "opaque-chord",
    isLightCanvas: false,
    palette: {
      chords: [
        { name: "Persimmon Sulfur", fill: "#241D2E", hatchFill: "#2C2438", ink: "#F7F4EC", metaInk: "#D2CAE0", edge: "#FF6B4A", lining: "#D4F238", perimeter: "#7D6D96", badgeBg: "#17121F", badgeInk: "#EFE9F7" },
        { name: "Jade Sulfur", fill: "#172826", hatchFill: "#1E3330", ink: "#ECFDF8", metaInk: "#B4E4D8", edge: "#2EE5B5", lining: "#D4F238", perimeter: "#468C81", badgeBg: "#0F1C1A", badgeInk: "#D6FBF0" },
        { name: "Lapis Sulfur", fill: "#192338", hatchFill: "#212D47", ink: "#EEF4FF", metaInk: "#BCCEF5", edge: "#5EA1FF", lining: "#D4F238", perimeter: "#5476B5", badgeBg: "#101726", badgeInk: "#DCE8FF" },
        { name: "Spinel Sulfur", fill: "#2E1A28", hatchFill: "#382131", ink: "#FFF0F6", metaInk: "#E8BDD1", edge: "#FF639B", lining: "#D4F238", perimeter: "#9E5A84", badgeBg: "#1F101A", badgeInk: "#FFE0ED" },
        { name: "Saffron Lacquer", fill: "#2B2116", hatchFill: "#362A1C", ink: "#FFF6EB", metaInk: "#E3C8A8", edge: "#FFB03A", lining: "#D4F238", perimeter: "#947045", badgeBg: "#1C150D", badgeInk: "#FFECD6" },
        { name: "Chartreuse Moss", fill: "#1F2618", hatchFill: "#28301F", ink: "#F4FCEB", metaInk: "#C8DFB0", edge: "#A6E84A", lining: "#D4F238", perimeter: "#68824D", badgeBg: "#141A0F", badgeInk: "#E5F7D4" },
        { name: "Kingfisher", fill: "#182832", hatchFill: "#203340", ink: "#ECFAFF", metaInk: "#B5D8E8", edge: "#38D2F2", lining: "#D4F238", perimeter: "#4B84A1", badgeBg: "#0F1A21", badgeInk: "#D6F4FF" },
        { name: "Amethyst", fill: "#281B36", hatchFill: "#322242", ink: "#F6EEFF", metaInk: "#CFC0EB", edge: "#B580FF", lining: "#D4F238", perimeter: "#8562B3", badgeBg: "#191124", badgeInk: "#EADBFF" },
      ],
      declined: { fill: "#1B1622", hatchFill: "#231D2C", ink: "#B3AABF", metaInk: "#A298B0", perimeter: "#5C516B", edge: "#7A6F8A" },
      muted: { fill: "#1A1622", hatchFill: "#221D2C", ink: "#C7BFD4", metaInk: "#ADA3BD", perimeter: "#635873", edge: "#8B809C" },
      draggingSource: { fill: "#211B2B", hatchFill: "#292236", ink: "#C8BFD6", metaInk: "#AEA4BF", perimeter: "#8A9E2F", edge: "#D4F238" },
      dragPreview: { fill: "#2D243B", ink: "#FAF7F0", metaInk: "#E3F58E", border: "#D4F238" },
      slot: DARK_SLOT_THEME,
    },
    typography: {
      fontFamily: SANS_STACK,
      dateHeaderFontFamily: SANS_STACK,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 14,
      dayNumberWeight: 600,
      dayNumberTracking: "0em",
      dayNumberClass: "text-sm font-semibold",
      weekdayClass: "text-[11px] font-medium uppercase tracking-wider",
      use24HourLabels: false,
      todayHeaderStyle: "pill",
    },
    canvas: {
      appBg: "#141018",
      appInk: "#F5F2EB",
      appMuted: "#B9B1C4",
      headerBg: "#1B1521",
      headerInk: "#F5F2EB",
      headerMuted: "#B9B1C4",
      headerBorder: "#454A22",
      headerControlBg: "rgba(245, 242, 235, 0.05)",
      headerControlHoverBg: "rgba(212, 242, 56, 0.14)",
      headerControlBorder: "rgba(212, 242, 56, 0.24)",
      headerFocusRing: "#D4F238",
      accountBarBg: "#17121D",
      accountBarInk: "#EFECE4",
      accountBarMuted: "#B9B1C4",
      accountControlBg: "rgba(245, 242, 235, 0.05)",
      accountControlHoverBg: "rgba(212, 242, 56, 0.13)",
      accountControlBorder: "rgba(212, 242, 56, 0.24)",
      gutterBg: "#141018",
      gutterInk: "#C6BED1",
      gutterMuted: "#A59CB3",
      gutterBorder: "#4D5424",
      gridBg: "#141018",
      todayColumnBg: "#1D1826",
      weekendColumnBg: "#120E16",
      offMonthCellBg: "#0F0B13",
      stickyDayHeaderBg: "#1B1521",
      stickyDayHeaderInk: "#F5F2EB",
      stickyDayHeaderMuted: "#B9B1C4",
      todayBadgeBg: "#D4F238",
      todayBadgeInk: "#141018",
      todayWeekdayInk: "#D4F238",
      ctaBg: "#D4F238",
      ctaInk: "#141018",
      activeTabBg: "#D4F238",
      activeTabInk: "#141018",
      panelBg: "#1C1624",
      panelInk: "#F5F2EB",
      panelMuted: "#B9B1C4",
      panelBorder: "#565E28",
      subtleBg: "rgba(245, 242, 235, 0.05)",
      subtleHoverBg: "rgba(212, 242, 56, 0.12)",
      subtleBorder: "rgba(212, 242, 56, 0.22)",
      inputBg: "#120E17",
      inputInk: "#F5F2EB",
      inputPlaceholder: "#9D93AD",
      inputBorder: "#565E28",
      selectedRowBg: "#2B2818",
      selectedRowInk: "#F7F9DF",
      selectedRowBorder: "#D4F238",
      toastBg: "#201929",
      toastInk: "#F5F2EB",
      toastBorder: "#687330",
      focusRing: "#D4F238",
      focusRingInner: "#141018",
    },
    geometry: {
      radiusPx: 4,
      cuffStyle: "bezold-thread",
      seamColor: "rgba(212, 242, 56, 0.24)",
      subSeamColor: "rgba(212, 242, 56, 0.09)",
      columnBorderColor: "rgba(212, 242, 56, 0.22)",
      showQuarterHourTicks: false,
      quarterTickColor: "rgba(212, 242, 56, 0.35)",
    },
    currentTime: {
      lineColor: "#D4F238",
      endpointBg: "#D4F238",
      endpointInk: "#141018",
      endpointStyle: "dot",
      showGutterTimestampPill: false,
    },
    availability: {
      freeChamberThresholdMinutes: 0,
      freeChamberBg: "transparent",
      freeChamberBorder: "transparent",
      freeChamberInk: "#B9B1C4",
      showFreeChamberLabel: false,
      showRileyDayRail: false,
      rileyOccupiedColor: "transparent",
      rileyFreeColor: "transparent",
      showConflictRail: false,
      conflictPrimaryColor: "#FF639B",
      conflictSecondaryColor: "#D4F238",
      showHeader24hSpectrum: false,
      monthDaySummary: "none",
    },
    texture: {
      tentativePattern: "diagonal-hatch",
      cardShadow: "0 1px 2px rgba(8, 5, 12, 0.55)",
      offMonthHalftone: false,
    },
  },

  // V2 — STENDIG INK
  {
    id: "v2",
    code: "V2",
    name: "Stendig Ink",
    subtitle: "Uncoated newsprint, carbon blocks & monumental dates",
    inspiration: "Massimo Vignelli Stendig Calendar (1966) & Swiss positive/negative print",
    favoritePartTitle: "Monumental grotesque date numerals & Vermilion Today block",
    favoritePartReason: "Turns the date row into an architectural poster anchor with instantaneous orientation across the week.",
    renderMode: "opaque-chord",
    isLightCanvas: true,
    palette: {
      chords: [
        { name: "Carbon Block", fill: "#141414", hatchFill: "#242424", ink: "#FAF7F0", metaInk: "#D4CFC4", edge: "#141414", lining: "#D92B18", perimeter: "#141414", badgeBg: "#2B2B2B", badgeInk: "#FAF7F0" },
        { name: "Newsprint Rule", fill: "#FFFDF8", hatchFill: "#F2EDE2", ink: "#111111", metaInk: "#4A463E", edge: "#111111", lining: "#111111", perimeter: "#111111", badgeBg: "#EAE4D7", badgeInk: "#111111" },
        { name: "Warm Graphite", fill: "#262523", hatchFill: "#33312E", ink: "#FAF7F0", metaInk: "#D6D0C4", edge: "#111111", lining: "#D92B18", perimeter: "#111111", badgeBg: "#141414", badgeInk: "#FAF7F0" },
        { name: "Stone Proof", fill: "#EAE4D6", hatchFill: "#DFD7C5", ink: "#111111", metaInk: "#423E37", edge: "#111111", lining: "#111111", perimeter: "#111111", badgeBg: "#141414", badgeInk: "#FAF7F0" },
        { name: "Lead Ink", fill: "#1F2429", hatchFill: "#2B3138", ink: "#F5F7FA", metaInk: "#C8D0DA", edge: "#111111", lining: "#111111", perimeter: "#111111", badgeBg: "#111417", badgeInk: "#F5F7FA" },
        { name: "Chalk Stock", fill: "#F7F3EA", hatchFill: "#ECE6D8", ink: "#111111", metaInk: "#47433B", edge: "#111111", lining: "#111111", perimeter: "#111111", badgeBg: "#DCD5C6", badgeInk: "#111111" },
        { name: "Signal Proof", fill: "#FCEAE6", hatchFill: "#F4DBD6", ink: "#1A1110", metaInk: "#54312C", edge: "#D92B18", lining: "#111111", perimeter: "#111111", badgeBg: "#111111", badgeInk: "#FAF7F0" },
        { name: "Archive Buff", fill: "#E5DEC9", hatchFill: "#D9D0B8", ink: "#111111", metaInk: "#423D32", edge: "#111111", lining: "#111111", perimeter: "#111111", badgeBg: "#111111", badgeInk: "#FAF7F0" },
      ],
      declined: { fill: "#EAE4D7", hatchFill: "#DFD8C8", ink: "#4D4941", metaInk: "#545047", perimeter: "#5C574D", edge: "#5C574D" },
      muted: { fill: "#EDE8DC", hatchFill: "#E2DCCD", ink: "#3D3A34", metaInk: "#4F4B43", perimeter: "#545047", edge: "#3D3A34" },
      draggingSource: { fill: "#E8E2D4", hatchFill: "#DDD6C6", ink: "#3D3A34", metaInk: "#524E46", perimeter: "#111111", edge: "#D92B18" },
      dragPreview: { fill: "#111111", ink: "#FAF7F0", metaInk: "#E8E2D5", border: "#D92B18" },
      slot: LIGHT_SLOT_THEME,
    },
    typography: {
      fontFamily: GROTESQUE_DISPLAY,
      dateHeaderFontFamily: GROTESQUE_DISPLAY,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 26,
      dayNumberWeight: 900,
      dayNumberTracking: "-0.05em",
      dayNumberClass: "text-[26px] font-black tracking-[-0.05em] leading-none",
      weekdayClass: "text-[10px] font-bold uppercase tracking-[0.14em]",
      use24HourLabels: false,
      todayHeaderStyle: "stendig-block",
    },
    canvas: {
      appBg: "#F4F0E6",
      appInk: "#111111",
      appMuted: "#4F4B43",
      headerBg: "#111111",
      headerInk: "#FAF7F0",
      headerMuted: "#C9C3B8",
      headerBorder: "#111111",
      headerControlBg: "rgba(250, 247, 240, 0.08)",
      headerControlHoverBg: "rgba(250, 247, 240, 0.16)",
      headerControlBorder: "rgba(250, 247, 240, 0.24)",
      headerFocusRing: "#FAF7F0",
      accountBarBg: "#1A1A1A",
      accountBarInk: "#FAF7F0",
      accountBarMuted: "#C7C1B6",
      accountControlBg: "rgba(250, 247, 240, 0.08)",
      accountControlHoverBg: "rgba(250, 247, 240, 0.16)",
      accountControlBorder: "rgba(250, 247, 240, 0.24)",
      gutterBg: "#EFEAE0",
      gutterInk: "#1A1917",
      gutterMuted: "#4F4B43",
      gutterBorder: "#111111",
      gridBg: "#F4F0E6",
      todayColumnBg: "#ECE5D5",
      weekendColumnBg: "#EFEAE0",
      offMonthCellBg: "#E6E0D2",
      stickyDayHeaderBg: "#111111",
      stickyDayHeaderInk: "#FAF7F0",
      stickyDayHeaderMuted: "#C9C3B8",
      todayBadgeBg: "#D92B18",
      todayBadgeInk: "#FFFDF9",
      todayWeekdayInk: "#FFFDF9",
      ctaBg: "#D92B18",
      ctaInk: "#FFFDF9",
      activeTabBg: "#FAF7F0",
      activeTabInk: "#111111",
      panelBg: "#FAF7F0",
      panelInk: "#111111",
      panelMuted: "#4F4B43",
      panelBorder: "#111111",
      subtleBg: "#EFEAE0",
      subtleHoverBg: "#E4DDD0",
      subtleBorder: "#8A8375",
      inputBg: "#FFFDF9",
      inputInk: "#111111",
      inputPlaceholder: "#5C574D",
      inputBorder: "#111111",
      selectedRowBg: "#111111",
      selectedRowInk: "#FAF7F0",
      selectedRowBorder: "#D92B18",
      toastBg: "#111111",
      toastInk: "#FAF7F0",
      toastBorder: "#111111",
      focusRing: "#D92B18",
      focusRingInner: "#FAF7F0",
    },
    geometry: {
      radiusPx: 0,
      cuffStyle: "stendig-frame",
      seamColor: "rgba(17, 17, 17, 0.24)",
      subSeamColor: "rgba(17, 17, 17, 0.10)",
      columnBorderColor: "rgba(17, 17, 17, 0.34)",
      showQuarterHourTicks: false,
      quarterTickColor: "rgba(17, 17, 17, 0.35)",
    },
    currentTime: {
      lineColor: "#D92B18",
      endpointBg: "#D92B18",
      endpointInk: "#FFFDF9",
      endpointStyle: "stendig-square",
      showGutterTimestampPill: false,
    },
    availability: {
      freeChamberThresholdMinutes: 0,
      freeChamberBg: "transparent",
      freeChamberBorder: "transparent",
      freeChamberInk: "#4F4B43",
      showFreeChamberLabel: false,
      showRileyDayRail: false,
      rileyOccupiedColor: "transparent",
      rileyFreeColor: "transparent",
      showConflictRail: false,
      conflictPrimaryColor: "#D92B18",
      conflictSecondaryColor: "#111111",
      showHeader24hSpectrum: false,
      monthDaySummary: "none",
    },
    texture: {
      tentativePattern: "diagonal-hatch",
      cardShadow: "none",
      offMonthHalftone: false,
    },
  },

  // V3 — HAISHOKU PRINT
  {
    id: "v3",
    code: "V3",
    name: "Haishoku Print",
    subtitle: "Sanzo Wada cross-hue bichromatic fills & inks on flax",
    inspiration: "Sanzo Wada A Dictionary of Color Combinations (1933–34)",
    favoritePartTitle: "Cross-hue bichromatic event ink & fill chords",
    favoritePartReason: "Deep Medici Blue ink on Pale Lemon and Cotinga Purple ink on Olive Buff replace monochrome pastel wash with crisp print contrast.",
    renderMode: "opaque-chord",
    isLightCanvas: true,
    palette: {
      chords: [
        { name: "Wada #241 Lemon × Medici", fill: "#FFF2B2", hatchFill: "#F5E498", ink: "#063E58", metaInk: "#1D5169", edge: "#D63B22", lining: "#547076", perimeter: "#756B5C", badgeBg: "#063E58", badgeInk: "#FFF9DB" },
        { name: "Wada #147 Celadon × Violet", fill: "#CBEAD9", hatchFill: "#B9DFCA", ink: "#1E0E3F", metaInk: "#3F2F61", edge: "#006B5E", lining: "#F27291", perimeter: "#617368", badgeBg: "#1E0E3F", badgeInk: "#E6FAF0" },
        { name: "Wada #332 Cameo × Slate Olive", fill: "#FAD8DC", hatchFill: "#F0C5CA", ink: "#1F2A1C", metaInk: "#3A4A36", edge: "#9E2822", lining: "#489B6E", perimeter: "#7A6466", badgeBg: "#1F2A1C", badgeInk: "#FFF0F2" },
        { name: "Wada #348 Olive Buff × Cotinga", fill: "#DFE2B6", hatchFill: "#D1D5A1", ink: "#46103C", metaInk: "#5E2553", edge: "#9E5B16", lining: "#253122", perimeter: "#6E6F54", badgeBg: "#46103C", badgeInk: "#F6F7E4" },
        { name: "Wada #343 Ivory × Vandar Blue", fill: "#EBD3A2", hatchFill: "#DEC28B", ink: "#073B54", metaInk: "#1E4F68", edge: "#AE5224", lining: "#635A3A", perimeter: "#756548", badgeBg: "#073B54", badgeInk: "#FDF3DC" },
        { name: "Medici Mist × Vandyke", fill: "#D8E4EC", hatchFill: "#C6D6E0", ink: "#3D1822", metaInk: "#5E2F3B", edge: "#2B5B73", lining: "#BB7125", perimeter: "#626E75", badgeBg: "#3D1822", badgeInk: "#EEF6FA" },
        { name: "Ochraceous × Dusky Pine", fill: "#F6E2CC", hatchFill: "#EBD0B3", ink: "#17332C", metaInk: "#2C5248", edge: "#C55347", lining: "#555832", perimeter: "#786856", badgeBg: "#17332C", badgeInk: "#FDF2E6" },
        { name: "Aconite Mist × Cossack", fill: "#E4DCF0", hatchFill: "#D4C9E4", ink: "#253122", metaInk: "#3E4F3A", edge: "#6D336E", lining: "#BB7125", perimeter: "#6D6678", badgeBg: "#253122", badgeInk: "#F4F0FA" },
      ],
      declined: { fill: "#E5DAC6", hatchFill: "#DAD0BC", ink: "#52463A", metaInk: "#594D40", perimeter: "#756B5C", edge: "#827463" },
      muted: { fill: "#E8DEC9", hatchFill: "#DDD2BC", ink: "#42372D", metaInk: "#54473B", perimeter: "#756B5C", edge: "#6E6050" },
      draggingSource: { fill: "#E3D8C3", hatchFill: "#D8CCB6", ink: "#473B30", metaInk: "#57493C", perimeter: "#9E2822", edge: "#D63B22" },
      dragPreview: { fill: "#1E0E3F", ink: "#FFF2B2", metaInk: "#CBEAD9", border: "#D63B22" },
      slot: LIGHT_SLOT_THEME,
    },
    typography: {
      fontFamily: SANS_STACK,
      dateHeaderFontFamily: EDITORIAL_SERIF,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 22,
      dayNumberWeight: 700,
      dayNumberTracking: "-0.025em",
      dayNumberClass: "text-[22px] font-bold tracking-tight leading-none",
      weekdayClass: "text-[11px] font-semibold italic tracking-wide",
      use24HourLabels: false,
      todayHeaderStyle: "architectural-plate",
    },
    canvas: {
      appBg: "#EFE6D5",
      appInk: "#231B15",
      appMuted: "#574A3E",
      headerBg: "#E3D6BE",
      headerInk: "#231B15",
      headerMuted: "#54463A",
      headerBorder: "#A39377",
      headerControlBg: "rgba(255, 251, 242, 0.55)",
      headerControlHoverBg: "rgba(255, 251, 242, 0.85)",
      headerControlBorder: "rgba(92, 75, 55, 0.35)",
      headerFocusRing: "#063E58",
      accountBarBg: "#E8DEC9",
      accountBarInk: "#231B15",
      accountBarMuted: "#574A3E",
      accountControlBg: "rgba(255, 251, 242, 0.55)",
      accountControlHoverBg: "rgba(255, 251, 242, 0.85)",
      accountControlBorder: "rgba(92, 75, 55, 0.35)",
      gutterBg: "#EAE0CD",
      gutterInk: "#2B211A",
      gutterMuted: "#574A3E",
      gutterBorder: "#A39377",
      gridBg: "#EFE6D5",
      todayColumnBg: "#E6D9C0",
      weekendColumnBg: "#EAE0CD",
      offMonthCellBg: "#E2D6BF",
      stickyDayHeaderBg: "#E5D8C1",
      stickyDayHeaderInk: "#231B15",
      stickyDayHeaderMuted: "#54463A",
      todayBadgeBg: "#9E2822",
      todayBadgeInk: "#FFF9F2",
      todayWeekdayInk: "#82241F",
      ctaBg: "#063E58",
      ctaInk: "#FFF6D6",
      activeTabBg: "#1E0E3F",
      activeTabInk: "#FFF2B2",
      panelBg: "#F7F0E2",
      panelInk: "#231B15",
      panelMuted: "#574A3E",
      panelBorder: "#756B5C",
      subtleBg: "#ECE3D0",
      subtleHoverBg: "#E2D6BE",
      subtleBorder: "#9C8D77",
      inputBg: "#FFFDF8",
      inputInk: "#231B15",
      inputPlaceholder: "#6B5D4F",
      inputBorder: "#8A7B66",
      selectedRowBg: "#063E58",
      selectedRowInk: "#FFF6D6",
      selectedRowBorder: "#D63B22",
      toastBg: "#1E0E3F",
      toastInk: "#FFF6D6",
      toastBorder: "#6D336E",
      focusRing: "#063E58",
      focusRingInner: "#FFFDF8",
    },
    geometry: {
      radiusPx: 3,
      cuffStyle: "wada-print",
      seamColor: "rgba(92, 75, 55, 0.22)",
      subSeamColor: "rgba(92, 75, 55, 0.10)",
      columnBorderColor: "rgba(92, 75, 55, 0.26)",
      showQuarterHourTicks: false,
      quarterTickColor: "rgba(92, 75, 55, 0.32)",
    },
    currentTime: {
      lineColor: "#B82918",
      endpointBg: "#B82918",
      endpointInk: "#FFF8F0",
      endpointStyle: "dot",
      showGutterTimestampPill: false,
    },
    availability: {
      freeChamberThresholdMinutes: 0,
      freeChamberBg: "transparent",
      freeChamberBorder: "transparent",
      freeChamberInk: "#574A3E",
      showFreeChamberLabel: false,
      showRileyDayRail: false,
      rileyOccupiedColor: "transparent",
      rileyFreeColor: "transparent",
      showConflictRail: false,
      conflictPrimaryColor: "#B82918",
      conflictSecondaryColor: "#063E58",
      showHeader24hSpectrum: false,
      monthDaySummary: "none",
    },
    texture: {
      tentativePattern: "diagonal-hatch",
      cardShadow: "0 1px 0 rgba(70, 52, 32, 0.16)",
      offMonthHalftone: false,
    },
  },

  // V4 — KASANE SILK
  {
    id: "v4",
    code: "V4",
    name: "Kasane Silk",
    subtitle: "Heian three-layer court silk robes & exposed linings",
    inspiration: "Heian-period Kasane no Irome seasonal layered silk garments (omote + ura)",
    favoritePartTitle: "Three-part omote/ura layered silk cuff & top hem",
    favoritePartReason: "Exposing an acidic willow or yamabuki-gold inner silk lining beside a deep plum or pine body creates jewel-box depth in 5 pixels.",
    renderMode: "opaque-chord",
    isLightCanvas: false,
    palette: {
      chords: [
        { name: "Kōbai-gasane (Red Plum / Willow)", fill: "#361626", hatchFill: "#421C2F", ink: "#FCEBF1", metaInk: "#E6BFD0", edge: "#F27291", lining: "#A8E070", perimeter: "#9E5C76", badgeBg: "#220D17", badgeInk: "#FCEBF1" },
        { name: "Matsu-gasane (Pine / Persimmon)", fill: "#152A21", hatchFill: "#1B362A", ink: "#E8F8F0", metaInk: "#B4DEC9", edge: "#48B884", lining: "#FF7857", perimeter: "#4A8C6F", badgeBg: "#0C1A14", badgeInk: "#E8F8F0" },
        { name: "Shion-gasane (Aster / Yamabuki)", fill: "#241B3F", hatchFill: "#2D224D", ink: "#F1ECFF", metaInk: "#C6BBE8", edge: "#9D7BFF", lining: "#F7C948", perimeter: "#7660B8", badgeBg: "#161029", badgeInk: "#F1ECFF" },
        { name: "Koori-gasane (Ice / Camellia)", fill: "#132638", hatchFill: "#193147", ink: "#E9F5FD", metaInk: "#B3D4EA", edge: "#52B2E8", lining: "#FF7A9E", perimeter: "#4A7FA3", badgeBg: "#0B1824", badgeInk: "#E9F5FD" },
        { name: "Kuchiba (Autumn Leaf / Celadon)", fill: "#2E1F14", hatchFill: "#3A271A", ink: "#FFF4EB", metaInk: "#E3C7B1", edge: "#E88B48", lining: "#7CD4B8", perimeter: "#8F6343", badgeBg: "#1D130C", badgeInk: "#FFF4EB" },
        { name: "Fuji-gasane (Wisteria / Sprout)", fill: "#2B1633", hatchFill: "#361C40", ink: "#FBEBFF", metaInk: "#DFBEEB", edge: "#D975F5", lining: "#C9E858", perimeter: "#9B62B0", badgeBg: "#1B0D21", badgeInk: "#FBEBFF" },
        { name: "Yanagi-gasane (Willow / Peach)", fill: "#1E2816", hatchFill: "#27331D", ink: "#F2FAE8", metaInk: "#C5DCB0", edge: "#9AD954", lining: "#FF8099", perimeter: "#658547", badgeBg: "#121A0D", badgeInk: "#F2FAE8" },
        { name: "Kakitsubata (Iris / Amber)", fill: "#182038", hatchFill: "#1F2947", ink: "#EDF1FF", metaInk: "#BAC6EB", edge: "#7094FF", lining: "#F5B84E", perimeter: "#576CA8", badgeBg: "#0E1424", badgeInk: "#EDF1FF" },
      ],
      declined: { fill: "#211C2A", hatchFill: "#292334", ink: "#B4ABC4", metaInk: "#A197B3", perimeter: "#6A5F7D", edge: "#857999" },
      muted: { fill: "#1F1A28", hatchFill: "#272132", ink: "#C6BDD6", metaInk: "#ACA2BF", perimeter: "#6E6382", edge: "#9185A6" },
      draggingSource: { fill: "#251E30", hatchFill: "#2E253B", ink: "#CBC2DB", metaInk: "#B2A8C4", perimeter: "#F27291", edge: "#A8E070" },
      dragPreview: { fill: "#361626", ink: "#FCEBF1", metaInk: "#D9F5B8", border: "#A8E070" },
      slot: DARK_SLOT_THEME,
    },
    typography: {
      fontFamily: SANS_STACK,
      dateHeaderFontFamily: EDITORIAL_SERIF,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 20,
      dayNumberWeight: 600,
      dayNumberTracking: "-0.025em",
      dayNumberClass: "text-[20px] font-semibold tracking-tight leading-none",
      weekdayClass: "text-[11px] font-medium uppercase tracking-[0.12em]",
      use24HourLabels: false,
      todayHeaderStyle: "halo",
    },
    canvas: {
      appBg: "#191520",
      appInk: "#F4EFFA",
      appMuted: "#B8AFC7",
      headerBg: "#211C2B",
      headerInk: "#F4EFFA",
      headerMuted: "#C2B9D1",
      headerBorder: "#3A314A",
      headerControlBg: "rgba(244, 239, 250, 0.06)",
      headerControlHoverBg: "rgba(242, 114, 145, 0.16)",
      headerControlBorder: "rgba(244, 239, 250, 0.18)",
      headerFocusRing: "#A8E070",
      accountBarBg: "#1C1725",
      accountBarInk: "#EFE9F7",
      accountBarMuted: "#B8AFC7",
      accountControlBg: "rgba(244, 239, 250, 0.06)",
      accountControlHoverBg: "rgba(242, 114, 145, 0.15)",
      accountControlBorder: "rgba(244, 239, 250, 0.18)",
      gutterBg: "#17131E",
      gutterInk: "#C9C0D9",
      gutterMuted: "#A89EB8",
      gutterBorder: "#352C45",
      gridBg: "#191520",
      todayColumnBg: "#231D2E",
      weekendColumnBg: "#16121C",
      offMonthCellBg: "#130F19",
      stickyDayHeaderBg: "#211C2B",
      stickyDayHeaderInk: "#F4EFFA",
      stickyDayHeaderMuted: "#C2B9D1",
      todayBadgeBg: "#F27291",
      todayBadgeInk: "#1F0A12",
      todayWeekdayInk: "#FF9EB5",
      ctaBg: "#F27291",
      ctaInk: "#1F0A12",
      activeTabBg: "#361626",
      activeTabInk: "#FCEBF1",
      panelBg: "#221C2C",
      panelInk: "#F4EFFA",
      panelMuted: "#B8AFC7",
      panelBorder: "#594B70",
      subtleBg: "rgba(244, 239, 250, 0.05)",
      subtleHoverBg: "rgba(242, 114, 145, 0.14)",
      subtleBorder: "rgba(244, 239, 250, 0.16)",
      inputBg: "#15111C",
      inputInk: "#F4EFFA",
      inputPlaceholder: "#9E94B0",
      inputBorder: "#594B70",
      selectedRowBg: "#361626",
      selectedRowInk: "#FCEBF1",
      selectedRowBorder: "#F27291",
      toastBg: "#272033",
      toastInk: "#F4EFFA",
      toastBorder: "#6C5B87",
      focusRing: "#A8E070",
      focusRingInner: "#191520",
    },
    geometry: {
      radiusPx: 6,
      cuffStyle: "kasane-dual",
      seamColor: "rgba(230, 210, 245, 0.12)",
      subSeamColor: "rgba(230, 210, 245, 0.05)",
      columnBorderColor: "rgba(230, 210, 245, 0.14)",
      showQuarterHourTicks: false,
      quarterTickColor: "rgba(230, 210, 245, 0.22)",
    },
    currentTime: {
      lineColor: "#FF7A9E",
      endpointBg: "#FF7A9E",
      endpointInk: "#1F0911",
      endpointStyle: "dot",
      showGutterTimestampPill: false,
    },
    availability: {
      freeChamberThresholdMinutes: 0,
      freeChamberBg: "transparent",
      freeChamberBorder: "transparent",
      freeChamberInk: "#B8AFC7",
      showFreeChamberLabel: false,
      showRileyDayRail: false,
      rileyOccupiedColor: "transparent",
      rileyFreeColor: "transparent",
      showConflictRail: false,
      conflictPrimaryColor: "#FF7A9E",
      conflictSecondaryColor: "#F7C948",
      showHeader24hSpectrum: false,
      monthDaySummary: "none",
    },
    texture: {
      tentativePattern: "silk-weave",
      cardShadow: "0 2px 6px rgba(8, 5, 14, 0.45)",
      offMonthHalftone: false,
    },
  },

  // V5 — CASA GILARDI
  {
    id: "v5",
    code: "V5",
    name: "Casa Gilardi",
    subtitle: "Bougainvillea lintel, marigold corridor & pool cerulean Today",
    inspiration: "Luis Barragán Casa Gilardi (1976) & Le Corbusier Polychromie Architecturale",
    favoritePartTitle: "Dramatic architectural outer planes framing a serene working surface",
    favoritePartReason: "Puts high-voltage Mexican pink and marigold in the surrounding architectural frame so the working schedule stays calm for 8 hours.",
    renderMode: "opaque-chord",
    isLightCanvas: true,
    palette: {
      chords: [
        { name: "Gilardi Pool Cobalt", fill: "#1E355E", hatchFill: "#264170", ink: "#F7FAFF", metaInk: "#C7D8F5", edge: "#F2AE1C", lining: "#E03E80", perimeter: "#152645", badgeBg: "#12213D", badgeInk: "#EDF4FF" },
        { name: "Alabaster Stucco", fill: "#FFF8EE", hatchFill: "#F3E9DA", ink: "#1A1410", metaInk: "#544337", edge: "#B81458", lining: "#1E355E", perimeter: "#786858", badgeBg: "#1A1410", badgeInk: "#FFF8EE" },
        { name: "Tacubaya Terracotta", fill: "#F7DEC9", hatchFill: "#ECCDB3", ink: "#291409", metaInk: "#57301C", edge: "#B84318", lining: "#1E355E", perimeter: "#805E47", badgeBg: "#291409", badgeInk: "#FDEEE2" },
        { name: "Pedregal Agave", fill: "#DCECE5", hatchFill: "#CBE0D7", ink: "#0E2920", metaInk: "#284F42", edge: "#187358", lining: "#F2AE1C", perimeter: "#56786B", badgeBg: "#0E2920", badgeInk: "#E8F7F0" },
        { name: "Bougainvillea Shadow", fill: "#3B162B", hatchFill: "#4A1C36", ink: "#FFF2F8", metaInk: "#E6BED2", edge: "#F2AE1C", lining: "#5EC8E8", perimeter: "#290E1D", badgeBg: "#240B19", badgeInk: "#FFF2F8" },
        { name: "Ochre Corridor", fill: "#F9EBB8", hatchFill: "#EFE0A3", ink: "#241605", metaInk: "#543B16", edge: "#B81458", lining: "#1E355E", perimeter: "#7D6B38", badgeBg: "#241605", badgeInk: "#FFF7DB" },
        { name: "Skylight Cerulean", fill: "#DCE9F7", hatchFill: "#CADCEB", ink: "#102138", metaInk: "#2E486B", edge: "#1E4E8C", lining: "#B81458", perimeter: "#586F8A", badgeBg: "#102138", badgeInk: "#EDF5FF" },
        { name: "Volcanic Limestone", fill: "#EDE2D5", hatchFill: "#E0D2C1", ink: "#211912", metaInk: "#524336", edge: "#7A4B2A", lining: "#B81458", perimeter: "#786958", badgeBg: "#211912", badgeInk: "#FAF3EB" },
      ],
      declined: { fill: "#EDE4D7", hatchFill: "#E2D7C8", ink: "#52483E", metaInk: "#594E43", perimeter: "#7D7062", edge: "#8A7B6C" },
      muted: { fill: "#F2EAE0", hatchFill: "#E6DDD1", ink: "#3F372F", metaInk: "#52473D", perimeter: "#7D7062", edge: "#6E6154" },
      draggingSource: { fill: "#EAE0D3", hatchFill: "#DFD3C4", ink: "#473D34", metaInk: "#574B40", perimeter: "#B81458", edge: "#F2AE1C" },
      dragPreview: { fill: "#B81458", ink: "#FFF7FA", metaInk: "#FFE0EC", border: "#1E355E" },
      slot: LIGHT_SLOT_THEME,
    },
    typography: {
      fontFamily: GROTESQUE_DISPLAY,
      dateHeaderFontFamily: GROTESQUE_DISPLAY,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 22,
      dayNumberWeight: 800,
      dayNumberTracking: "-0.025em",
      dayNumberClass: "text-[22px] font-extrabold tracking-tight leading-none",
      weekdayClass: "text-[10px] font-bold uppercase tracking-[0.15em]",
      use24HourLabels: false,
      todayHeaderStyle: "architectural-plate",
    },
    canvas: {
      appBg: "#FAF5EC",
      appInk: "#181512",
      appMuted: "#574E45",
      headerBg: "#B81458",
      headerInk: "#FFF7FA",
      headerMuted: "#FFD6E6",
      headerBorder: "#8F0E44",
      headerControlBg: "rgba(255, 247, 250, 0.14)",
      headerControlHoverBg: "rgba(255, 247, 250, 0.24)",
      headerControlBorder: "rgba(255, 247, 250, 0.34)",
      headerFocusRing: "#FFF7FA",
      accountBarBg: "#991049",
      accountBarInk: "#FFF7FA",
      accountBarMuted: "#FFD6E6",
      accountControlBg: "rgba(255, 247, 250, 0.14)",
      accountControlHoverBg: "rgba(255, 247, 250, 0.24)",
      accountControlBorder: "rgba(255, 247, 250, 0.32)",
      gutterBg: "#F2AE1C",
      gutterInk: "#1F1300",
      gutterMuted: "#4A3000",
      gutterBorder: "#C78B0A",
      gridBg: "#FAF5EC",
      todayColumnBg: "#E1EFFA",
      weekendColumnBg: "#EFE5D6",
      offMonthCellBg: "#E8DDD0",
      stickyDayHeaderBg: "#F5ECE0",
      stickyDayHeaderInk: "#181512",
      stickyDayHeaderMuted: "#574E45",
      todayBadgeBg: "#1E355E",
      todayBadgeInk: "#F7FAFF",
      todayWeekdayInk: "#152C54",
      ctaBg: "#1E355E",
      ctaInk: "#FFFFFF",
      activeTabBg: "#FFF7FA",
      activeTabInk: "#8F0E44",
      panelBg: "#FFFDF9",
      panelInk: "#181512",
      panelMuted: "#574E45",
      panelBorder: "#786858",
      subtleBg: "#F4EDE2",
      subtleHoverBg: "#EAE0D0",
      subtleBorder: "#A3927F",
      inputBg: "#FFFFFF",
      inputInk: "#181512",
      inputPlaceholder: "#6B6055",
      inputBorder: "#8A7A68",
      selectedRowBg: "#1E355E",
      selectedRowInk: "#F7FAFF",
      selectedRowBorder: "#B81458",
      toastBg: "#1E355E",
      toastInk: "#FFF7FA",
      toastBorder: "#F2AE1C",
      focusRing: "#1E355E",
      focusRingInner: "#FFFDF9",
    },
    geometry: {
      radiusPx: 2,
      cuffStyle: "barragan-slab",
      seamColor: "rgba(94, 73, 52, 0.20)",
      subSeamColor: "rgba(94, 73, 52, 0.08)",
      columnBorderColor: "rgba(94, 73, 52, 0.28)",
      showQuarterHourTicks: false,
      quarterTickColor: "rgba(31, 19, 0, 0.42)",
    },
    currentTime: {
      lineColor: "#B81458",
      endpointBg: "#B81458",
      endpointInk: "#FFF7FA",
      endpointStyle: "stendig-square",
      showGutterTimestampPill: false,
    },
    availability: {
      freeChamberThresholdMinutes: 0,
      freeChamberBg: "transparent",
      freeChamberBorder: "transparent",
      freeChamberInk: "#574E45",
      showFreeChamberLabel: false,
      showRileyDayRail: false,
      rileyOccupiedColor: "transparent",
      rileyFreeColor: "transparent",
      showConflictRail: false,
      conflictPrimaryColor: "#B81458",
      conflictSecondaryColor: "#1E355E",
      showHeader24hSpectrum: false,
      monthDaySummary: "none",
    },
    texture: {
      tentativePattern: "diagonal-hatch",
      cardShadow: "2px 2px 0 rgba(30, 53, 94, 0.14)",
      offMonthHalftone: false,
    },
  },

  // V6 — MAREY HORAIRES
  {
    id: "v6",
    code: "V6",
    name: "Marey Horaires",
    subtitle: "Petrol instrument ruler, 24h departure type & orange ticks",
    inspiration: "Étienne-Jules Marey 1878 Railway Timetables, Matthew Carter Bell Centennial & Swiss SBB",
    favoritePartTitle: "Petrol instrument ruler with quarter-hour ticks & tabular time hierarchy",
    favoritePartReason: "Turns the vertical time gutter into a precision railway instrument where 15-minute slots align optically at a glance.",
    renderMode: "opaque-chord",
    isLightCanvas: true,
    palette: {
      chords: [
        { name: "Petrol Command", fill: "#142229", hatchFill: "#1C2E38", ink: "#F2F6F7", metaInk: "#B8C9D0", edge: "#FF6B35", lining: "#38BDF8", perimeter: "#142229", badgeBg: "#0B1418", badgeInk: "#FFEDE6" },
        { name: "Dispatch Plate", fill: "#F7F8F5", hatchFill: "#EAECE6", ink: "#121C21", metaInk: "#3F4F57", edge: "#142229", lining: "#D93D0B", perimeter: "#54656E", badgeBg: "#142229", badgeInk: "#F7F8F5" },
        { name: "Signal Departure", fill: "#FBE6DC", hatchFill: "#F0D5C8", ink: "#261109", metaInk: "#572E1F", edge: "#D93D0B", lining: "#142229", perimeter: "#875946", badgeBg: "#261109", badgeInk: "#FFF0E8" },
        { name: "Telemetry Cyan", fill: "#DAE8EC", hatchFill: "#C9DBE0", ink: "#0D2229", metaInk: "#2B4D59", edge: "#0C6980", lining: "#FF6B35", perimeter: "#4F6E78", badgeBg: "#0D2229", badgeInk: "#EBF7FA" },
        { name: "Alpine Semaphore", fill: "#E6ECE2", hatchFill: "#D8E0D3", ink: "#142118", metaInk: "#3B5242", edge: "#246B47", lining: "#142229", perimeter: "#58705E", badgeBg: "#142118", badgeInk: "#F0F7EC" },
        { name: "Locomotive Slate", fill: "#22252E", hatchFill: "#2C303B", ink: "#F4F6FA", metaInk: "#C0C7D6", edge: "#F5B700", lining: "#FF6B35", perimeter: "#181B22", badgeBg: "#12141A", badgeInk: "#FFF6D6" },
        { name: "Brass Chrono", fill: "#F4ECD6", hatchFill: "#E8DEC2", ink: "#211A08", metaInk: "#544622", edge: "#9E6B00", lining: "#142229", perimeter: "#786943", badgeBg: "#211A08", badgeInk: "#FDF6E2" },
        { name: "Night Sleeper", fill: "#E6E2EE", hatchFill: "#D7D1E3", ink: "#1B1629", metaInk: "#473E5E", edge: "#5A3E99", lining: "#D93D0B", perimeter: "#655C7A", badgeBg: "#1B1629", badgeInk: "#F3F0FA" },
      ],
      declined: { fill: "#DADCD6", hatchFill: "#CFD1CB", ink: "#455158", metaInk: "#4D5A61", perimeter: "#68767D", edge: "#68767D" },
      muted: { fill: "#DFE1DB", hatchFill: "#D4D6D0", ink: "#344148", metaInk: "#46545C", perimeter: "#68767D", edge: "#526068" },
      draggingSource: { fill: "#D7DBD5", hatchFill: "#CCD0CA", ink: "#3A474E", metaInk: "#4A5860", perimeter: "#D93D0B", edge: "#D93D0B" },
      dragPreview: { fill: "#142229", ink: "#F7F8F5", metaInk: "#FFB89E", border: "#FF6B35" },
      slot: LIGHT_SLOT_THEME,
    },
    typography: {
      fontFamily: SANS_STACK,
      dateHeaderFontFamily: TECHNICAL_MONO,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 19,
      dayNumberWeight: 700,
      dayNumberTracking: "-0.04em",
      dayNumberClass: "text-[19px] font-bold tracking-[-0.04em] leading-none",
      weekdayClass: "text-[10px] font-bold uppercase tracking-[0.16em]",
      use24HourLabels: true,
      todayHeaderStyle: "architectural-plate",
    },
    canvas: {
      appBg: "#E6E7E2",
      appInk: "#121C21",
      appMuted: "#44535B",
      headerBg: "#142026",
      headerInk: "#F2F4F3",
      headerMuted: "#B2C0C7",
      headerBorder: "#0C1418",
      headerControlBg: "rgba(242, 244, 243, 0.08)",
      headerControlHoverBg: "rgba(242, 244, 243, 0.16)",
      headerControlBorder: "rgba(242, 244, 243, 0.24)",
      headerFocusRing: "#FF8B60",
      accountBarBg: "#1A2830",
      accountBarInk: "#F2F4F3",
      accountBarMuted: "#B2C0C7",
      accountControlBg: "rgba(242, 244, 243, 0.08)",
      accountControlHoverBg: "rgba(242, 244, 243, 0.16)",
      accountControlBorder: "rgba(242, 244, 243, 0.24)",
      gutterBg: "#142026",
      gutterInk: "#F2F6F7",
      gutterMuted: "#A9BAC2",
      gutterBorder: "#0C1418",
      gridBg: "#E6E7E2",
      todayColumnBg: "#DAE2DF",
      weekendColumnBg: "#DFE0DB",
      offMonthCellBg: "#D7D9D3",
      stickyDayHeaderBg: "#18262E",
      stickyDayHeaderInk: "#F2F4F3",
      stickyDayHeaderMuted: "#B2C0C7",
      todayBadgeBg: "#C43406",
      todayBadgeInk: "#FFF9F6",
      todayWeekdayInk: "#FF9875",
      ctaBg: "#C43406",
      ctaInk: "#FFF9F6",
      activeTabBg: "#FF6B35",
      activeTabInk: "#12181C",
      panelBg: "#F4F5F2",
      panelInk: "#121C21",
      panelMuted: "#44535B",
      panelBorder: "#54656E",
      subtleBg: "#E7E9E4",
      subtleHoverBg: "#DADDD7",
      subtleBorder: "#83929A",
      inputBg: "#FFFFFF",
      inputInk: "#121C21",
      inputPlaceholder: "#54656E",
      inputBorder: "#6C7D87",
      selectedRowBg: "#142026",
      selectedRowInk: "#F2F4F3",
      selectedRowBorder: "#FF6B35",
      toastBg: "#142026",
      toastInk: "#F2F4F3",
      toastBorder: "#FF6B35",
      focusRing: "#C43406",
      focusRingInner: "#F7F8F5",
    },
    geometry: {
      radiusPx: 1,
      cuffStyle: "marey-plate",
      seamColor: "rgba(20, 32, 38, 0.24)",
      subSeamColor: "rgba(20, 32, 38, 0.11)",
      columnBorderColor: "rgba(20, 32, 38, 0.30)",
      showQuarterHourTicks: true,
      quarterTickColor: "#FF6B35",
    },
    currentTime: {
      lineColor: "#C43406",
      endpointBg: "#C43406",
      endpointInk: "#FFF9F6",
      endpointStyle: "stendig-square",
      showGutterTimestampPill: true,
    },
    availability: {
      freeChamberThresholdMinutes: 0,
      freeChamberBg: "transparent",
      freeChamberBorder: "transparent",
      freeChamberInk: "#44535B",
      showFreeChamberLabel: false,
      showRileyDayRail: false,
      rileyOccupiedColor: "transparent",
      rileyFreeColor: "transparent",
      showConflictRail: false,
      conflictPrimaryColor: "#C73506",
      conflictSecondaryColor: "#142026",
      showHeader24hSpectrum: false,
      monthDaySummary: "none",
    },
    texture: {
      tentativePattern: "diagonal-hatch",
      cardShadow: "none",
      offMonthHalftone: false,
    },
  },

  // V7 — BREATHING DAYLIGHT
  {
    id: "v7",
    code: "V7",
    name: "Breathing Daylight",
    subtitle: "Displayed-hour dawn, noon, dusk & nocturne sky fields",
    inspiration: "Hella Jongerius Breathing Colour (Morning / Noon / Evening) & Goethe Coloured Shadows",
    favoritePartTitle: "Displayed-hour diurnal sky progression with opaque pigment card backings",
    favoritePartReason: "You immediately feel whether you are looking at 8 AM dawn, 1 PM celadon noon, or 6 PM amber dusk before reading a single timestamp.",
    renderMode: "opaque-chord",
    isLightCanvas: true,
    palette: {
      chords: [
        { name: "Morning Pearl × Outremer", fill: "#FFFDF9", hatchFill: "#F2EFE8", ink: "#172038", metaInk: "#434F6E", edge: "#E05A36", lining: "#395A8E", perimeter: "#5F6687", badgeBg: "#172038", badgeInk: "#FFFDF9" },
        { name: "Nocturne Indigo × Apricot", fill: "#1E2642", hatchFill: "#263052", ink: "#F7F4EC", metaInk: "#C4CCE6", edge: "#F5A65B", lining: "#7CD4B8", perimeter: "#7D89B8", badgeBg: "#12172B", badgeInk: "#F7F4EC" },
        { name: "Noon Celadon × Deep Pine", fill: "#E7F3EC", hatchFill: "#D7E8DE", ink: "#102920", metaInk: "#2D5244", edge: "#1E7A5C", lining: "#D63864", perimeter: "#517868", badgeBg: "#102920", badgeInk: "#EBF7F0" },
        { name: "Gloaming Rose × Aubergine", fill: "#FCEAE3", hatchFill: "#F2DBD2", ink: "#2B1418", metaInk: "#5C3139", edge: "#C43C58", lining: "#2B5B84", perimeter: "#875862", badgeBg: "#2B1418", badgeInk: "#FFF0EB" },
        { name: "Sunlit Ochre × Ultramarine", fill: "#F7EED7", hatchFill: "#ECE0C3", ink: "#241A08", metaInk: "#544221", edge: "#B86B14", lining: "#284B7A", perimeter: "#786847", badgeBg: "#241A08", badgeInk: "#FFF8E6" },
        { name: "Horizon Cerulean", fill: "#E3ECF7", hatchFill: "#D2DFEE", ink: "#112136", metaInk: "#304969", edge: "#28588C", lining: "#E05A36", perimeter: "#566E8C", badgeBg: "#112136", badgeInk: "#EDF4FC" },
        { name: "Twilight Plum × Mint", fill: "#2E1D3A", hatchFill: "#3A254A", ink: "#FAF0FF", metaInk: "#DAC2E8", edge: "#F28CA8", lining: "#8CE0C8", perimeter: "#8E73A8", badgeBg: "#1C1124", badgeInk: "#FAF0FF" },
        { name: "Lavender Mist", fill: "#EAE6F5", hatchFill: "#DAD4EB", ink: "#1D1633", metaInk: "#473D66", edge: "#6642A6", lining: "#D66838", perimeter: "#685E8A", badgeBg: "#1D1633", badgeInk: "#F4F0FC" },
      ],
      declined: { fill: "#EAECE8", hatchFill: "#DFE2DD", ink: "#474E63", metaInk: "#50576E", perimeter: "#6A7192", edge: "#6A7192" },
      muted: { fill: "#EFF1ED", hatchFill: "#E4E7E2", ink: "#373E52", metaInk: "#485069", perimeter: "#6A7192", edge: "#5B6280" },
      draggingSource: { fill: "#E6E9E4", hatchFill: "#DBDEDA", ink: "#41485C", metaInk: "#4F576E", perimeter: "#C43C58", edge: "#E05A36" },
      dragPreview: { fill: "#1D2238", ink: "#FFFDF9", metaInk: "#FAD2B8", border: "#F5A65B" },
      slot: LIGHT_SLOT_THEME,
    },
    typography: {
      fontFamily: SANS_STACK,
      dateHeaderFontFamily: EDITORIAL_SERIF,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 21,
      dayNumberWeight: 700,
      dayNumberTracking: "-0.025em",
      dayNumberClass: "text-[21px] font-bold tracking-tight leading-none",
      weekdayClass: "text-[10px] font-semibold uppercase tracking-[0.13em]",
      use24HourLabels: false,
      todayHeaderStyle: "pill",
    },
    canvas: {
      appBg: "#F5F7F4",
      appInk: "#1A1E2E",
      appMuted: "#495069",
      headerBg: "#1D2238",
      headerInk: "#F7F5F0",
      headerMuted: "#C2C8E0",
      headerBorder: "#2E3554",
      headerControlBg: "rgba(247, 245, 240, 0.08)",
      headerControlHoverBg: "rgba(247, 245, 240, 0.16)",
      headerControlBorder: "rgba(247, 245, 240, 0.22)",
      headerFocusRing: "#F5A65B",
      accountBarBg: "#232942",
      accountBarInk: "#F7F5F0",
      accountBarMuted: "#C2C8E0",
      accountControlBg: "rgba(247, 245, 240, 0.08)",
      accountControlHoverBg: "rgba(247, 245, 240, 0.16)",
      accountControlBorder: "rgba(247, 245, 240, 0.22)",
      gutterBg: "#F5F7F4",
      gutterInk: "#1F2538",
      gutterMuted: "#495069",
      gutterBorder: "#C5CBD9",
      gridBg: "#F5F7F4",
      todayColumnBg: "rgba(57, 90, 142, 0.06)",
      weekendColumnBg: "rgba(29, 34, 56, 0.025)",
      offMonthCellBg: "#E7EAE6",
      stickyDayHeaderBg: "#1D2238",
      stickyDayHeaderInk: "#F7F5F0",
      stickyDayHeaderMuted: "#C2C8E0",
      todayBadgeBg: "#F5A65B",
      todayBadgeInk: "#1A1410",
      todayWeekdayInk: "#F9C796",
      ctaBg: "#B83B1A",
      ctaInk: "#FFFDF9",
      activeTabBg: "#F5A65B",
      activeTabInk: "#181410",
      panelBg: "#FFFDF9",
      panelInk: "#1A1E2E",
      panelMuted: "#495069",
      panelBorder: "#6A7192",
      subtleBg: "#EDF0EC",
      subtleHoverBg: "#E1E6E0",
      subtleBorder: "#969DB8",
      inputBg: "#FFFFFF",
      inputInk: "#1A1E2E",
      inputPlaceholder: "#5D6580",
      inputBorder: "#7E86A6",
      selectedRowBg: "#1D2238",
      selectedRowInk: "#FFFDF9",
      selectedRowBorder: "#F5A65B",
      toastBg: "#1D2238",
      toastInk: "#FFFDF9",
      toastBorder: "#F5A65B",
      focusRing: "#0D7A68",
      focusRingInner: "#FFFDF9",
      hourBands: [
        { startHour: 0, endHour: 6, label: "Nocturne", bg: "#1B1F36", gutterBg: "#171B30", gutterInk: "#E6ECFF", gutterMuted: "#AEB9DE", seamColor: "rgba(230,236,255,0.13)", subSeamColor: "rgba(230,236,255,0.06)" },
        { startHour: 6, endHour: 10, label: "Dawn", bg: "#FBE2D4", gutterBg: "#F7D9C8", gutterInk: "#361D15", gutterMuted: "#633E32", seamColor: "rgba(99,62,50,0.17)", subSeamColor: "rgba(99,62,50,0.08)" },
        { startHour: 10, endHour: 13, label: "Morning", bg: "#FBF3DF", gutterBg: "#F6ECCF", gutterInk: "#2E2410", gutterMuted: "#5E4D2B", seamColor: "rgba(94,77,43,0.16)", subSeamColor: "rgba(94,77,43,0.07)" },
        { startHour: 13, endHour: 16, label: "High Noon", bg: "#E7F4EE", gutterBg: "#DCF0E7", gutterInk: "#122B22", gutterMuted: "#36594C", seamColor: "rgba(54,89,76,0.16)", subSeamColor: "rgba(54,89,76,0.07)" },
        { startHour: 16, endHour: 20, label: "Golden Dusk", bg: "#F2D8E0", gutterBg: "#ECCCD6", gutterInk: "#301724", gutterMuted: "#5E394C", seamColor: "rgba(94,57,76,0.17)", subSeamColor: "rgba(94,57,76,0.08)" },
        { startHour: 20, endHour: 24, label: "Evening", bg: "#221C36", gutterBg: "#1D1830", gutterInk: "#EDE8FF", gutterMuted: "#B7AED9", seamColor: "rgba(237,232,255,0.13)", subSeamColor: "rgba(237,232,255,0.06)" },
      ],
    },
    geometry: {
      radiusPx: 6,
      cuffStyle: "kasane-dual",
      seamColor: "rgba(73, 80, 105, 0.16)",
      subSeamColor: "rgba(73, 80, 105, 0.07)",
      columnBorderColor: "rgba(73, 80, 105, 0.20)",
      showQuarterHourTicks: false,
      quarterTickColor: "rgba(73, 80, 105, 0.28)",
    },
    currentTime: {
      lineColor: "#B82552",
      endpointBg: "#B82552",
      endpointInk: "#FFF9FB",
      endpointStyle: "dot",
      showGutterTimestampPill: false,
    },
    availability: {
      freeChamberThresholdMinutes: 0,
      freeChamberBg: "transparent",
      freeChamberBorder: "transparent",
      freeChamberInk: "#495069",
      showFreeChamberLabel: false,
      showRileyDayRail: false,
      rileyOccupiedColor: "transparent",
      rileyFreeColor: "transparent",
      showConflictRail: false,
      conflictPrimaryColor: "#B82552",
      conflictSecondaryColor: "#395A8E",
      showHeader24hSpectrum: false,
      monthDaySummary: "diurnal-pips",
    },
    texture: {
      tentativePattern: "diagonal-hatch",
      cardShadow: "0 2px 5px rgba(43, 62, 112, 0.16)",
      offMonthHalftone: false,
    },
  },

  // V8 — RISO MEMPHIS
  {
    id: "v8",
    code: "V8",
    name: "Riso Memphis",
    subtitle: "Fluorescent soy inks, Sottsass black outlines & overprint Now",
    inspiration: "Risograph fluorescent overprinting & Ettore Sottsass / Nathalie Du Pasquier Memphis Milano",
    favoritePartTitle: "Registration crosshair & live gutter timestamp pill for Now",
    favoritePartReason: "Gives the current moment graphic punch and exact digital readout in the ruler without crossing out small card titles.",
    renderMode: "opaque-chord",
    isLightCanvas: true,
    palette: {
      chords: [
        { name: "Sunflower × Fluo Pink", fill: "#FFE45E", hatchFill: "#F5D642", ink: "#121216", metaInk: "#3B380E", edge: "#FF2A85", lining: "#121216", perimeter: "#121216", badgeBg: "#121216", badgeInk: "#FFE45E" },
        { name: "Pool Cyan × Federal Blue", fill: "#C7F9EE", hatchFill: "#B0EFE1", ink: "#0E1A24", metaInk: "#244754", edge: "#0055FF", lining: "#121216", perimeter: "#121216", badgeBg: "#121216", badgeInk: "#C7F9EE" },
        { name: "Fluo Pink × Kelly Green", fill: "#FFD4E8", hatchFill: "#F5BED8", ink: "#1C0E18", metaInk: "#4F2642", edge: "#009E60", lining: "#121216", perimeter: "#121216", badgeBg: "#121216", badgeInk: "#FFD4E8" },
        { name: "Riso Federal Blue × Paper", fill: "#1B3CE6", hatchFill: "#2548F2", ink: "#FFFDF7", metaInk: "#DCE4FF", edge: "#FFE135", lining: "#FF2A85", perimeter: "#FFFDF7", badgeBg: "#121216", badgeInk: "#FFE135" },
        { name: "Acid Lime × Magenta", fill: "#DDF9A8", hatchFill: "#CBEF8B", ink: "#121C08", metaInk: "#354A1F", edge: "#FF2A85", lining: "#121216", perimeter: "#121216", badgeBg: "#121216", badgeInk: "#DDF9A8" },
        { name: "Tangerine × Cobalt", fill: "#FFE0C2", hatchFill: "#F5CEAA", ink: "#1F1106", metaInk: "#52331A", edge: "#1B3CE6", lining: "#121216", perimeter: "#121216", badgeBg: "#121216", badgeInk: "#FFE0C2" },
        { name: "Electric Lilac × Mint", fill: "#E2D6FF", hatchFill: "#D1C2F5", ink: "#170F2E", metaInk: "#423366", edge: "#00B884", lining: "#121216", perimeter: "#121216", badgeBg: "#121216", badgeInk: "#E2D6FF" },
        { name: "Carbon Laminate × Acid", fill: "#16161D", hatchFill: "#22222C", ink: "#FFFDF7", metaInk: "#D2D2E0", edge: "#FF2A85", lining: "#FFE135", perimeter: "#121216", badgeBg: "#FFE135", badgeInk: "#121216" },
      ],
      declined: { fill: "#ECE7D9", hatchFill: "#E0DACB", ink: "#474754", metaInk: "#50505E", perimeter: "#121216", edge: "#5E5E6E" },
      muted: { fill: "#F0ECDF", hatchFill: "#E5E0D1", ink: "#353542", metaInk: "#484857", perimeter: "#121216", edge: "#4A4A59" },
      draggingSource: { fill: "#EAE5D7", hatchFill: "#DFD9C9", ink: "#3B3B47", metaInk: "#4C4C59", perimeter: "#121216", edge: "#FF2A85" },
      dragPreview: { fill: "#B80B57", ink: "#FFFDF7", metaInk: "#FFE8F2", border: "#121216" },
      slot: LIGHT_SLOT_THEME,
    },
    typography: {
      fontFamily: GROTESQUE_DISPLAY,
      dateHeaderFontFamily: GROTESQUE_DISPLAY,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 22,
      dayNumberWeight: 900,
      dayNumberTracking: "-0.025em",
      dayNumberClass: "text-[22px] font-black tracking-tight leading-none",
      weekdayClass: "text-[10px] font-extrabold uppercase tracking-[0.14em]",
      use24HourLabels: false,
      todayHeaderStyle: "riso-stamp",
    },
    canvas: {
      appBg: "#F7F3E8",
      appInk: "#121216",
      appMuted: "#454552",
      headerBg: "#FFE135",
      headerInk: "#121216",
      headerMuted: "#3D3A10",
      headerBorder: "#121216",
      headerControlBg: "#FFFDF7",
      headerControlHoverBg: "#FFF2A6",
      headerControlBorder: "#121216",
      headerFocusRing: "#1B3CE6",
      accountBarBg: "#FFF5B8",
      accountBarInk: "#121216",
      accountBarMuted: "#423F1A",
      accountControlBg: "#FFFDF7",
      accountControlHoverBg: "#FFE980",
      accountControlBorder: "#121216",
      gutterBg: "#F2EDE0",
      gutterInk: "#121216",
      gutterMuted: "#454552",
      gutterBorder: "#121216",
      gridBg: "#F7F3E8",
      todayColumnBg: "#E6FAF6",
      weekendColumnBg: "#F2ECE0",
      offMonthCellBg: "#ECE6D8",
      stickyDayHeaderBg: "#FFFDF7",
      stickyDayHeaderInk: "#121216",
      stickyDayHeaderMuted: "#454552",
      todayBadgeBg: "#B80B57",
      todayBadgeInk: "#FFFDF7",
      todayWeekdayInk: "#B80B57",
      ctaBg: "#121216",
      ctaInk: "#FFE135",
      activeTabBg: "#121216",
      activeTabInk: "#FFFDF7",
      panelBg: "#FFFDF7",
      panelInk: "#121216",
      panelMuted: "#454552",
      panelBorder: "#121216",
      subtleBg: "#F3EFE2",
      subtleHoverBg: "#FFE45E",
      subtleBorder: "#121216",
      inputBg: "#FFFFFF",
      inputInk: "#121216",
      inputPlaceholder: "#545463",
      inputBorder: "#121216",
      selectedRowBg: "#1B3CE6",
      selectedRowInk: "#FFFDF7",
      selectedRowBorder: "#121216",
      toastBg: "#121216",
      toastInk: "#FFE135",
      toastBorder: "#121216",
      focusRing: "#1B3CE6",
      focusRingInner: "#FFFDF7",
      hourBands: [
        { startHour: 0, endHour: 8, label: "Off-Press Morning", bg: "#EFEAE0", gutterBg: "#EAE4D8", gutterInk: "#121216", gutterMuted: "#4A4A57", seamColor: "rgba(18,18,22,0.24)", subSeamColor: "rgba(18,18,22,0.10)", halftoneDot: "rgba(27,60,230,0.12)" },
        { startHour: 8, endHour: 13, label: "Warm Soy Morning", bg: "#FBF7EC", gutterBg: "#F5F0E2", gutterInk: "#121216", gutterMuted: "#454552", seamColor: "rgba(18,18,22,0.24)", subSeamColor: "rgba(18,18,22,0.10)" },
        { startHour: 13, endHour: 18, label: "Cyan Overprint PM", bg: "#F0FAF8", gutterBg: "#E6F4F1", gutterInk: "#121216", gutterMuted: "#3E4D4B", seamColor: "rgba(18,18,22,0.24)", subSeamColor: "rgba(18,18,22,0.10)" },
        { startHour: 18, endHour: 24, label: "Pink Halftone Eve", bg: "#F6ECEF", gutterBg: "#EFE2E7", gutterInk: "#121216", gutterMuted: "#4F3E46", seamColor: "rgba(18,18,22,0.24)", subSeamColor: "rgba(18,18,22,0.10)", halftoneDot: "rgba(224,17,113,0.12)" },
      ],
    },
    geometry: {
      radiusPx: 0,
      cuffStyle: "riso-hard-shadow",
      seamColor: "rgba(18, 18, 22, 0.25)",
      subSeamColor: "rgba(18, 18, 22, 0.11)",
      columnBorderColor: "#121216",
      showQuarterHourTicks: true,
      quarterTickColor: "#121216",
    },
    currentTime: {
      lineColor: "#C90D63",
      endpointBg: "#C90D63",
      endpointInk: "#FFFDF7",
      endpointStyle: "riso-crosshair",
      showGutterTimestampPill: true,
    },
    availability: {
      freeChamberThresholdMinutes: 0,
      freeChamberBg: "transparent",
      freeChamberBorder: "transparent",
      freeChamberInk: "#454552",
      showFreeChamberLabel: false,
      showRileyDayRail: false,
      rileyOccupiedColor: "transparent",
      rileyFreeColor: "transparent",
      showConflictRail: true,
      conflictPrimaryColor: "#FF2A85",
      conflictSecondaryColor: "#00B8D9",
      showHeader24hSpectrum: false,
      monthDaySummary: "none",
    },
    texture: {
      tentativePattern: "riso-halftone",
      cardShadow: "2px 2px 0 #121216",
      offMonthHalftone: true,
    },
  },

  // V9 — RILEY CADENCE
  {
    id: "v9",
    code: "V9",
    name: "Riley Cadence",
    subtitle: "Egyptian stripe rhythm rail, turquoise openings & conflict bars",
    inspiration: "Bridget Riley Après Midi Egyptian palette & Sonia Delaunay Simultaneous Rhythms",
    favoritePartTitle: "Continuous occupied/free rhythm rail & serene turquoise openings",
    favoritePartReason: "Reveals the musical cadence of the working day—making uninterrupted 60–90m openings visibly restorative and true conflicts unmistakable.",
    renderMode: "opaque-chord",
    isLightCanvas: true,
    palette: {
      chords: [
        { name: "Egyptian Lapis × Vermilion", fill: "#183A5A", hatchFill: "#20476E", ink: "#F6FAFF", metaInk: "#C2D8EE", edge: "#E64825", lining: "#24B3A8", perimeter: "#102840", badgeBg: "#0E2236", badgeInk: "#EDF5FF" },
        { name: "Karnak Ochre × Lapis", fill: "#FBE5C8", hatchFill: "#F0D5B1", ink: "#241608", metaInk: "#573A1B", edge: "#C97A10", lining: "#183A5A", perimeter: "#80623B", badgeBg: "#241608", badgeInk: "#FFF3E2" },
        { name: "Nile Turquoise × Vermilion", fill: "#D6F2EE", hatchFill: "#C3E6E1", ink: "#0B2926", metaInk: "#22524D", edge: "#0E7C73", lining: "#E64825", perimeter: "#3E7A74", badgeBg: "#0B2926", badgeInk: "#E8FAF7" },
        { name: "Cinnabar Wash × Teal", fill: "#FCE0DC", hatchFill: "#F2CECA", ink: "#2B110E", metaInk: "#5E2C26", edge: "#D4321C", lining: "#24B3A8", perimeter: "#8C524B", badgeBg: "#2B110E", badgeInk: "#FFF0ED" },
        { name: "Basalt Charcoal × Ochre", fill: "#222C35", hatchFill: "#2C3842", ink: "#F5F7F9", metaInk: "#BFCAD4", edge: "#F0A818", lining: "#24B3A8", perimeter: "#161D24", badgeBg: "#13191F", badgeInk: "#FFF4D9" },
        { name: "Papyrus Reed × Crimson", fill: "#EDE8D5", hatchFill: "#E0DAC3", ink: "#1C1A12", metaInk: "#4D4837", edge: "#6B632B", lining: "#D4321C", perimeter: "#736D56", badgeBg: "#1C1A12", badgeInk: "#F9F6EC" },
        { name: "Cobalt Stripe × Amber", fill: "#DCE6F5", hatchFill: "#CBD8EC", ink: "#101E33", metaInk: "#2F4566", edge: "#1F4E8C", lining: "#C97A10", perimeter: "#556C8C", badgeBg: "#101E33", badgeInk: "#EDF3FC" },
        { name: "Lotus Rose × Turquoise", fill: "#F3E2EE", hatchFill: "#E6D0E0", ink: "#261221", metaInk: "#57324E", edge: "#9E2B78", lining: "#0E7C73", perimeter: "#805975", badgeBg: "#261221", badgeInk: "#FCF0F8" },
      ],
      declined: { fill: "#EAE6DC", hatchFill: "#DFDBD0", ink: "#49545C", metaInk: "#515D66", perimeter: "#6E7B85", edge: "#6E7B85" },
      muted: { fill: "#EFECE3", hatchFill: "#E4E0D6", ink: "#364149", metaInk: "#48545E", perimeter: "#6E7B85", edge: "#58656E" },
      draggingSource: { fill: "#E6E2D8", hatchFill: "#DBD7CC", ink: "#3F4B54", metaInk: "#4D5A63", perimeter: "#D4321C", edge: "#24B3A8" },
      dragPreview: { fill: "#183A5A", ink: "#F6FAFF", metaInk: "#BCEEE9", border: "#E64825" },
      slot: LIGHT_SLOT_THEME,
    },
    typography: {
      fontFamily: GROTESQUE_DISPLAY,
      dateHeaderFontFamily: GROTESQUE_DISPLAY,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 21,
      dayNumberWeight: 800,
      dayNumberTracking: "-0.025em",
      dayNumberClass: "text-[21px] font-extrabold tracking-tight leading-none",
      weekdayClass: "text-[10px] font-bold uppercase tracking-[0.15em]",
      use24HourLabels: true,
      todayHeaderStyle: "architectural-plate",
    },
    canvas: {
      appBg: "#F6F3EC",
      appInk: "#161E24",
      appMuted: "#48555E",
      headerBg: "#18242B",
      headerInk: "#F7F4EC",
      headerMuted: "#B8C6CF",
      headerBorder: "#0F181D",
      headerControlBg: "rgba(247, 244, 236, 0.08)",
      headerControlHoverBg: "rgba(247, 244, 236, 0.16)",
      headerControlBorder: "rgba(247, 244, 236, 0.24)",
      headerFocusRing: "#38D9CC",
      accountBarBg: "#1E2D36",
      accountBarInk: "#F7F4EC",
      accountBarMuted: "#B8C6CF",
      accountControlBg: "rgba(247, 244, 236, 0.08)",
      accountControlHoverBg: "rgba(247, 244, 236, 0.16)",
      accountControlBorder: "rgba(247, 244, 236, 0.24)",
      gutterBg: "#EFECE3",
      gutterInk: "#18242B",
      gutterMuted: "#48555E",
      gutterBorder: "#C5C0B2",
      gridBg: "#F6F3EC",
      todayColumnBg: "#EDE9DF",
      weekendColumnBg: "#F0EDE5",
      offMonthCellBg: "#E6E2D8",
      stickyDayHeaderBg: "#18242B",
      stickyDayHeaderInk: "#F7F4EC",
      stickyDayHeaderMuted: "#B8C6CF",
      todayBadgeBg: "#D4321C",
      todayBadgeInk: "#FFF9F7",
      todayWeekdayInk: "#FF9E8F",
      ctaBg: "#0E7C73",
      ctaInk: "#FFFFFF",
      activeTabBg: "#24B3A8",
      activeTabInk: "#072421",
      panelBg: "#FAF8F3",
      panelInk: "#161E24",
      panelMuted: "#48555E",
      panelBorder: "#5E6E78",
      subtleBg: "#EFECE3",
      subtleHoverBg: "#E3DFD3",
      subtleBorder: "#8A98A1",
      inputBg: "#FFFFFF",
      inputInk: "#161E24",
      inputPlaceholder: "#596873",
      inputBorder: "#72828D",
      selectedRowBg: "#183A5A",
      selectedRowInk: "#F6FAFF",
      selectedRowBorder: "#24B3A8",
      toastBg: "#18242B",
      toastInk: "#F7F4EC",
      toastBorder: "#24B3A8",
      focusRing: "#D4321C",
      focusRingInner: "#FAF8F3",
      hourBands: [
        { startHour: 0, endHour: 9, label: "Pre-Work Limestone", bg: "#ECE8DE", gutterBg: "#E5E0D5", gutterInk: "#18242B", gutterMuted: "#4D5A63", seamColor: "rgba(24,36,43,0.16)", subSeamColor: "rgba(24,36,43,0.07)" },
        { startHour: 9, endHour: 13, label: "Morning Alabaster", bg: "#FAF8F2", gutterBg: "#F2EFE6", gutterInk: "#161E24", gutterMuted: "#48555E", seamColor: "rgba(24,36,43,0.18)", subSeamColor: "rgba(24,36,43,0.08)" },
        { startHour: 13, endHour: 18, label: "Afternoon Warm Sand", bg: "#F5F0E4", gutterBg: "#EDE7D9", gutterInk: "#161E24", gutterMuted: "#48555E", seamColor: "rgba(24,36,43,0.18)", subSeamColor: "rgba(24,36,43,0.08)" },
        { startHour: 18, endHour: 24, label: "Evening Travertine", bg: "#E7E2D6", gutterBg: "#DFD9CC", gutterInk: "#18242B", gutterMuted: "#49565F", seamColor: "rgba(24,36,43,0.16)", subSeamColor: "rgba(24,36,43,0.07)" },
      ],
    },
    geometry: {
      radiusPx: 2,
      cuffStyle: "kasane-dual",
      seamColor: "rgba(24, 36, 43, 0.17)",
      subSeamColor: "rgba(24, 36, 43, 0.08)",
      columnBorderColor: "rgba(24, 36, 43, 0.24)",
      showQuarterHourTicks: true,
      quarterTickColor: "#0E7C73",
    },
    currentTime: {
      lineColor: "#C72C18",
      endpointBg: "#C72C18",
      endpointInk: "#FFF9F7",
      endpointStyle: "stendig-square",
      showGutterTimestampPill: true,
    },
    availability: {
      freeChamberThresholdMinutes: 60,
      freeChamberBg: "#E0F5F2",
      freeChamberBorder: "#0E7C73",
      freeChamberInk: "#0A4F49",
      showFreeChamberLabel: true,
      showRileyDayRail: true,
      rileyOccupiedColor: "#183A5A",
      rileyFreeColor: "#159E93",
      showConflictRail: true,
      conflictPrimaryColor: "#D4321C",
      conflictSecondaryColor: "#E89B15",
      showHeader24hSpectrum: false,
      monthDaySummary: "riley-proportions",
    },
    texture: {
      tentativePattern: "diagonal-hatch",
      cardShadow: "0 1px 3px rgba(24, 58, 90, 0.14)",
      offMonthHalftone: false,
    },
  },

  // V10 — TURRELL SKYSPACE
  {
    id: "v10",
    code: "V10",
    name: "Turrell Skyspace",
    subtitle: "Ultraviolet chamber, celestial free-time apertures & 24h spectrum",
    inspiration: "James Turrell Skyspaces / Ganzfeld light apertures & Muriel Cooper MIT Information Landscapes",
    favoritePartTitle: "24-Hour Horizon Aperture Spectrum Strip in headers & Month cells",
    favoritePartReason: "Lets you see the entire 24-hour shape of every day (commitments, conflicts, and open sky) even when scrolled deep into the afternoon.",
    renderMode: "opaque-chord",
    isLightCanvas: false,
    palette: {
      chords: [
        { name: "Ultraviolet Baffle × Cyan", fill: "#1D163B", hatchFill: "#261D4D", ink: "#F5F2FF", metaInk: "#C6BCEB", edge: "#9E7BFF", lining: "#5CE1E6", perimeter: "#8A74D6", badgeBg: "#120D26", badgeInk: "#EFEAFF" },
        { name: "Celestial Aperture × Amber", fill: "#122A38", hatchFill: "#183647", ink: "#ECFAFF", metaInk: "#B3DCEB", edge: "#38D6F5", lining: "#FFB340", perimeter: "#3E8FA8", badgeBg: "#0A1922", badgeInk: "#D9F6FF" },
        { name: "Garnet Horizon × Iris", fill: "#331528", hatchFill: "#401B32", ink: "#FFF0F7", metaInk: "#E6B8CE", edge: "#FF5E9C", lining: "#9E7BFF", perimeter: "#A34E80", badgeBg: "#210C19", badgeInk: "#FFE0EE" },
        { name: "Zenith Amber × Skyspace", fill: "#2B1F12", hatchFill: "#382817", ink: "#FFF7EB", metaInk: "#E3C8A4", edge: "#FFB340", lining: "#38D6F5", perimeter: "#9C7338", badgeBg: "#1C130A", badgeInk: "#FFEDD1" },
        { name: "Aurora Viridian × Violet", fill: "#132B24", hatchFill: "#19382F", ink: "#EAFAF4", metaInk: "#B3E0D0", edge: "#3EE6A8", lining: "#9E7BFF", perimeter: "#3D8F73", badgeBg: "#0B1C17", badgeInk: "#D6F7EB" },
        { name: "Ganzfeld Magenta × Gold", fill: "#261838", hatchFill: "#311F47", ink: "#F8F0FF", metaInk: "#D3BEEB", edge: "#D47BFF", lining: "#FFB340", perimeter: "#8A59B8", badgeBg: "#170E24", badgeInk: "#F2E3FF" },
        { name: "Deep Cosmos × Cyan", fill: "#19223B", hatchFill: "#212C4D", ink: "#EEF3FF", metaInk: "#BCCAEF", edge: "#6B9EFF", lining: "#5CE1E6", perimeter: "#5877BD", badgeBg: "#0F1526", badgeInk: "#DCE7FF" },
        { name: "Solar Rim × Amber", fill: "#2E1A1A", hatchFill: "#3B2222", ink: "#FFF1F1", metaInk: "#E6BEBE", edge: "#FF7070", lining: "#FFB340", perimeter: "#9E5454", badgeBg: "#1F1010", badgeInk: "#FFE0E0" },
      ],
      declined: { fill: "#171329", hatchFill: "#1F1A36", ink: "#A89EC9", metaInk: "#988EB8", perimeter: "#5E5482", edge: "#776CA1" },
      muted: { fill: "#18142B", hatchFill: "#201B38", ink: "#BFB6DE", metaInk: "#A69CC7", perimeter: "#655A8C", edge: "#857AB0" },
      draggingSource: { fill: "#1C1733", hatchFill: "#251E42", ink: "#C5BCE3", metaInk: "#ABA1CC", perimeter: "#5CE1E6", edge: "#FFB340" },
      dragPreview: { fill: "#281D52", ink: "#FFFFFF", metaInk: "#A8F4FF", border: "#5CE1E6" },
      slot: DARK_SLOT_THEME,
    },
    typography: {
      fontFamily: SANS_STACK,
      dateHeaderFontFamily: GROTESQUE_DISPLAY,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 20,
      dayNumberWeight: 700,
      dayNumberTracking: "-0.025em",
      dayNumberClass: "text-[20px] font-bold tracking-tight leading-none",
      weekdayClass: "text-[10px] font-semibold uppercase tracking-[0.16em]",
      use24HourLabels: true,
      todayHeaderStyle: "halo",
    },
    canvas: {
      appBg: "#0D0A1A",
      appInk: "#F2EEFF",
      appMuted: "#B2A8D4",
      headerBg: "#130F26",
      headerInk: "#F2EEFF",
      headerMuted: "#B9B0DB",
      headerBorder: "#2D2552",
      headerControlBg: "rgba(242, 238, 255, 0.06)",
      headerControlHoverBg: "rgba(92, 225, 230, 0.14)",
      headerControlBorder: "rgba(158, 123, 255, 0.28)",
      headerFocusRing: "#5CE1E6",
      accountBarBg: "#100C21",
      accountBarInk: "#EFEAFF",
      accountBarMuted: "#B2A8D4",
      accountControlBg: "rgba(242, 238, 255, 0.06)",
      accountControlHoverBg: "rgba(92, 225, 230, 0.14)",
      accountControlBorder: "rgba(158, 123, 255, 0.26)",
      gutterBg: "#0D0A1A",
      gutterInk: "#CEC6EB",
      gutterMuted: "#A59BC7",
      gutterBorder: "#2A234D",
      gridBg: "#0D0A1A",
      todayColumnBg: "#14102A",
      weekendColumnBg: "#0B0816",
      offMonthCellBg: "#090612",
      stickyDayHeaderBg: "#130F26",
      stickyDayHeaderInk: "#F2EEFF",
      stickyDayHeaderMuted: "#B9B0DB",
      todayBadgeBg: "#5CE1E6",
      todayBadgeInk: "#09181F",
      todayWeekdayInk: "#7CEEFF",
      ctaBg: "#5CE1E6",
      ctaInk: "#08171E",
      activeTabBg: "#9E7BFF",
      activeTabInk: "#110924",
      panelBg: "#15102B",
      panelInk: "#F2EEFF",
      panelMuted: "#B2A8D4",
      panelBorder: "#4F4385",
      subtleBg: "rgba(242, 238, 255, 0.05)",
      subtleHoverBg: "rgba(92, 225, 230, 0.12)",
      subtleBorder: "rgba(158, 123, 255, 0.24)",
      inputBg: "#0C0919",
      inputInk: "#F2EEFF",
      inputPlaceholder: "#978CBD",
      inputBorder: "#4F4385",
      selectedRowBg: "#241B4B",
      selectedRowInk: "#F5F2FF",
      selectedRowBorder: "#5CE1E6",
      toastBg: "#1A1436",
      toastInk: "#F2EEFF",
      toastBorder: "#5CE1E6",
      focusRing: "#5CE1E6",
      focusRingInner: "#0D0A1A",
      hourBands: [
        { startHour: 0, endHour: 6, label: "Deep Abyss", bg: "#0A0814", gutterBg: "#090712", gutterInk: "#C5BCE6", gutterMuted: "#9A90BD", seamColor: "rgba(158,123,255,0.13)", subSeamColor: "rgba(158,123,255,0.05)" },
        { startHour: 6, endHour: 12, label: "Morning Chamber", bg: "#110E24", gutterBg: "#0E0B1F", gutterInk: "#DDD6F7", gutterMuted: "#AEA5D1", seamColor: "rgba(92,225,230,0.15)", subSeamColor: "rgba(92,225,230,0.06)" },
        { startHour: 12, endHour: 18, label: "Zenith Chamber", bg: "#14122B", gutterBg: "#110F24", gutterInk: "#EAE4FF", gutterMuted: "#B7AFDB", seamColor: "rgba(92,225,230,0.17)", subSeamColor: "rgba(92,225,230,0.07)" },
        { startHour: 18, endHour: 24, label: "Dusk Ultraviolet", bg: "#120C22", gutterBg: "#0F0A1C", gutterInk: "#D6C9EB", gutterMuted: "#A99BC2", seamColor: "rgba(255,179,64,0.14)", subSeamColor: "rgba(255,179,64,0.05)" },
      ],
    },
    geometry: {
      radiusPx: 4,
      cuffStyle: "turrell-filament",
      seamColor: "rgba(165, 150, 230, 0.14)",
      subSeamColor: "rgba(165, 150, 230, 0.06)",
      columnBorderColor: "rgba(165, 150, 230, 0.18)",
      showQuarterHourTicks: true,
      quarterTickColor: "rgba(92, 225, 230, 0.40)",
    },
    currentTime: {
      lineColor: "#FFB340",
      endpointBg: "#FFB340",
      endpointInk: "#1A1002",
      endpointStyle: "turrell-beacon",
      showGutterTimestampPill: true,
    },
    availability: {
      freeChamberThresholdMinutes: 60,
      freeChamberBg: "linear-gradient(180deg, rgba(56,214,245,0.22) 0%, rgba(255,179,64,0.14) 100%)",
      freeChamberBorder: "#48C9E0",
      freeChamberInk: "#B8F4FF",
      showFreeChamberLabel: true,
      showRileyDayRail: false,
      rileyOccupiedColor: "#9E7BFF",
      rileyFreeColor: "#5CE1E6",
      showConflictRail: true,
      conflictPrimaryColor: "#FF5E9C",
      conflictSecondaryColor: "#FFB340",
      showHeader24hSpectrum: true,
      monthDaySummary: "turrell-24h-spectrum",
    },
    texture: {
      tentativePattern: "silk-weave",
      cardShadow: "0 0 12px rgba(92, 225, 230, 0.08)",
      offMonthHalftone: false,
    },
  },

  // V★ — KASANE DAYLIGHT SYNTHESIS
  {
    id: "remix",
    code: "V★",
    name: "Kasane Daylight Synthesis",
    subtitle: "Favorite parts of V1–V10 composed with restraint",
    inspiration: "Wada cross-hue chords + Heian silk cuffs on a soft Jongerius daylight field, framed by Stendig dates & Turrell 24h horizon",
    favoritePartTitle: "Balanced synthesis where the schedule carries the color",
    favoritePartReason: "Every surrounding element serves legibility and temporal orientation while the Wada × Kasane event cards sing.",
    recommended: true,
    renderMode: "opaque-chord",
    isLightCanvas: true,
    palette: {
      chords: [
        { name: "Kasane Plum × Willow", fill: "#1E1836", hatchFill: "#272046", ink: "#F6F2FF", metaInk: "#C8BFE8", edge: "#F27291", lining: "#B8E866", perimeter: "#8072B8", badgeBg: "#120E24", badgeInk: "#F6F2FF" },
        { name: "Wada #241 Lemon × Medici", fill: "#FFF3BA", hatchFill: "#F5E59E", ink: "#083B54", metaInk: "#1E4F68", edge: "#D63B22", lining: "#1B6B63", perimeter: "#75684C", badgeBg: "#083B54", badgeInk: "#FFF9DB" },
        { name: "Matsu Pine × Persimmon", fill: "#132B24", hatchFill: "#1A382F", ink: "#EAF9F2", metaInk: "#B5DFCC", edge: "#3FD49B", lining: "#FF7857", perimeter: "#468C77", badgeBg: "#0B1C17", badgeInk: "#EAF9F2" },
        { name: "Gilardi Rose × Cobalt", fill: "#FADCE2", hatchFill: "#F0C9D1", ink: "#24121B", metaInk: "#543042", edge: "#B81458", lining: "#1E355E", perimeter: "#855A67", badgeBg: "#24121B", badgeInk: "#FFF2F5" },
        { name: "Egyptian Lapis × Marigold", fill: "#183654", hatchFill: "#204469", ink: "#F5FAFF", metaInk: "#C0D7EE", edge: "#F2AE1C", lining: "#24B3A8", perimeter: "#5482B0", badgeBg: "#0E2236", badgeInk: "#F5FAFF" },
        { name: "Celadon Silk × Vermilion", fill: "#E5F2EC", hatchFill: "#D4E6DE", ink: "#0E2920", metaInk: "#2A5244", edge: "#0E7C73", lining: "#D92B18", perimeter: "#547A6C", badgeBg: "#0E2920", badgeInk: "#ECF7F2" },
        { name: "Ochre Flax × Lapis", fill: "#F8E5CC", hatchFill: "#EDD4B4", ink: "#261507", metaInk: "#57391E", edge: "#B84318", lining: "#183654", perimeter: "#7D6346", badgeBg: "#261507", badgeInk: "#FFF4E6" },
        { name: "Camellia Aubergine × Gold", fill: "#2E1629", hatchFill: "#3B1D35", ink: "#FFF0FA", metaInk: "#E6BCD9", edge: "#FF6B9E", lining: "#F7C948", perimeter: "#A35D94", badgeBg: "#1D0C19", badgeInk: "#FFF0FA" },
      ],
      declined: { fill: "#ECEAE4", hatchFill: "#E1DFD8", ink: "#4A4757", metaInk: "#524F61", perimeter: "#6E6A80", edge: "#78738A" },
      muted: { fill: "#F0EEE8", hatchFill: "#E5E3DC", ink: "#383545", metaInk: "#4A4659", perimeter: "#6E6A80", edge: "#5F5B70" },
      draggingSource: { fill: "#E8E5DE", hatchFill: "#DDD9D0", ink: "#423E52", metaInk: "#504C61", perimeter: "#B81450", edge: "#D92B18" },
      dragPreview: { fill: "#161320", ink: "#FAF7F0", metaInk: "#F7C948", border: "#D92B18" },
      slot: LIGHT_SLOT_THEME,
    },
    typography: {
      fontFamily: SANS_STACK,
      dateHeaderFontFamily: GROTESQUE_DISPLAY,
      monoFontFamily: TECHNICAL_MONO,
      stickyHeaderHeightPx: 52,
      dayNumberSizePx: 23,
      dayNumberWeight: 900,
      dayNumberTracking: "-0.04em",
      dayNumberClass: "text-[23px] font-black tracking-[-0.04em] leading-none",
      weekdayClass: "text-[10px] font-bold uppercase tracking-[0.14em]",
      use24HourLabels: false,
      todayHeaderStyle: "stendig-block",
    },
    canvas: {
      appBg: "#F6F5EE",
      appInk: "#17141F",
      appMuted: "#4A4559",
      headerBg: "#161320",
      headerInk: "#F7F4EC",
      headerMuted: "#C5BFD4",
      headerBorder: "#2B253D",
      headerControlBg: "rgba(247, 244, 236, 0.08)",
      headerControlHoverBg: "rgba(247, 244, 236, 0.16)",
      headerControlBorder: "rgba(247, 244, 236, 0.24)",
      headerFocusRing: "#F7C948",
      accountBarBg: "#1D192B",
      accountBarInk: "#F7F4EC",
      accountBarMuted: "#C5BFD4",
      accountControlBg: "rgba(247, 244, 236, 0.08)",
      accountControlHoverBg: "rgba(247, 244, 236, 0.16)",
      accountControlBorder: "rgba(247, 244, 236, 0.24)",
      gutterBg: "#F2EFE6",
      gutterInk: "#1C1826",
      gutterMuted: "#4A4559",
      gutterBorder: "#CFC9BA",
      gridBg: "#F6F5EE",
      todayColumnBg: "rgba(217, 43, 24, 0.035)",
      weekendColumnBg: "rgba(22, 19, 32, 0.02)",
      offMonthCellBg: "#EAE8DF",
      stickyDayHeaderBg: "#161320",
      stickyDayHeaderInk: "#F7F4EC",
      stickyDayHeaderMuted: "#C5BFD4",
      todayBadgeBg: "#D92B18",
      todayBadgeInk: "#FFFDF9",
      todayWeekdayInk: "#FFFDF9",
      ctaBg: "#D92B18",
      ctaInk: "#FFFDF9",
      activeTabBg: "#F7F4EC",
      activeTabInk: "#161320",
      panelBg: "#FFFDF9",
      panelInk: "#17141F",
      panelMuted: "#4A4559",
      panelBorder: "#6E6A80",
      subtleBg: "#EFECE3",
      subtleHoverBg: "#E3DFD3",
      subtleBorder: "#9691A8",
      inputBg: "#FFFFFF",
      inputInk: "#17141F",
      inputPlaceholder: "#5D5770",
      inputBorder: "#7C7691",
      selectedRowBg: "#1E1836",
      selectedRowInk: "#F6F2FF",
      selectedRowBorder: "#F27291",
      toastBg: "#161320",
      toastInk: "#F7F4EC",
      toastBorder: "#F27291",
      focusRing: "#0D7D72",
      focusRingInner: "#FFFDF9",
      hourBands: [
        { startHour: 0, endHour: 6, label: "Night", bg: "#191726", gutterBg: "#151320", gutterInk: "#F2EEFF", gutterMuted: "#B5ADD1", seamColor: "rgba(242,238,255,0.12)", subSeamColor: "rgba(242,238,255,0.05)" },
        { startHour: 6, endHour: 11, label: "Morning Dawn", bg: "#F8EAE2", gutterBg: "#F3E3DA", gutterInk: "#261815", gutterMuted: "#59413B", seamColor: "rgba(92,62,82,0.15)", subSeamColor: "rgba(92,62,82,0.07)" },
        { startHour: 11, endHour: 16, label: "Daylight Noon", bg: "#F6F5EE", gutterBg: "#EFECE3", gutterInk: "#17141F", gutterMuted: "#4A4559", seamColor: "rgba(92,62,82,0.15)", subSeamColor: "rgba(92,62,82,0.07)" },
        { startHour: 16, endHour: 20, label: "Golden Gloaming", bg: "#EFE0E6", gutterBg: "#E8D6DE", gutterInk: "#24141D", gutterMuted: "#573B4B", seamColor: "rgba(92,62,82,0.16)", subSeamColor: "rgba(92,62,82,0.07)" },
        { startHour: 20, endHour: 24, label: "Evening", bg: "#1B1829", gutterBg: "#171424", gutterInk: "#F2EEFF", gutterMuted: "#B5ADD1", seamColor: "rgba(242,238,255,0.12)", subSeamColor: "rgba(242,238,255,0.05)" },
      ],
    },
    geometry: {
      radiusPx: 4,
      cuffStyle: "kasane-dual",
      seamColor: "rgba(92, 62, 82, 0.16)",
      subSeamColor: "rgba(92, 62, 82, 0.07)",
      columnBorderColor: "rgba(92, 62, 82, 0.22)",
      showQuarterHourTicks: true,
      quarterTickColor: "rgba(74, 69, 89, 0.38)",
    },
    currentTime: {
      lineColor: "#B81450",
      endpointBg: "#B81450",
      endpointInk: "#FFF9FB",
      endpointStyle: "riso-crosshair",
      showGutterTimestampPill: true,
    },
    availability: {
      freeChamberThresholdMinutes: 90,
      freeChamberBg: "rgba(225, 244, 240, 0.65)",
      freeChamberBorder: "#0E6B63",
      freeChamberInk: "#0B4F47",
      showFreeChamberLabel: false,
      showRileyDayRail: false,
      rileyOccupiedColor: "#1E1836",
      rileyFreeColor: "#1B8A7E",
      showConflictRail: true,
      conflictPrimaryColor: "#D92B18",
      conflictSecondaryColor: "#F2AE1C",
      showHeader24hSpectrum: true,
      monthDaySummary: "turrell-24h-spectrum",
    },
    texture: {
      tentativePattern: "diagonal-hatch",
      cardShadow: "0 1px 3px rgba(23, 20, 31, 0.12)",
      offMonthHalftone: false,
    },
  },
];

export const ALL_VARIANT_SPECS: readonly VariantSpec[] = [
  BASELINE_VARIANT,
  ...VARIANT_SPECS,
];

/** Gallery display order: V★ Recommended first, Classic v0.4 second, then V1..V10 escalating */
export const GALLERY_VARIANT_SPECS: readonly VariantSpec[] = [
  ALL_VARIANT_SPECS.find((v) => v.id === "remix")!,
  BASELINE_VARIANT,
  ...VARIANT_SPECS.filter((v) => v.id !== "remix"),
];

const NULL_PROTO_VARIANTS: Record<string, VariantSpec> = Object.assign(
  Object.create(null) as Record<string, VariantSpec>,
  Object.fromEntries(ALL_VARIANT_SPECS.map((spec) => [spec.id, spec]))
);

export const ALL_VARIANTS_BY_ID: Readonly<Record<VariantId, VariantSpec>> =
  NULL_PROTO_VARIANTS as Readonly<Record<VariantId, VariantSpec>>;

/**
 * Prototype-safe allowlist validation for stored or IPC theme IDs.
 * Rejects `"constructor"`, `"__proto__"`, `"toString"`, empty strings, and unknown values.
 */
export function isValidThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && Object.hasOwn(NULL_PROTO_VARIANTS, value);
}

export function resolveThemeId(value: unknown): ThemeId {
  return isValidThemeId(value) ? value : "baseline";
}

export function getVariantSpec(id?: unknown): VariantSpec {
  return isValidThemeId(id) ? NULL_PROTO_VARIANTS[id] : BASELINE_VARIANT;
}

// ============================================================================
// Canonical Account Color -> Chord Resolution (Bijective + Custom Hex Safe)
// ============================================================================

const CANONICAL_HEX_TO_SLOT: Readonly<Record<string, number>> = Object.assign(
  Object.create(null) as Record<string, number>,
  Object.fromEntries(
    CANONICAL_ACCOUNT_COLOR_PALETTE.map((hex, index) => [hex.toUpperCase(), index])
  )
);

export interface ResolvedColorSlot {
  slot: number;
  isCanonical: boolean;
  normalizedHex: string;
}

export function normalizeStrictHexColor(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^#[0-9A-Fa-f]{6}$/.test(trimmed) ? trimmed.toUpperCase() : null;
}

function hashHexToSlot(normalizedHex: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalizedHex.length; i += 1) {
    hash ^= normalizedHex.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 8;
}

/**
 * Maps stored canonical palette hexes 1:1 to chord slots [0..7] (preserving intentional
 * duplicate color choices across accounts) and deterministically hashes custom 6-digit hexes.
 */
export function resolveCanonicalColorSlot(
  colorHex: string | null | undefined
): ResolvedColorSlot {
  const normalized = normalizeStrictHexColor(colorHex);
  if (!normalized) {
    return {
      slot: 0,
      isCanonical: true,
      normalizedHex: CANONICAL_ACCOUNT_COLOR_PALETTE[0],
    };
  }
  if (Object.hasOwn(CANONICAL_HEX_TO_SLOT, normalized)) {
    return {
      slot: CANONICAL_HEX_TO_SLOT[normalized],
      isCanonical: true,
      normalizedHex: normalized,
    };
  }
  return {
    slot: hashHexToSlot(normalized),
    isCanonical: false,
    normalizedHex: normalized,
  };
}

function synthesizeClassicCustomChord(customHex: string, fallbackChord: AccountChordSpec): AccountChordSpec {
  const [r, g, b] = parseHexRgb(customHex);
  const darkFill = rgbToHex(
    Math.round(11 * 0.8 + r * 0.2),
    Math.round(13 * 0.8 + g * 0.2),
    Math.round(18 * 0.8 + b * 0.2)
  );
  const hatchFill = rgbToHex(
    Math.round(11 * 0.72 + r * 0.28),
    Math.round(13 * 0.72 + g * 0.28),
    Math.round(18 * 0.72 + b * 0.28)
  );
  const badgeBg = rgbToHex(
    Math.round(8 * 0.84 + r * 0.16),
    Math.round(10 * 0.84 + g * 0.16),
    Math.round(15 * 0.84 + b * 0.16)
  );
  const perimeter =
    computeContrastRatio(customHex, "#0F1629") >= 3.0
      ? customHex
      : rgbToHex(
          Math.min(255, Math.round(r * 0.55 + 125)),
          Math.min(255, Math.round(g * 0.55 + 125)),
          Math.min(255, Math.round(b * 0.55 + 135))
        );

  return {
    name: `Custom ${customHex}`,
    fill: darkFill,
    hatchFill,
    ink: "#F3F6FF",
    metaInk: "#D1D9EC",
    edge: customHex,
    lining: customHex,
    perimeter,
    badgeBg,
    badgeInk: computeContrastRatio("#F8FAFC", badgeBg) >= 4.5 ? "#F8FAFC" : fallbackChord.badgeInk,
  };
}

export function resolveAccountChordFromColorHex(
  variant: VariantSpec,
  colorHex: string | null | undefined
): AccountChordSpec {
  const resolved = resolveCanonicalColorSlot(colorHex);
  const baseChord = variant.palette.chords[resolved.slot];
  if (variant.id === "baseline" && !resolved.isCanonical) {
    return synthesizeClassicCustomChord(resolved.normalizedHex, baseChord);
  }
  return baseChord;
}

export function buildAccountColorMap(
  accounts?: readonly Pick<AccountRecord, "id" | "colorHex">[]
): Map<string, string> {
  const map = new Map<string, string>();
  if (!accounts) return map;
  for (const acc of accounts) {
    map.set(acc.id, acc.colorHex);
  }
  return map;
}

export function resolveAccountChord(
  variant: VariantSpec,
  params: {
    accountId?: string | null;
    fallbackColorHex?: string | null;
    accountColorById?: ReadonlyMap<string, string>;
  }
): AccountChordSpec {
  const liveHex =
    (params.accountId ? params.accountColorById?.get(params.accountId) : undefined) ??
    params.fallbackColorHex;
  return resolveAccountChordFromColorHex(variant, liveHex);
}

export interface AccountIndicatorColors {
  /** Core dot / swatch interior color */
  coreBg: string;
  /** Outer contrasting ring / cuff color (>=3.0:1 against surfaceBg when hex) */
  ringColor: string;
  /** Primary identity accent (Classic raw colorHex or chord.edge) */
  accentHex: string;
  /** Verified Solo / label badge background */
  badgeBg: string;
  /** Verified Solo / label badge ink (>=4.5:1 against badgeBg) */
  badgeInk: string;
  /** Chord display name */
  chordName: string;
}

/**
 * Resolves high-contrast two-tone dot/swatch/badge tokens for an account on a given surface.
 * In V2 Stendig Ink (where 6 edges are #111111), `coreBg` uses `chord.fill` when `chord.edge`
 * is dark so all 8 chords remain visually distinguishable in small dots, swatches, and tray icons.
 */
export function resolveAccountIndicatorColors(
  variant: VariantSpec,
  colorHex: string | null | undefined,
  surfaceBgHex?: string
): AccountIndicatorColors {
  const resolvedSlot = resolveCanonicalColorSlot(colorHex);
  const chord = resolveAccountChordFromColorHex(variant, colorHex);

  if (variant.id === "baseline") {
    const rawHex = resolvedSlot.normalizedHex;
    const ring =
      surfaceBgHex && normalizeStrictHexColor(surfaceBgHex)
        ? computeContrastRatio(rawHex, surfaceBgHex) >= 3.0
          ? rawHex
          : "#E5E7EB"
        : "#E5E7EB";
    return {
      coreBg: rawHex,
      ringColor: ring,
      accentHex: rawHex,
      badgeBg: chord.badgeBg,
      badgeInk: chord.badgeInk,
      chordName: chord.name,
    };
  }

  // When multiple chords share an identical edge color (e.g. V2 Stendig #111111 or V8 Riso #FF2A85)
  // or when the edge lacks contrast against the local surface, show the chord's unique `fill` in the
  // dot core framed by a high-contrast ring so all 8 canonical account colors stay distinguishable.
  const duplicateEdgeCount = variant.palette.chords.filter(
    (c) => c.edge.toUpperCase() === chord.edge.toUpperCase(),
  ).length;
  const useFillAsCore =
    duplicateEdgeCount > 1 ||
    (surfaceBgHex &&
      normalizeStrictHexColor(surfaceBgHex) &&
      computeContrastRatio(chord.edge, surfaceBgHex) < 2.6);

  const candidateCore = useFillAsCore ? chord.fill : chord.edge;
  let ringColor = useFillAsCore
    ? chord.edge.toUpperCase() !== chord.fill.toUpperCase()
      ? chord.edge
      : chord.lining.toUpperCase() !== chord.fill.toUpperCase()
        ? chord.lining
        : chord.perimeter
    : chord.perimeter;

  if (surfaceBgHex && normalizeStrictHexColor(surfaceBgHex)) {
    const coreVsSurface = computeContrastRatio(candidateCore, surfaceBgHex);
    const ringVsSurface = computeContrastRatio(ringColor, surfaceBgHex);
    if (Math.max(coreVsSurface, ringVsSurface) < 3.0) {
      ringColor =
        computeContrastRatio("#FAF7F0", surfaceBgHex) >= 3.0 ? "#FAF7F0" : "#111111";
    }
  }

  return {
    coreBg: candidateCore,
    ringColor,
    accentHex: chord.edge,
    badgeBg: chord.badgeBg,
    badgeInk: chord.badgeInk,
    chordName: chord.name,
  };
}

export function composeFocusBoxShadow(
  baseCardShadow: string,
  focusRingOuter: string,
  focusRingInner: string
): string {
  const halo = `0 0 0 1.5px ${focusRingInner}, 0 0 0 3.5px ${focusRingOuter}`;
  if (!baseCardShadow || baseCardShadow === "none") {
    return halo;
  }
  return `${halo}, ${baseCardShadow}`;
}

// ============================================================================
// Desktop HUD & Reopened Settings / Recovery Theme Projections
// ============================================================================

export interface DesktopHudThemeTokens {
  themeId: ThemeId;
  bg: string;
  ink: string;
  muted: string;
  metaInk: string;
  border: string;
  dotCore: string;
  dotRing: string;
  joinBg: string;
  joinInk: string;
  dismissBg: string;
  dismissInk: string;
  fontFamily: string;
}

export function buildDesktopHudTheme(
  themeId: unknown,
  primaryColorHex?: string | null
): DesktopHudThemeTokens {
  const spec = getVariantSpec(themeId);
  const c = spec.canvas;
  const indicator = resolveAccountIndicatorColors(spec, primaryColorHex, c.panelBg);
  const metaCandidate =
    computeContrastRatio(indicator.accentHex, c.panelBg) >= 4.5
      ? indicator.accentHex
      : c.panelInk;

  return {
    themeId: spec.id,
    bg: c.panelBg,
    ink: c.panelInk,
    muted: c.panelMuted,
    metaInk: metaCandidate,
    border: c.panelBorder,
    dotCore: indicator.coreBg,
    dotRing: indicator.ringColor,
    joinBg: c.ctaBg,
    joinInk: c.ctaInk,
    dismissBg: c.subtleBg.startsWith("#") ? c.subtleBg : spec.isLightCanvas ? "#EAE6DC" : "#222838",
    dismissInk: c.panelInk,
    fontFamily: spec.typography.fontFamily,
  };
}

export interface DesktopOnboardingThemeTokens {
  themeId: ThemeId;
  colorScheme: "light" | "dark";
  bg: string;
  surface: string;
  surface2: string;
  border: string;
  borderStrong: string;
  text: string;
  muted: string;
  accent: string;
  accentInk: string;
  linkInk: string;
  okBg: string;
  okBorder: string;
  okInk: string;
  warnBg: string;
  warnBorder: string;
  warnInk: string;
  errBg: string;
  errBorder: string;
  errInk: string;
  infoBg: string;
  infoBorder: string;
  infoInk: string;
  dangerGhostInk: string;
  dangerGhostBorder: string;
}

export function buildDesktopOnboardingThemeTokens(
  themeId: unknown
): DesktopOnboardingThemeTokens {
  const spec = getVariantSpec(themeId);
  const c = spec.canvas;
  const isLight = spec.isLightCanvas;
  const linkCandidate =
    computeContrastRatio(c.ctaBg, c.panelBg) >= 4.5 &&
    computeContrastRatio(c.ctaBg, c.inputBg) >= 4.5
      ? c.ctaBg
      : isLight
        ? "#1D4ED8"
        : "#93C5FD";

  return {
    themeId: spec.id,
    colorScheme: isLight ? "light" : "dark",
    bg: c.appBg,
    surface: c.panelBg,
    surface2: c.inputBg,
    border: c.subtleBorder,
    borderStrong: c.panelBorder,
    text: c.panelInk,
    muted: c.panelMuted,
    accent: c.ctaBg,
    accentInk: c.ctaInk,
    linkInk: linkCandidate,
    okBg: isLight ? "#DCFCE7" : "#0A2E24",
    okBorder: isLight ? "#15803D" : "#10B981",
    okInk: isLight ? "#064E3B" : "#D1FAE5",
    warnBg: isLight ? "#FEF3C7" : "#33220B",
    warnBorder: isLight ? "#B45309" : "#F59E0B",
    warnInk: isLight ? "#78350F" : "#FEF3C7",
    errBg: isLight ? "#FEE2E2" : "#3B1219",
    errBorder: isLight ? "#B91C1C" : "#F87171",
    errInk: isLight ? "#7F1D1D" : "#FFE4E6",
    infoBg: isLight ? "#DBEAFE" : "#122447",
    infoBorder: isLight ? "#1D4ED8" : "#60A5FA",
    infoInk: isLight ? "#1E3A8A" : "#DBEAFE",
    dangerGhostInk: isLight ? "#991B1B" : "#FCA5A5",
    dangerGhostBorder: isLight ? "#B91C1C" : "#EF4444",
  };
}

// ============================================================================
// Pre-Paint Zero-FOUC CSS Custom Properties & Bootstrap Script
// ============================================================================

function resolveWeekdayCssTypography(weekdayClass: string): {
  size: string;
  weight: string;
  tracking: string;
  style: string;
} {
  const size = weekdayClass.includes("text-[10px]") ? "10px" : "11px";
  const weight = weekdayClass.includes("font-extrabold")
    ? "800"
    : weekdayClass.includes("font-bold")
      ? "700"
      : weekdayClass.includes("font-semibold")
        ? "600"
        : "500";
  const tracking = weekdayClass.includes("tracking-[0.14em]")
    ? "0.14em"
    : weekdayClass.includes("tracking-wide") && !weekdayClass.includes("tracking-wider")
      ? "0.025em"
      : "0.05em";
  const style = weekdayClass.includes("italic") ? "italic" : "normal";
  return { size, weight, tracking, style };
}

export function buildVariantCssVariables(variant: VariantSpec): Record<string, string> {
  const c = variant.canvas;
  const s = variant.palette.slot;
  const t = variant.typography;
  const swatch = resolveAccountIndicatorColors(
    variant,
    CANONICAL_ACCOUNT_COLOR_PALETTE[0],
    c.headerBg
  );
  const wk = resolveWeekdayCssTypography(t.weekdayClass);
  const isStendigToday = t.todayHeaderStyle === "stendig-block";
  const isRisoToday = t.todayHeaderStyle === "riso-stamp";
  const isPlateToday = t.todayHeaderStyle === "architectural-plate";

  return {
    "--dc-color-scheme": variant.isLightCanvas ? "light" : "dark",
    "--dc-theme-code": JSON.stringify(variant.code),
    "--dc-theme-swatch-core": swatch.coreBg,
    "--dc-theme-swatch-ring": swatch.ringColor,
    "--dc-font-sans": t.fontFamily,
    "--dc-font-dayhdr": t.dateHeaderFontFamily,
    "--dc-font-mono": t.monoFontFamily,
    "--dc-dayhdr-min-h": `${t.stickyHeaderHeightPx}px`,
    "--dc-daynum-size": `${t.dayNumberSizePx}px`,
    "--dc-daynum-weight": String(t.dayNumberWeight),
    "--dc-daynum-tracking": t.dayNumberTracking,
    "--dc-weekday-size": wk.size,
    "--dc-weekday-weight": wk.weight,
    "--dc-weekday-tracking": wk.tracking,
    "--dc-weekday-style": wk.style,
    "--dc-today-hdr-bg": isStendigToday ? c.todayBadgeBg : "transparent",
    "--dc-today-hdr-ink": isStendigToday ? c.todayBadgeInk : c.stickyDayHeaderInk,
    "--dc-today-num-bg": isStendigToday ? "transparent" : c.todayBadgeBg,
    "--dc-today-num-ink": c.todayBadgeInk,
    "--dc-today-num-radius": isStendigToday || isRisoToday ? "0px" : isPlateToday ? "2px" : "9999px",
    "--dc-today-num-pad": isStendigToday ? "0px" : isRisoToday || isPlateToday ? "2px 6px" : "4px 8px",
    "--dc-today-num-shadow": isRisoToday ? "2px 2px 0 #121216" : "none",
    "--dc-month-today-radius": isStendigToday || isRisoToday ? "1px" : "9999px",
    "--dc-month-today-shadow": isRisoToday ? "2px 2px 0 #121216" : "none",
    "--dc-card-radius": `${variant.geometry.radiusPx}px`,
    "--dc-app-bg": c.appBg,
    "--dc-app-ink": c.appInk,
    "--dc-app-muted": c.appMuted,
    "--dc-header-bg": c.headerBg,
    "--dc-header-ink": c.headerInk,
    "--dc-header-muted": c.headerMuted,
    "--dc-header-border": c.headerBorder,
    "--dc-header-ctrl-bg": c.headerControlBg,
    "--dc-header-ctrl-hover-bg": c.headerControlHoverBg,
    "--dc-header-ctrl-border": c.headerControlBorder,
    "--dc-header-focus-ring": c.headerFocusRing,
    "--dc-acct-bg": c.accountBarBg,
    "--dc-acct-ink": c.accountBarInk,
    "--dc-acct-muted": c.accountBarMuted,
    "--dc-acct-ctrl-bg": c.accountControlBg,
    "--dc-acct-ctrl-hover-bg": c.accountControlHoverBg,
    "--dc-acct-ctrl-border": c.accountControlBorder,
    "--dc-gutter-bg": c.gutterBg,
    "--dc-gutter-ink": c.gutterInk,
    "--dc-gutter-muted": c.gutterMuted,
    "--dc-gutter-border": c.gutterBorder,
    "--dc-grid-bg": c.gridBg,
    "--dc-today-col-bg": c.todayColumnBg,
    "--dc-weekend-col-bg": c.weekendColumnBg,
    "--dc-offmonth-bg": c.offMonthCellBg,
    "--dc-dayhdr-bg": c.stickyDayHeaderBg,
    "--dc-dayhdr-ink": c.stickyDayHeaderInk,
    "--dc-dayhdr-muted": c.stickyDayHeaderMuted,
    "--dc-today-badge-bg": c.todayBadgeBg,
    "--dc-today-badge-ink": c.todayBadgeInk,
    "--dc-today-weekday-ink": c.todayWeekdayInk,
    "--dc-cta-bg": c.ctaBg,
    "--dc-cta-ink": c.ctaInk,
    "--dc-tab-active-bg": c.activeTabBg,
    "--dc-tab-active-ink": c.activeTabInk,
    "--dc-panel-bg": c.panelBg,
    "--dc-panel-ink": c.panelInk,
    "--dc-panel-muted": c.panelMuted,
    "--dc-panel-border": c.panelBorder,
    "--dc-subtle-bg": c.subtleBg,
    "--dc-subtle-hover-bg": c.subtleHoverBg,
    "--dc-subtle-border": c.subtleBorder,
    "--dc-input-bg": c.inputBg,
    "--dc-input-ink": c.inputInk,
    "--dc-input-placeholder": c.inputPlaceholder,
    "--dc-input-border": c.inputBorder,
    "--dc-selected-row-bg": c.selectedRowBg,
    "--dc-selected-row-ink": c.selectedRowInk,
    "--dc-selected-row-border": c.selectedRowBorder,
    "--dc-toast-bg": c.toastBg,
    "--dc-toast-ink": c.toastInk,
    "--dc-toast-border": c.toastBorder,
    "--dc-focus-ring": c.focusRing,
    "--dc-focus-ring-inner": c.focusRingInner,
    "--dc-seam": variant.geometry.seamColor,
    "--dc-subseam": variant.geometry.subSeamColor,
    "--dc-col-border": variant.geometry.columnBorderColor,
    "--dc-now": variant.currentTime.lineColor,
    "--dc-slot-fill": s.fill,
    "--dc-slot-ink": s.ink,
    "--dc-slot-border": s.border,
    "--dc-slot-preview-fill": s.previewFill,
    "--dc-slot-preview-ink": s.previewInk,
    "--dc-slot-preview-border": s.previewBorder,
    "--dc-slot-hud-bg": s.hudBg,
    "--dc-slot-hud-ink": s.hudInk,
    "--dc-slot-hud-muted": s.hudMuted,
    "--dc-slot-hud-border": s.hudBorder,
    "--dc-slot-hud-accent-bg": s.hudAccentBg,
    "--dc-slot-hud-accent-ink": s.hudAccentInk,
  };
}

export function buildThemeCssVariablesBlock(): string {
  const blocks: string[] = [];
  for (const spec of ALL_VARIANT_SPECS) {
    const selector =
      spec.id === "baseline"
        ? `:root,\nhtml[data-davecal-theme="baseline"]`
        : `html[data-davecal-theme="${spec.id}"]`;
    const vars = buildVariantCssVariables(spec);
    const lines = [
      `  color-scheme: ${spec.isLightCanvas ? "light" : "dark"};`,
      ...Object.entries(vars).map(([k, v]) => `  ${k}: ${v};`),
    ];
    blocks.push(`${selector} {\n${lines.join("\n")}\n}`);
  }
  return blocks.join("\n\n");
}

/**
 * Synchronous pre-paint `<head>` script:
 * 1. Reads localStorage["davecal:theme-id"] inside try/catch.
 * 2. Falls back to Electron desktop preload `window.davecalDesktop.getInitialThemeId()` when
 *    localStorage was cleared by a same-origin desktop reconnect/config transition, and restores localStorage.
 * 3. Validates strictly with `Object.prototype.hasOwnProperty.call` against the 12-theme allowlist.
 * 4. Sets `document.documentElement.dataset.davecalTheme` before first paint.
 */
export const THEME_BOOTSTRAP_INLINE_SCRIPT = `(() => {
  var ALLOWED = { baseline: 0, v1: 0, v2: 1, v3: 1, v4: 0, v5: 1, v6: 1, v7: 1, v8: 1, v9: 1, v10: 0, remix: 1 };
  var hasOwn = Object.prototype.hasOwnProperty;
  var stored = null;
  try { stored = window.localStorage.getItem("${THEME_STORAGE_KEY}"); } catch (e) {}
  var fromDesktop = null;
  if (!stored || !hasOwn.call(ALLOWED, stored)) {
    try {
      if (window.davecalDesktop && typeof window.davecalDesktop.getInitialThemeId === "function") {
        fromDesktop = window.davecalDesktop.getInitialThemeId();
      }
    } catch (e) {}
    if (fromDesktop && hasOwn.call(ALLOWED, fromDesktop)) {
      stored = fromDesktop;
      try { window.localStorage.setItem("${THEME_STORAGE_KEY}", fromDesktop); } catch (e) {}
    }
  }
  var id = stored && hasOwn.call(ALLOWED, stored) ? stored : "baseline";
  var root = document.documentElement;
  root.setAttribute("data-davecal-theme", id);
  if (ALLOWED[id] === 1) { root.classList.remove("dark"); } else { root.classList.add("dark"); }
})();`;

// ============================================================================
// Pure WCAG 2.2 Relative Luminance & Contrast Verification Helpers
// ============================================================================

export function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    "#" +
    [clamp(r), clamp(g), clamp(b)]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

export function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    return [
      Number.parseInt(clean[0] + clean[0], 16),
      Number.parseInt(clean[1] + clean[1], 16),
      Number.parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (clean.length !== 6) {
    throw new Error(`Expected 6-digit hex color, received "${hex}"`);
  }
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

export function srgbChannelToLinear(channel8Bit: number): number {
  const c = channel8Bit / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function computeRelativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex);
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

export function computeContrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = computeRelativeLuminance(foregroundHex);
  const l2 = computeRelativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}
