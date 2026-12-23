import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ALL_VARIANT_SPECS,
  BASELINE_VARIANT,
  CANONICAL_ACCOUNT_COLOR_PALETTE,
  GALLERY_VARIANT_SPECS,
  PINNED_THEME_STORAGE_KEY,
  THEME_BOOTSTRAP_INLINE_SCRIPT,
  THEME_STORAGE_KEY,
  buildAccountColorMap,
  buildDesktopHudTheme,
  buildDesktopOnboardingThemeTokens,
  buildThemeCssVariablesBlock,
  composeFocusBoxShadow,
  computeContrastRatio,
  getVariantSpec,
  isValidThemeId,
  resolveAccountChord,
  resolveAccountChordFromColorHex,
  resolveAccountIndicatorColors,
  resolveCanonicalColorSlot,
  resolveThemeId,
  type ThemeId,
} from "../src/client/theme/variants";
import {
  cancelThemePreview,
  commitThemePreference,
  getThemePreferenceSnapshot,
  previewThemePreference,
  resetThemePreferenceStoreForTests,
  setPinnedThemePreference,
  subscribeThemePreference,
} from "../src/client/theme/useThemePreference";
import {
  buildDateRange,
  computeDayScheduleSemantics,
} from "../src/client/layout";
import {
  dispatchKeyboardAction,
  type KeyboardDispatchContext,
  type KeyboardEventLike,
} from "../src/client/keyboard/dispatcher";
import { buildCommandCenterItems } from "../src/client/keyboard/commands";
import { SHORTCUT_CATALOG } from "../src/client/keyboard/shortcuts";
import { CalendarGrid } from "../src/components/grid/CalendarGrid";
import { getDistinctAccountDots } from "../src/components/grid/EventCard";
import { AccountBar } from "../src/components/AccountBar";
import { EventPopover } from "../src/components/EventPopover";
import { QuickCreateBar } from "../src/components/QuickCreateBar";
import { buildSearchAccountPills, SearchModal } from "../src/components/SearchModal";
import { CommandCenter } from "../src/components/CommandCenter";
import { ShortcutHud } from "../src/components/ShortcutHud";
import { stepGalleryIndex, ThemeGalleryModal } from "../src/components/ThemeGalleryModal";
import {
  DesktopCalendarStore,
  evaluateDesktopSetThemeRequest,
  getOriginCacheFilename,
  getOriginThemeFilename,
  parseOriginThemePreference,
  serializeOriginThemePreference,
} from "../electron/menubar";
import { createSolidDotPng, createThemedDotPng } from "../electron/png.mjs";
import type {
  AccountRecord,
  CalendarEventRecord,
  MergedCalendarEvent,
  SubCalendarRecord,
} from "../src/types/calendar";

function makeAccount(
  id: string,
  colorHex: string,
  shortLabel: string,
  email = `${id}@example.com`,
): AccountRecord {
  return {
    id,
    email,
    displayName: shortLabel,
    shortLabel,
    colorHex,
    enabled: true,
    lastSyncedAt: "2026-12-15T10:00:00.000Z",
    syncError: null,
    changeSeq: "1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-15T10:00:00.000Z",
  };
}

function makeMergedEvent(overrides: Partial<MergedCalendarEvent> = {}): MergedCalendarEvent {
  return {
    mergeKey: "evt-1",
    iCalUid: "uid-evt-1",
    primaryEventId: "raw-evt-1",
    primaryAccountId: "acc-1",
    primaryColorHex: "#2563EB",
    primaryShortLabel: "Work",
    title: "Design Critique",
    description: "Notes at https://example.com/spec",
    location: "Studio B",
    htmlLink: "https://calendar.google.com/calendar/event?eid=abc",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    startIso: "2026-12-15T17:00:00.000Z",
    endIso: "2026-12-15T18:00:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    status: "confirmed",
    organizerEmail: "acc-1@example.com",
    attendees: [
      { email: "acc-1@example.com", self: true, responseStatus: "accepted" },
      { email: "peer@example.com", displayName: "Peer", responseStatus: "accepted" },
    ],
    recurringEventId: null,
    isDeclinedAll: false,
    isTentativeOnly: false,
    isMutedOnly: false,
    participations: [
      {
        accountId: "acc-1",
        subCalendarId: "cal-1",
        eventId: "raw-evt-1",
        googleEventId: "g-1",
        email: "acc-1@example.com",
        shortLabel: "Work",
        colorHex: "#2563EB",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "owner",
      },
    ],
    updatedAt: "2026-12-15T10:00:00.000Z",
    ...overrides,
  };
}

function blendRgbaOverHex(color: string, baseHex: string): string {
  if (/^#[0-9A-Fa-f]{6}$/.test(color.trim())) {
    return color.trim().toUpperCase();
  }
  const m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/.exec(
    color.trim(),
  );
  if (!m) return baseHex;
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  const a = Number(m[4]);
  const br = Number.parseInt(baseHex.slice(1, 3), 16);
  const bg = Number.parseInt(baseHex.slice(3, 5), 16);
  const bb = Number.parseInt(baseHex.slice(5, 7), 16);
  const out = [
    Math.round(r * a + br * (1 - a)),
    Math.round(g * a + bg * (1 - a)),
    Math.round(b * a + bb * (1 - a)),
  ];
  return (
    "#" +
    out
      .map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

test("globals.css stays in exact byte parity with buildThemeCssVariablesBlock()", () => {
  const globalsPath = path.resolve(__dirname, "..", "src", "app", "globals.css");
  const globalsCss = fs.readFileSync(globalsPath, "utf8");
  const expectedBlock = buildThemeCssVariablesBlock();
  assert.equal(
    globalsCss.includes(expectedBlock),
    true,
    "src/app/globals.css must contain the exact output of buildThemeCssVariablesBlock()",
  );
});

test("prototype-safe theme validation accepts all 12 editions and rejects Object.prototype keys", () => {
  assert.equal(ALL_VARIANT_SPECS.length, 12);
  assert.equal(GALLERY_VARIANT_SPECS.length, 12);
  assert.equal(GALLERY_VARIANT_SPECS[0].id, "remix");
  assert.equal(GALLERY_VARIANT_SPECS[0].recommended, true);
  assert.equal(GALLERY_VARIANT_SPECS[1].id, "baseline");
  assert.equal(GALLERY_VARIANT_SPECS[1].isDefault, true);

  const expectedIds: ThemeId[] = [
    "baseline",
    "v1",
    "v2",
    "v3",
    "v4",
    "v5",
    "v6",
    "v7",
    "v8",
    "v9",
    "v10",
    "remix",
  ];
  for (const id of expectedIds) {
    assert.equal(isValidThemeId(id), true);
    assert.equal(resolveThemeId(id), id);
    assert.equal(getVariantSpec(id).id, id);
  }

  for (const invalid of [
    "constructor",
    "__proto__",
    "toString",
    "valueOf",
    "hasOwnProperty",
    "",
    "v0",
    "v11",
    "REMIX",
    null,
    undefined,
    42,
    {},
  ]) {
    assert.equal(isValidThemeId(invalid), false, `must reject ${String(invalid)}`);
    assert.equal(resolveThemeId(invalid), "baseline");
    assert.equal(getVariantSpec(invalid).id, "baseline");
  }
});

test("all 12 editions pass WCAG text (>=4.5:1), card boundary (>=3:1), two-layer focus (>=3:1), badge, dot, and HUD contrast audits", () => {
  for (const spec of ALL_VARIANT_SPECS) {
    const c = spec.canvas;
    const localCanvases = [
      c.gridBg,
      blendRgbaOverHex(c.todayColumnBg, c.gridBg),
      blendRgbaOverHex(c.weekendColumnBg, c.gridBg),
      c.offMonthCellBg,
      ...(c.hourBands?.map((b) => b.bg) ?? []),
    ];

    // Shell & modal text contrast (>= 4.5:1)
    assert.ok(computeContrastRatio(c.appInk, c.appBg) >= 4.5, `${spec.id} appInk`);
    assert.ok(computeContrastRatio(c.headerInk, c.headerBg) >= 4.5, `${spec.id} headerInk`);
    assert.ok(computeContrastRatio(c.accountBarInk, c.accountBarBg) >= 4.5, `${spec.id} accountBarInk`);
    assert.ok(computeContrastRatio(c.stickyDayHeaderInk, c.stickyDayHeaderBg) >= 4.5, `${spec.id} dayHdrInk`);
    assert.ok(computeContrastRatio(c.todayBadgeInk, c.todayBadgeBg) >= 4.5, `${spec.id} todayBadge`);
    assert.ok(computeContrastRatio(c.ctaInk, c.ctaBg) >= 4.5, `${spec.id} cta`);
    assert.ok(computeContrastRatio(c.activeTabInk, c.activeTabBg) >= 4.5, `${spec.id} activeTab`);
    assert.ok(computeContrastRatio(c.panelInk, c.panelBg) >= 4.5, `${spec.id} panelInk`);
    assert.ok(computeContrastRatio(c.inputInk, c.inputBg) >= 4.5, `${spec.id} inputInk`);
    assert.ok(computeContrastRatio(c.selectedRowInk, c.selectedRowBg) >= 4.5, `${spec.id} selectedRow`);
    assert.ok(computeContrastRatio(c.toastInk, c.toastBg) >= 4.5, `${spec.id} toast`);
    assert.ok(
      computeContrastRatio(spec.palette.slot.hudInk, spec.palette.slot.hudBg) >= 4.5,
      `${spec.id} slotHud`,
    );
    assert.ok(
      computeContrastRatio(spec.palette.slot.hudAccentInk, spec.palette.slot.hudAccentBg) >= 4.5,
      `${spec.id} slotHudAccent`,
    );

    // Two-layer focus halo guarantees >= 3.0:1 against every local surface and between its two rings
    assert.ok(
      computeContrastRatio(c.focusRing, c.focusRingInner) >= 3.0,
      `${spec.id} focusRing vs focusRingInner`,
    );
    const composedShadow = composeFocusBoxShadow(spec.texture.cardShadow, c.focusRing, c.focusRingInner);
    assert.match(composedShadow, /0 0 0 1\.5px/);
    assert.match(composedShadow, /0 0 0 3\.5px/);
    for (const bg of [...localCanvases, c.panelBg]) {
      const bestHalo = Math.max(
        computeContrastRatio(c.focusRing, bg),
        computeContrastRatio(c.focusRingInner, bg),
      );
      assert.ok(bestHalo >= 3.0, `${spec.id} focus halo on ${bg}: ${bestHalo.toFixed(2)}`);
    }

    // All 8 account chords
    spec.palette.chords.forEach((chord, idx) => {
      for (const fill of [chord.fill, chord.hatchFill]) {
        assert.ok(
          computeContrastRatio(chord.ink, fill) >= 4.5,
          `${spec.id} chord[${idx}] ink on ${fill}`,
        );
        assert.ok(
          computeContrastRatio(chord.metaInk, fill) >= 4.5,
          `${spec.id} chord[${idx}] metaInk on ${fill}`,
        );
      }
      assert.ok(
        computeContrastRatio(chord.badgeInk, chord.badgeBg) >= 4.5,
        `${spec.id} chord[${idx}] badgeInk on badgeBg`,
      );
      for (const bg of localCanvases) {
        const boundary = Math.max(
          computeContrastRatio(chord.fill, bg),
          computeContrastRatio(chord.perimeter, bg),
        );
        assert.ok(
          boundary >= 3.0,
          `${spec.id} chord[${idx}] card boundary on ${bg}: ${boundary.toFixed(2)}`,
        );
      }
    });

    // Status chords
    for (const [label, sc] of [
      ["declined", spec.palette.declined],
      ["muted", spec.palette.muted],
      ["draggingSource", spec.palette.draggingSource],
    ] as const) {
      assert.ok(computeContrastRatio(sc.ink, sc.fill) >= 4.5, `${spec.id} ${label} ink`);
      assert.ok(computeContrastRatio(sc.metaInk, sc.fill) >= 4.5, `${spec.id} ${label} metaInk`);
    }
    assert.ok(
      computeContrastRatio(spec.palette.dragPreview.ink, spec.palette.dragPreview.fill) >= 4.5,
      `${spec.id} dragPreview ink`,
    );

    // Account dots, desktop HUD, and desktop settings tokens across all 8 canonical colors
    for (const hex of CANONICAL_ACCOUNT_COLOR_PALETTE) {
      for (const surface of [c.panelBg, c.selectedRowBg, c.accountBarBg]) {
        const ind = resolveAccountIndicatorColors(spec, hex, surface);
        const dotContrast = Math.max(
          computeContrastRatio(ind.coreBg, surface),
          computeContrastRatio(ind.ringColor, surface),
        );
        assert.ok(
          dotContrast >= 3.0,
          `${spec.id} dot(${hex}) on ${surface}: ${dotContrast.toFixed(2)}`,
        );
      }
      const hud = buildDesktopHudTheme(spec.id, hex);
      assert.ok(computeContrastRatio(hud.ink, hud.bg) >= 4.5, `${spec.id} hud.ink`);
      assert.ok(computeContrastRatio(hud.metaInk, hud.bg) >= 4.5, `${spec.id} hud.metaInk`);
      assert.ok(computeContrastRatio(hud.joinInk, hud.joinBg) >= 4.5, `${spec.id} hud.join`);
      assert.ok(
        Math.max(
          computeContrastRatio(hud.dotCore, hud.bg),
          computeContrastRatio(hud.dotRing, hud.bg),
        ) >= 3.0,
        `${spec.id} hud.dot`,
      );
    }

    const ob = buildDesktopOnboardingThemeTokens(spec.id);
    assert.ok(computeContrastRatio(ob.text, ob.surface) >= 4.5, `${spec.id} onboarding text`);
    assert.ok(computeContrastRatio(ob.accentInk, ob.accent) >= 4.5, `${spec.id} onboarding cta`);
    assert.ok(computeContrastRatio(ob.okInk, ob.okBg) >= 4.5, `${spec.id} onboarding ok badge`);
    assert.ok(computeContrastRatio(ob.warnInk, ob.warnBg) >= 4.5, `${spec.id} onboarding warn badge`);
    assert.ok(computeContrastRatio(ob.errInk, ob.errBg) >= 4.5, `${spec.id} onboarding error alert`);
    assert.ok(computeContrastRatio(ob.infoInk, ob.infoBg) >= 4.5, `${spec.id} onboarding info alert`);
    assert.ok(computeContrastRatio(ob.linkInk, ob.surface) >= 4.5, `${spec.id} onboarding link on surface`);
    assert.ok(computeContrastRatio(ob.linkInk, ob.surface2) >= 4.5, `${spec.id} onboarding link on surface2`);
    assert.ok(
      computeContrastRatio(ob.dangerGhostInk, ob.surface) >= 4.5,
      `${spec.id} onboarding danger ghost on surface`,
    );
    assert.ok(
      computeContrastRatio(ob.dangerGhostInk, ob.surface2) >= 4.5,
      `${spec.id} onboarding danger ghost on surface2`,
    );

    // Every single edition (including V2 Stendig Ink and V8 Riso Memphis) must distinguish all 8 canonical slots
    for (const surface of [c.panelBg, c.accountBarBg]) {
      const pairs = new Set(
        CANONICAL_ACCOUNT_COLOR_PALETTE.map((hex) => {
          const ind = resolveAccountIndicatorColors(spec, hex, surface);
          return `${ind.coreBg}|${ind.ringColor}`;
        }),
      );
      assert.equal(
        pairs.size,
        8,
        `${spec.id} must produce 8 distinct (coreBg, ringColor) indicator pairs on ${surface}`,
      );
    }
  }
});

test("resolveCanonicalColorSlot maps canonical palette 1:1 and hashes custom hexes deterministically", () => {
  CANONICAL_ACCOUNT_COLOR_PALETTE.forEach((hex, idx) => {
    const res = resolveCanonicalColorSlot(hex.toLowerCase());
    assert.equal(res.slot, idx);
    assert.equal(res.isCanonical, true);
    assert.equal(res.normalizedHex, hex.toUpperCase());
  });

  // Two accounts sharing the same canonical colorHex resolve to the same chord slot (never reshuffled by index)
  const remix = getVariantSpec("remix");
  const map = buildAccountColorMap([
    makeAccount("a1", "#059669", "One"),
    makeAccount("a2", "#059669", "Two"),
  ]);
  assert.deepEqual(
    resolveAccountChord(remix, { accountId: "a1", accountColorById: map }),
    resolveAccountChord(remix, { accountId: "a2", accountColorById: map }),
  );

  // Custom 6-digit hex hashes deterministically and preserves custom edge in Classic
  const customA = resolveCanonicalColorSlot("#12ab34");
  const customB = resolveCanonicalColorSlot("#12AB34");
  assert.equal(customA.isCanonical, false);
  assert.equal(customA.slot, customB.slot);
  const classicCustom = resolveAccountChordFromColorHex(BASELINE_VARIANT, "#12ab34");
  assert.equal(classicCustom.edge, "#12AB34");
  assert.ok(computeContrastRatio(classicCustom.ink, classicCustom.fill) >= 4.5);
});

test("pre-paint <head> THEME_BOOTSTRAP_INLINE_SCRIPT handles localStorage, desktop preload fallback, prototype keys, and storage errors", () => {
  function runBootstrap(opts: {
    stored?: string | null;
    throwStorage?: boolean;
    desktopInitial?: unknown;
  }) {
    const attrs = new Map<string, string>();
    const classes = new Set<string>(["dark"]);
    const storage = new Map<string, string>();
    if (opts.stored !== undefined && opts.stored !== null) {
      storage.set(THEME_STORAGE_KEY, opts.stored);
    }

    const windowObj: Record<string, unknown> = {
      localStorage: {
        getItem(k: string) {
          if (opts.throwStorage) throw new Error("SecurityError");
          return storage.get(k) ?? null;
        },
        setItem(k: string, v: string) {
          if (opts.throwStorage) throw new Error("SecurityError");
          storage.set(k, v);
        },
      },
    };
    if (opts.desktopInitial !== undefined) {
      windowObj.davecalDesktop = {
        getInitialThemeId: () => opts.desktopInitial,
      };
    }

    const context = vm.createContext({
      window: windowObj,
      document: {
        documentElement: {
          setAttribute(k: string, v: string) {
            attrs.set(k, v);
          },
          classList: {
            add(cls: string) {
              classes.add(cls);
            },
            remove(cls: string) {
              classes.delete(cls);
            },
          },
        },
      },
    });
    vm.runInContext(THEME_BOOTSTRAP_INLINE_SCRIPT, context);
    return {
      themeAttr: attrs.get("data-davecal-theme"),
      hasDarkClass: classes.has("dark"),
      storedAfter: storage.get(THEME_STORAGE_KEY) ?? null,
    };
  }

  // Saved light edition -> no flash, removes .dark
  assert.deepEqual(runBootstrap({ stored: "remix" }), {
    themeAttr: "remix",
    hasDarkClass: false,
    storedAfter: "remix",
  });

  // Saved dark edition -> keeps .dark
  assert.deepEqual(runBootstrap({ stored: "v4" }), {
    themeAttr: "v4",
    hasDarkClass: true,
    storedAfter: "v4",
  });

  // Cleared localStorage in Electron desktop -> falls back to synchronous preload getInitialThemeId() and restores localStorage
  assert.deepEqual(runBootstrap({ stored: null, desktopInitial: "v8" }), {
    themeAttr: "v8",
    hasDarkClass: false,
    storedAfter: "v8",
  });

  // Prototype-pollution key rejected cleanly
  assert.deepEqual(runBootstrap({ stored: "constructor" }), {
    themeAttr: "baseline",
    hasDarkClass: true,
    storedAfter: "constructor",
  });

  // Restricted WebStorage does not throw
  assert.deepEqual(runBootstrap({ throwStorage: true }), {
    themeAttr: "baseline",
    hasDarkClass: true,
    storedAfter: null,
  });
});

test("scheduleSemantics keeps muted & tentative timed events busy and aligns DST wall-clock rails vs elapsed 24h ratios", () => {
  const dec15Col = buildDateRange({
    mode: "day",
    anchorDate: "2026-12-15T12:00:00.000Z",
    timeZone: "America/Los_Angeles",
    todayKey: "2026-12-15",
  }).days[0];

  // Muted & tentative timed events remain busy (100% parity with Slots); ghost, declined, cancelled, and all-day are excluded
  const regularDay = computeDayScheduleSemantics(
    [
      // Muted meeting 10:00 - 11:30 PST (18:00Z - 19:30Z) -> MUST block free chamber!
      makeMergedEvent({
        mergeKey: "muted-1",
        isMutedOnly: true,
        startIso: "2026-12-15T18:00:00.000Z",
        endIso: "2026-12-15T19:30:00.000Z",
      }),
      // Ghost block 13:00 - 15:00 PST -> MUST be ignored
      makeMergedEvent({
        mergeKey: "__quick_create_ghost__",
        startIso: "2026-12-15T21:00:00.000Z",
        endIso: "2026-12-15T23:00:00.000Z",
      }),
      // Declined meeting 14:00 - 15:00 PST -> MUST be ignored
      makeMergedEvent({
        mergeKey: "declined-1",
        isDeclinedAll: true,
        startIso: "2026-12-15T22:00:00.000Z",
        endIso: "2026-12-15T23:00:00.000Z",
      }),
    ],
    dec15Col,
    "America/Los_Angeles",
  );

  assert.equal(regularDay.workingOccupiedMinutes, 90);
  // Working hours 09:00-18:00 with muted busy 10:00-11:30 leaves 09:00-10:00 (60m < 90m) and 11:30-18:00 (390m >= 90m)
  assert.equal(regularDay.freeOpenings90m.length, 1);
  assert.equal(regularDay.freeOpenings90m[0].topMinutes, 11 * 60 + 30);
  assert.equal(
    regularDay.freeOpenings90m[0].topMinutes + regularDay.freeOpenings90m[0].durationMinutes,
    18 * 60,
  );

  // Spring-Forward DST day: 2026-03-08 in America/Los_Angeles (23h = 1,380 elapsed minutes)
  // Meeting 10:00 AM - 11:00 AM PDT (17:00Z - 18:00Z)
  const dstSpringCol = buildDateRange({
    mode: "day",
    anchorDate: "2026-03-08T19:00:00.000Z",
    timeZone: "America/Los_Angeles",
    todayKey: "2026-03-08",
  }).days[0];

  const dstSpring = computeDayScheduleSemantics(
    [
      makeMergedEvent({
        mergeKey: "dst-meet",
        startIso: "2026-03-08T17:00:00.000Z",
        endIso: "2026-03-08T18:00:00.000Z",
      }),
    ],
    dstSpringCol,
    "America/Los_Angeles",
  );

  assert.equal(dstSpring.dayDurationMs / 60_000, 1380);
  // 09:00-10:00 free working interval uses wall-clock topMinutes = 540 -> 504px at 56px/hr
  assert.equal(dstSpring.rawWorkingFree[0].topMinutes, 540);
  assert.equal((dstSpring.rawWorkingFree[0].topMinutes / 60) * 56, 504);

  const busySegs = dstSpring.fullDaySegments.filter((s) => s.kind === "busy");
  assert.equal(busySegs.length, 1);
  // V9 vertical TimeGrid rail uses wallTopMinutes/wallBottomMinutes (600..660 -> 560px..616px)
  assert.equal(busySegs[0].wallTopMinutes, 600);
  assert.equal(busySegs[0].wallBottomMinutes, 660);
  // V9 Month working-window proportion: 60m out of 540m working day = 1/9
  assert.ok(Math.abs(dstSpring.workingOccupiedRatio - 60 / 540) < 1e-6);
  // V10 / V★ 24h elapsed spectrum: 9 elapsed hours (540m) to 10 elapsed hours (600m) out of 1,380m
  assert.ok(Math.abs(busySegs[0].startRatio - 540 / 1380) < 1e-6);
  assert.ok(Math.abs(busySegs[0].endRatio - 600 / 1380) < 1e-6);

  // Fall-Back DST day: 2026-11-01 in America/Los_Angeles (25h = 1,500 elapsed minutes)
  const dstFallCol = buildDateRange({
    mode: "day",
    anchorDate: "2026-11-01T19:00:00.000Z",
    timeZone: "America/Los_Angeles",
    todayKey: "2026-11-01",
  }).days[0];
  const dstFall = computeDayScheduleSemantics([], dstFallCol, "America/Los_Angeles");
  assert.equal(dstFall.dayDurationMs / 60_000, 1500);

  // Conflict detection captures simultaneous overlaps and ignores back-to-back touching endpoints
  const conflictSem = computeDayScheduleSemantics(
    [
      makeMergedEvent({
        mergeKey: "c1",
        startIso: "2026-12-15T17:00:00.000Z",
        endIso: "2026-12-15T18:00:00.000Z",
      }),
      makeMergedEvent({
        mergeKey: "c2",
        startIso: "2026-12-15T17:30:00.000Z",
        endIso: "2026-12-15T18:30:00.000Z",
      }),
      makeMergedEvent({
        mergeKey: "back-to-back",
        startIso: "2026-12-15T18:30:00.000Z",
        endIso: "2026-12-15T19:00:00.000Z",
      }),
    ],
    dec15Col,
    "America/Los_Angeles",
  );
  assert.equal(conflictSem.hasConflict, true);
  assert.equal(conflictSem.conflicts.length, 1);
  assert.equal(conflictSem.conflicts[0].concurrency, 2);
});

test("CalendarGrid renders all 48 (12 editions × 4 views) combinations deterministically without SSR clock drift", () => {
  const accounts = [
    makeAccount("acc-1", "#2563EB", "Work"),
    makeAccount("acc-2", "#059669", "Personal"),
  ];
  const microMerged = makeMergedEvent({
    mergeKey: "micro-multi",
    startIso: "2026-12-15T17:00:00.000Z",
    endIso: "2026-12-15T17:15:00.000Z",
    participations: [
      {
        accountId: "acc-1",
        subCalendarId: "cal-1a",
        eventId: "e1a",
        googleEventId: "g1a",
        email: "acc-1@example.com",
        shortLabel: "Work",
        colorHex: "#2563EB",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "owner",
      },
      {
        accountId: "acc-1",
        subCalendarId: "cal-1b",
        eventId: "e1b",
        googleEventId: "g1b",
        email: "acc-1@example.com",
        shortLabel: "Work",
        colorHex: "#2563EB",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "owner",
      },
      {
        accountId: "acc-2",
        subCalendarId: "cal-2",
        eventId: "e2",
        googleEventId: "g2",
        email: "acc-2@example.com",
        shortLabel: "Personal",
        colorHex: "#059669",
        selfResponseStatus: "accepted",
        isMutedCalendar: false,
        accessRole: "owner",
      },
    ],
  });
  const overlapPeer = makeMergedEvent({
    mergeKey: "overlap-peer",
    primaryAccountId: "acc-2",
    primaryColorHex: "#059669",
    primaryShortLabel: "Personal",
    title: "Overlap Check",
    startIso: "2026-12-15T17:05:00.000Z",
    endIso: "2026-12-15T18:00:00.000Z",
    isTentativeOnly: true,
  });

  // getDistinctAccountDots deduplicates two sub-calendars on acc-1 while keeping acc-1 + acc-2
  const remixSpec = getVariantSpec("remix");
  const distinctDots = getDistinctAccountDots(
    microMerged,
    remixSpec,
    remixSpec.palette.chords[0].fill,
    buildAccountColorMap(accounts),
  );
  assert.equal(distinctDots.length, 2);
  assert.deepEqual(
    distinctDots.map((d) => d.accountId),
    ["acc-1", "acc-2"],
  );

  // When nowIso is omitted during SSR, live clock indicator is suppressed deterministically
  const ssrNoNow = renderToStaticMarkup(
    React.createElement(CalendarGrid, {
      viewMode: "week",
      anchorDate: "2026-12-15T12:00:00.000Z",
      todayKey: "2026-12-15",
      timeZone: "America/Los_Angeles",
      accounts,
      events: [microMerged, overlapPeer],
      variantSpec: getVariantSpec("remix"),
    }),
  );
  assert.doesNotMatch(ssrNoNow, /data-current-time-line="true"/);

  for (const spec of ALL_VARIANT_SPECS) {
    for (const viewMode of ["day", "nday", "week", "month"] as const) {
      const html = renderToStaticMarkup(
        React.createElement(CalendarGrid, {
          viewMode,
          anchorDate: "2026-12-15T12:00:00.000Z",
          todayKey: "2026-12-15",
          nowIso: "2026-12-15T17:30:00.000Z",
          timeZone: "America/Los_Angeles",
          accounts,
          events: [microMerged, overlapPeer],
          variantSpec: spec,
        }),
      );
      assert.match(html, /Design Critique/);
      if (viewMode !== "month") {
        assert.match(html, /data-current-time-line="true"/);
        // Micro 15m multi-account card keeps compact multi-account pips
        assert.match(html, /data-multi-account-pips="true"/);
        assert.match(html, /aria-label="2 accounts"/);
        // EventCard uses CSS custom property shadow composition (.dc-event-card) rather than inline box-shadow
        assert.match(html, /dc-event-card/);
        assert.doesNotMatch(html, /data-calendar-event="true"[^>]*style="[^"]*box-shadow:/);
      }
    }
  }

  // V9 Fall-Back 25h DST day (2026-11-01 01:45 PDT -> 01:15 PST): free rail segments render before busy segments
  const fallBackMeet = makeMergedEvent({
    mergeKey: "fb-1am",
    startIso: "2026-11-01T08:45:00.000Z", // 01:45 PDT
    endIso: "2026-11-01T09:15:00.000Z", // 01:15 PST
  });
  const v9FallBackHtml = renderToStaticMarkup(
    React.createElement(CalendarGrid, {
      viewMode: "day",
      anchorDate: "2026-11-01T19:00:00.000Z",
      todayKey: "2026-11-01",
      nowIso: "2026-11-01T19:00:00.000Z",
      timeZone: "America/Los_Angeles",
      accounts,
      events: [fallBackMeet],
      variantSpec: getVariantSpec("v9"),
    }),
  );
  const railMatch = /data-riley-day-rail="2026-11-01"[^>]*>([\s\S]*?)<\/div>/.exec(v9FallBackHtml);
  assert.ok(railMatch, "V9 must render vertical cadence rail on Fall-Back day");
  const kinds = Array.from(
    railMatch![1].matchAll(/data-riley-segment-kind="(free|busy|conflict)"/g),
  ).map((m) => m[1]);
  const lastFreeIdx = kinds.lastIndexOf("free");
  const firstBusyIdx = kinds.indexOf("busy");
  assert.ok(firstBusyIdx > lastFreeIdx, `Expected all free rail segments before busy segments, got ${kinds.join(",")}`);
});

test("EventPopover, AccountBar, QuickCreateBar, SearchModal, and ThemeGalleryModal preserve production invariants across editions", () => {
  const accounts = [
    makeAccount("acc-1", "#059669", "Work"),
    makeAccount("acc-2", "#7C3AED", "Personal"),
  ];
  const event = makeMergedEvent({
    primaryAccountId: "acc-1",
    primaryColorHex: "#059669",
  });

  // EventPopover MUST preserve <a href="..."> even when onJoinMeeting is provided
  const popoverHtml = renderToStaticMarkup(
    React.createElement(EventPopover, {
      event,
      accounts,
      variantSpec: getVariantSpec("remix"),
      timeZone: "America/Los_Angeles",
      onJoinMeeting: () => {},
    }),
  );
  assert.match(popoverHtml, /<a [^>]*href="https:\/\/meet\.google\.com\/abc-defg-hij"/);
  assert.match(popoverHtml, /data-join-meeting="true"/);

  // AccountBar preserves bg-emerald-400 and renders verified Solo badge in V★
  const accountBarHtml = renderToStaticMarkup(
    React.createElement(AccountBar, {
      accounts,
      calendars: [],
      soloAccountId: "acc-1",
      variantSpec: getVariantSpec("remix"),
    }),
  );
  assert.match(accountBarHtml, /bg-emerald-400/);
  assert.match(accountBarHtml, /Solo/);

  // QuickCreateBar preserves #059669 in Classic and renders chord fill in V★
  const qcClassic = renderToStaticMarkup(
    React.createElement(QuickCreateBar, {
      open: true,
      accounts,
      selectedAccountId: "acc-1",
      timeZone: "America/Los_Angeles",
      onClose: () => {},
    }),
  );
  assert.equal(qcClassic.includes("#059669"), true);

  const qcRemix = renderToStaticMarkup(
    React.createElement(QuickCreateBar, {
      open: true,
      accounts,
      variantSpec: getVariantSpec("remix"),
      selectedAccountId: "acc-1",
      timeZone: "America/Los_Angeles",
      onClose: () => {},
    }),
  );
  assert.equal(qcRemix.toUpperCase().includes("#FFF3BA"), true);

  // SearchModal buildSearchAccountPills preserves distinct same-account sub-calendar participations with unique keys & disambiguated labels
  const fallbackPills = buildSearchAccountPills(
    makeMergedEvent({ participations: [] }),
    buildAccountColorMap(accounts),
  );
  assert.equal(fallbackPills.length, 1);
  assert.equal(fallbackPills[0].key, "evt-1:primary:acc-1:raw-evt-1");

  const dupAccountPills = buildSearchAccountPills(
    makeMergedEvent({
      participations: [
        {
          accountId: "acc-1",
          subCalendarId: "c1",
          eventId: "e1",
          googleEventId: "g1",
          email: "acc-1@example.com",
          shortLabel: "Work",
          colorHex: "#2563EB",
          selfResponseStatus: "accepted",
          isMutedCalendar: false,
          accessRole: "owner",
        },
        {
          accountId: "acc-1",
          subCalendarId: "c2",
          eventId: "e2",
          googleEventId: "g2",
          email: "acc-1@example.com",
          shortLabel: "Work",
          colorHex: "#2563EB",
          selfResponseStatus: "accepted",
          isMutedCalendar: false,
          accessRole: "owner",
        },
      ],
    }),
    buildAccountColorMap(accounts),
    new Map([
      ["c1", "Primary"],
      ["c2", "Engineering"],
    ]),
  );
  assert.equal(dupAccountPills.length, 2);
  assert.notEqual(dupAccountPills[0].key, dupAccountPills[1].key);
  assert.equal(dupAccountPills[0].shortLabel, "Work · Primary");
  assert.equal(dupAccountPills[1].shortLabel, "Work · Engineering");
  assert.equal(dupAccountPills[0].colorHex, "#059669");

  const searchHtml = renderToStaticMarkup(
    React.createElement(SearchModal, {
      open: true,
      onClose: () => {},
      events: [event],
      accounts,
      variantSpec: getVariantSpec("v2"),
      onSelectEvent: () => {},
    }),
  );
  assert.match(searchHtml, /Search events/);

  const cmdHtml = renderToStaticMarkup(
    React.createElement(CommandCenter, {
      open: true,
      onClose: () => {},
      accounts,
      viewMode: "week",
      activeThemeId: "remix",
      onJumpToDate: () => {},
      onToggleAccount: () => {},
      onSoloAccount: () => {},
      onShowAllAccounts: () => {},
      onSetView: () => {},
      onToday: () => {},
      onSync: () => {},
    }),
  );
  assert.match(cmdHtml, /Open Theme Gallery/);

  const hudHtml = renderToStaticMarkup(
    React.createElement(ShortcutHud, {
      open: true,
      onClose: () => {},
    }),
  );
  assert.match(hudHtml, /Shift\+T/);

  // ThemeGalleryModal renders all 12 cards and steps 3-column index cleanly
  const galleryHtml = renderToStaticMarkup(
    React.createElement(ThemeGalleryModal, {
      open: true,
      committedThemeId: "baseline",
      pinnedThemeId: "remix",
      previewThemeId: "v3",
      onPreviewTheme: () => {},
      onApplyTheme: () => {},
      onCancel: () => {},
      onPinTheme: () => {},
      onSwapPinnedTheme: () => {},
    }),
  );
  assert.match(galleryHtml, /Kasane Daylight Synthesis/);
  assert.match(galleryHtml, /Recommended/);
  assert.match(galleryHtml, /Classic Charcoal/);
  assert.match(galleryHtml, /Turrell Skyspace/);

  // ThemeGalleryModal derives Apply target from previewThemeId ?? committedThemeId (never stale after A↔B swap!)
  const swappedGalleryHtml = renderToStaticMarkup(
    React.createElement(ThemeGalleryModal, {
      open: true,
      committedThemeId: "remix",
      pinnedThemeId: "baseline",
      previewThemeId: null,
      onPreviewTheme: () => {},
      onApplyTheme: () => {},
      onCancel: () => {},
      onPinTheme: () => {},
      onSwapPinnedTheme: () => {},
    }),
  );
  assert.match(swappedGalleryHtml, /Apply V★/);

  assert.equal(stepGalleryIndex(0, "ArrowRight", 12, 3), 1);
  assert.equal(stepGalleryIndex(0, "ArrowLeft", 12, 3), 11);
  assert.equal(stepGalleryIndex(1, "ArrowDown", 12, 3), 4);
  assert.equal(stepGalleryIndex(10, "ArrowDown", 12, 3), 1);
  assert.equal(stepGalleryIndex(1, "ArrowUp", 12, 3), 10);
});

test("keyboard dispatcher & CommandCenter wire Shift+T, Escape priority over Slots/inputs, and direct theme commands", () => {
  const mkKey = (
    key: string,
    overrides: Partial<KeyboardEventLike> = {},
  ): KeyboardEventLike => ({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  });

  const baseState: KeyboardDispatchContext = {
    viewMode: "week",
    anchorDate: new Date("2026-12-15T12:00:00.000Z"),
    visibleEvents: [],
    accounts: [],
    focusedMergeKey: null,
    selectedMergeKey: null,
    activeOverlay: "none",
  };

  // Shift+T opens gallery when idle (including while Slots mode is active so users can preview Slots across themes!)
  const openIdle = dispatchKeyboardAction(
    mkKey("T", { code: "KeyT", shiftKey: true }),
    { ...baseState, activeOverlay: "slots", isSlotsActive: true },
  );
  assert.deepEqual(openIdle, { type: "toggle-theme-gallery" });

  // Shift+T inside open ThemeGalleryModal toggles it closed symmetrically
  const closeToggle = dispatchKeyboardAction(
    mkKey("T", { code: "KeyT", shiftKey: true }),
    { ...baseState, activeOverlay: "theme-gallery" },
  );
  assert.deepEqual(closeToggle, { type: "toggle-theme-gallery" });

  // Shift+T is suppressed during active pointer gesture, event drag, editable input, or external modal
  assert.equal(
    dispatchKeyboardAction(
      mkKey("T", { code: "KeyT", shiftKey: true }),
      { ...baseState, isPointerGestureActive: true },
    ),
    null,
  );
  assert.deepEqual(
    dispatchKeyboardAction(
      mkKey("T", { code: "KeyT", shiftKey: true }),
      { ...baseState, isEventDragActive: true },
    ),
    { type: "suppress-during-drag" },
  );
  assert.equal(
    dispatchKeyboardAction(
      mkKey("T", { code: "KeyT", shiftKey: true }),
      { ...baseState, isEditableTarget: true },
    ),
    null,
  );

  // While ThemeGalleryModal is open, Escape closes gallery even if Slots is active or target is editable
  const escInGallery = dispatchKeyboardAction(
    mkKey("Escape"),
    {
      ...baseState,
      activeOverlay: "theme-gallery",
      isEditableTarget: true,
      isSlotsActive: true,
    },
  );
  assert.deepEqual(escInGallery, { type: "close-theme-gallery" });

  // Cmd+K is suppressed inside ThemeGalleryModal (matching blocking modal contract)
  const cmdKInGallery = dispatchKeyboardAction(
    mkKey("k", { code: "KeyK", metaKey: true }),
    { ...baseState, activeOverlay: "theme-gallery" },
  );
  assert.equal(cmdKInGallery, null);

  // Shortcut HUD documents Shift+T
  const hasShiftT = SHORTCUT_CATALOG.some((item) => item.keys.includes("Shift+T"));
  assert.equal(hasShiftT, true);

  // CommandCenter exposes Open Theme Gallery + all 12 direct theme items
  const cmdItems = buildCommandCenterItems("theme", {
    accounts: [],
    viewMode: "week",
    activeThemeId: "remix",
  });
  assert.equal(
    cmdItems.some((item) => item.action.type === "open-theme-gallery"),
    true,
  );
  const directThemeItems = cmdItems.filter((item) => item.action.type === "set-theme");
  assert.equal(directThemeItems.length, 12);
});

test("Electron desktop theme persistence, post-poll color resolution, two-tone tray PNGs, auth-lock isolation, and HUD ack/clear lifecycle", async () => {
  // 1. Two-tone PNG dots distinguish all 8 chords across EVERY non-classic edition (including V2 Stendig & V8 Riso)
  for (const spec of ALL_VARIANT_SPECS) {
    const pngSignatures = new Set<string>();
    for (const hex of CANONICAL_ACCOUNT_COLOR_PALETTE) {
      if (spec.id === "baseline") {
        pngSignatures.add(createSolidDotPng(hex, 12).toString("base64"));
      } else {
        const ind = resolveAccountIndicatorColors(spec, hex);
        const buf = createThemedDotPng(ind.coreBg, ind.ringColor, 12);
        assert.equal(
          buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
          true,
        );
        pngSignatures.add(buf.toString("base64"));
      }
    }
    assert.equal(pngSignatures.size, 8, `${spec.id} tray PNGs must distinguish all 8 canonical colors`);
  }
  assert.equal(
    createThemedDotPng("#2563EB", "#2563EB", 12).equals(createSolidDotPng("#2563EB", 12)),
    true,
  );

  // 1b. Cross-tab storage clear & single-shot desktop theme notification
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevDoc = (globalThis as Record<string, unknown>).document;
  try {
    const storeMap = new Map<string, string>();
    const desktopCalls: string[] = [];
    const storageHandlers = new Set<(ev: { key: string | null; newValue: string | null }) => void>();
    const docAttrs = new Map<string, string>();

    (globalThis as Record<string, unknown>).document = {
      documentElement: {
        getAttribute: (k: string) => docAttrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => {
          docAttrs.set(k, v);
        },
        classList: { toggle: () => {} },
      },
    };
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storeMap.set(k, v);
        },
        clear: () => storeMap.clear(),
      },
      davecalDesktop: {
        setTheme: (id: string) => desktopCalls.push(id),
      },
      addEventListener: (type: string, fn: (ev: { key: string | null; newValue: string | null }) => void) => {
        if (type === "storage") storageHandlers.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: { key: string | null; newValue: string | null }) => void) => {
        if (type === "storage") storageHandlers.delete(fn);
      },
    };

    resetThemePreferenceStoreForTests();
    const unsub = subscribeThemePreference(() => {});
    commitThemePreference("v2");
    commitThemePreference("v2"); // Duplicate commit must not re-fire desktop IPC
    assert.deepEqual(desktopCalls, ["v2"]);
    setPinnedThemePreference("v5");
    previewThemePreference("v3");
    assert.equal(docAttrs.get("data-davecal-theme"), "v3");

    // Simulate cross-tab localStorage.clear() (key === null) while previewing v3
    storeMap.clear();
    for (const fn of storageHandlers) {
      fn({ key: null, newValue: null });
    }
    assert.equal(getThemePreferenceSnapshot().committedId, "baseline");
    assert.equal(getThemePreferenceSnapshot().pinnedId, "remix");
    assert.equal(getThemePreferenceSnapshot().previewId, "v3");
    assert.equal(docAttrs.get("data-davecal-theme"), "v3");
    cancelThemePreview();
    assert.equal(docAttrs.get("data-davecal-theme"), "baseline");

    // Unsubscribe, mutate storage externally, re-subscribe -> picks up fresh storage immediately
    unsub();
    storeMap.set(THEME_STORAGE_KEY, "v8");
    storeMap.set(PINNED_THEME_STORAGE_KEY, "v10");
    const unsub2 = subscribeThemePreference(() => {});
    assert.equal(getThemePreferenceSnapshot().committedId, "v8");
    assert.equal(getThemePreferenceSnapshot().pinnedId, "v10");
    unsub2();
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    resetThemePreferenceStoreForTests();
  }

  // 2. Origin-scoped theme-pref file is separate from calendar-cache and validates strictly
  const origin = "http://localhost:3141";
  assert.notEqual(getOriginThemeFilename(origin), getOriginCacheFilename(origin));
  assert.match(getOriginThemeFilename(origin), /^theme-pref-[0-9a-f]{16}\.json$/);

  const saved = serializeOriginThemePreference(origin, "remix", "2026-12-22T00:00:00.000Z");
  assert.equal(parseOriginThemePreference(saved, origin, isValidThemeId), "remix");
  assert.equal(
    parseOriginThemePreference(saved, "http://localhost:9999", isValidThemeId),
    null,
  );
  assert.equal(
    parseOriginThemePreference(
      { ...saved, themeId: "constructor" },
      origin,
      isValidThemeId,
    ),
    null,
  );

  // 3. davecal:set-theme gate stays completely decoupled from DesktopCalendarStore auth lock
  const store = new DesktopCalendarStore(origin);
  store.clearForAuthLock();
  assert.equal(store.isAuthLocked(), true);

  const rejectedProto = evaluateDesktopSetThemeRequest({
    isAuthorizedSender: true,
    rawThemeId: "__proto__",
    isValidThemeId,
  });
  assert.deepEqual(rejectedProto, { accepted: false, themeId: null });
  assert.equal(store.isAuthLocked(), true);

  const rejectedSender = evaluateDesktopSetThemeRequest({
    isAuthorizedSender: false,
    rawThemeId: "remix",
    isValidThemeId,
  });
  assert.deepEqual(rejectedSender, { accepted: false, themeId: null });

  const acceptedWhileAuthLocked = evaluateDesktopSetThemeRequest({
    isAuthorizedSender: true,
    rawThemeId: "remix",
    isValidThemeId,
  });
  assert.deepEqual(acceptedWhileAuthLocked, { accepted: true, themeId: "remix" });
  // Must NEVER unlock calendar store auth lock as a side effect
  assert.equal(store.isAuthLocked(), true);

  // 4. DesktopCalendarStore post-poll color update survives renderer projection invalidation
  const accInitial = makeAccount("acc-1", "#2563EB", "Work", "me@work.test");
  const cal: SubCalendarRecord = {
    id: "cal-1",
    accountId: "acc-1",
    googleCalendarId: "me@work.test",
    summary: "Work",
    primary: true,
    accessRole: "owner",
    visible: true,
    muted: false,
    timeZone: "America/Los_Angeles",
    changeSeq: "1",
    updatedAt: "2026-12-15T10:00:00.000Z",
  };
  const rawEv: CalendarEventRecord = {
    id: "ev-1",
    accountId: "acc-1",
    subCalendarId: "cal-1",
    googleEventId: "g-1",
    iCalUid: "uid-1",
    status: "confirmed",
    title: "Board Sync",
    description: null,
    location: null,
    htmlLink: null,
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    startIso: "2026-12-15T18:00:00.000Z",
    endIso: "2026-12-15T18:30:00.000Z",
    isAllDay: false,
    timeZone: "America/Los_Angeles",
    organizerEmail: "me@work.test",
    selfResponseStatus: "accepted",
    attendees: [{ email: "me@work.test", self: true, responseStatus: "accepted" }],
    recurringEventId: null,
    etag: '"1"',
    deletedAt: null,
    changeSeq: "1",
    updatedAt: "2026-12-15T10:00:00.000Z",
  };

  store.applyPollBootstrap({
    accounts: [accInitial],
    calendars: [cal],
    events: [rawEv],
    cursor: "10",
    serverTimeIso: "2026-12-15T10:00:00.000Z",
  });
  store.applyRendererSync({
    origin,
    documentId: "doc-1",
    revision: 1,
    isHydrated: true,
    serverCursor: "10",
    soloAccountId: null,
    accounts: [accInitial],
    calendars: [cal],
    mergedEvents: store.getEffectiveMergedEvents(),
  });

  // Server poll delivers updated account color (#E11D48 Rose, slot 4) at cursor 11
  store.applyPollDeltas(
    {
      accounts: [{ ...accInitial, colorHex: "#E11D48", changeSeq: "11" }],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: "11",
      resetRequired: false,
      serverTimeIso: "2026-12-15T10:01:00.000Z",
    },
    { expectedSinceCursor: "10" },
  );

  const postPollInvited = store.getInvitedMergedEvents();
  assert.equal(postPollInvited.length, 1);
  assert.equal(postPollInvited[0].primaryColorHex, "#E11D48");
  const hudTokens = buildDesktopHudTheme("remix", postPollInvited[0].primaryColorHex);
  assert.equal(hudTokens.bg, "#FFFDF9");
  // Slot 4 (Egyptian Lapis #183654 fill × Marigold #F2AE1C edge): promotes #183654 as dotCore for 11.7:1 contrast on #FFFDF9
  assert.equal(hudTokens.dotCore, "#183654");
  assert.equal(hudTokens.dotRing, "#F2AE1C");

  // 5. HUD renderer VM lifecycle: applies hudTheme, fires ackRendered(revision) via timer (not rAF), and blanks DOM on null clear
  const hudRendererCode = fs.readFileSync(
    path.resolve(__dirname, "..", "electron", "hud-renderer.js"),
    "utf8",
  );
  const rootProps = new Map<string, string>();
  const elements: Record<string, { textContent: string; disabled: boolean; style: Record<string, unknown> }> = {
    dot: { textContent: "", disabled: false, style: { removeProperty: () => {} } },
    meta: { textContent: "Starting soon", disabled: false, style: {} },
    title: { textContent: "Upcoming meeting", disabled: false, style: {} },
    time: { textContent: "", disabled: false, style: {} },
    "join-btn": { textContent: "Join", disabled: false, style: {} },
    "dismiss-btn": { textContent: "Dismiss", disabled: false, style: {} },
  };
  const listeners: Array<(payload: unknown) => void> = [];
  const ackedRevisions: number[] = [];

  const hudCtx = vm.createContext({
    setTimeout: (fn: () => void) => {
      fn();
      return 1;
    },
    document: {
      documentElement: {
        offsetHeight: 122,
        style: {
          setProperty(k: string, v: string) {
            rootProps.set(k, v);
          },
        },
      },
      getElementById(id: string) {
        return {
          ...elements[id],
          addEventListener: () => {},
          set textContent(val: string) {
            elements[id].textContent = val;
          },
          get textContent() {
            return elements[id].textContent;
          },
          set disabled(val: boolean) {
            elements[id].disabled = val;
          },
          get disabled() {
            return elements[id].disabled;
          },
        };
      },
    },
    window: {
      // Deliberately omit requestAnimationFrame to prove hidden-window ack does not rely on rAF
      addEventListener: () => {},
      davecalHud: {
        join: () => {},
        dismiss: () => {},
        ackRendered: (rev: number) => ackedRevisions.push(rev),
        onHudUpdate: (cb: (payload: unknown) => void) => {
          listeners.push(cb);
        },
      },
    },
  });

  vm.runInContext(hudRendererCode, hudCtx);
  assert.equal(listeners.length, 1, "HUD renderer must subscribe to onHudUpdate");
  const dispatchHudUpdate = listeners[0];

  dispatchHudUpdate({
    occurrenceKey: "occ-1",
    title: "Kasane Review",
    timeLabel: "10:00 AM – 10:30 AM",
    secondsUntilStart: 42,
    primaryShortLabel: "Work",
    primaryColorHex: "#E11D48",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
    revision: 7,
    hudTheme: hudTokens,
  });

  assert.equal(rootProps.get("--hud-bg"), "#FFFDF9");
  assert.equal(rootProps.get("--hud-dot-core"), "#183654");
  assert.equal(rootProps.get("--hud-dot-ring"), "#F2AE1C");
  assert.equal(elements.title.textContent, "Kasane Review");
  assert.equal(elements.meta.textContent, "Work · Starting in 42s");
  assert.equal(elements["join-btn"].disabled, false);
  assert.deepEqual(ackedRevisions, [7]);

  // Clear payload blanks all stale text before next show
  dispatchHudUpdate(null);
  assert.equal(elements.title.textContent, "");
  assert.equal(elements.meta.textContent, "");
  assert.equal(elements.time.textContent, "");
  assert.equal(elements["join-btn"].disabled, true);
});
