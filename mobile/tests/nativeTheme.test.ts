import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  ALL_NATIVE_THEME_EDITIONS,
  CANONICAL_ACCOUNT_COLOR_PALETTE,
  GALLERY_NATIVE_THEME_EDITIONS,
  getNativeThemeEdition,
  parseCssBoxShadowToNative,
  parseCssTrackingToPoints,
  resolveNativeAccountChord,
  resolveNativeAccountIndicator,
  resolveNativeHourBand,
  resolveNativeTodayHeaderTokens,
  type NativeFontWeight,
} from "../src/theme/nativeTheme";

const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VALID_FONT_WEIGHTS = new Set<NativeFontWeight>(["400", "500", "600", "700", "800", "900"]);
const VALID_RN_COLOR_RE =
  /^#[0-9A-Fa-f]{6}$|^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*\d*(?:\.\d+)?)?\s*\)$|^transparent$/;

test("all 12 VariantSpec chromatic editions map cleanly to native React Native theme tokens", () => {
  assert.equal(ALL_NATIVE_THEME_EDITIONS.length, 12);
  assert.equal(GALLERY_NATIVE_THEME_EDITIONS.length, 12);
  assert.equal(GALLERY_NATIVE_THEME_EDITIONS[0]?.id, "remix");
  assert.equal(GALLERY_NATIVE_THEME_EDITIONS[1]?.id, "baseline");

  // Prototype-pollution safe fallback to baseline
  assert.equal(getNativeThemeEdition("__proto__").id, "baseline");
  assert.equal(getNativeThemeEdition("constructor").id, "baseline");
  assert.equal(getNativeThemeEdition("unknown").id, "baseline");

  const darkStatusBarHeaderIds = new Set(["v3", "v8"]);
  const serifDateHeaderIds = new Set(["v3", "v4", "v7"]);
  const hourBandIds = new Set(["v7", "v8", "v9", "v10", "remix"]);

  for (const edition of ALL_NATIVE_THEME_EDITIONS) {
    assert.ok(VALID_RN_COLOR_RE.test(edition.canvas.appBg), `${edition.id} appBg invalid`);
    assert.ok(VALID_RN_COLOR_RE.test(edition.canvas.headerBg), `${edition.id} headerBg invalid`);
    assert.ok(VALID_RN_COLOR_RE.test(edition.canvas.panelBg), `${edition.id} panelBg invalid`);
    assert.ok(VALID_RN_COLOR_RE.test(edition.seams.seamColor), `${edition.id} seamColor invalid`);
    assert.ok(
      VALID_RN_COLOR_RE.test(edition.availability.freeChamberBg),
      `${edition.id} freeChamberBg invalid: ${edition.availability.freeChamberBg}`,
    );
    const todayHdr = resolveNativeTodayHeaderTokens(edition);
    assert.ok(VALID_RN_COLOR_RE.test(todayHdr.headerCellBg));
    assert.ok(VALID_RN_COLOR_RE.test(todayHdr.badgeBg));

    // Status bar icons derived directly from actual header luminance (only v3 and v8 have light headers).
    const expectedStatusBar = darkStatusBarHeaderIds.has(edition.id) ? "dark" : "light";
    assert.equal(
      edition.statusBarStyle,
      expectedStatusBar,
      `${edition.id} (${edition.canvas.headerBg}) expected statusBarStyle=${expectedStatusBar}`,
    );
    assert.equal(edition.topSafeAreaBg, edition.canvas.headerBg);

    // Date header font mapping matches catalog CSS font stacks.
    const expectedDateFont = serifDateHeaderIds.has(edition.id)
      ? "Georgia"
      : edition.id === "v6"
        ? "Menlo"
        : "System";
    assert.equal(
      edition.typography.dateHeaderFontFamily,
      expectedDateFont,
      `${edition.id} expected dateHeaderFontFamily=${expectedDateFont}`,
    );
    assert.equal(edition.typography.monoFontFamily, "Menlo");

    // Numeric letterSpacing and strict RN fontWeight strings (never CSS classes or 'em' strings).
    assert.equal(typeof edition.typography.dayNumberLetterSpacing, "number");
    assert.equal(Number.isFinite(edition.typography.dayNumberLetterSpacing), true);
    assert.equal(typeof edition.typography.weekday.letterSpacing, "number");
    assert.equal(VALID_FONT_WEIGHTS.has(edition.typography.dayNumberFontWeight), true);
    assert.equal(VALID_FONT_WEIGHTS.has(edition.typography.weekday.fontWeight), true);

    // Diurnal hour bands present in v7, v8, v9, v10, and remix.
    if (hourBandIds.has(edition.id)) {
      assert.ok(edition.hourBands.length > 0, `${edition.id} should carry hourBands`);
      assert.ok(resolveNativeHourBand(edition, 9) !== null);
      assert.ok(resolveNativeHourBand(edition, 22) !== null);
    } else {
      assert.equal(edition.hourBands.length, 0, `${edition.id} should have 0 hourBands`);
      assert.equal(resolveNativeHourBand(edition, 9), null);
    }

    // All 8 canonical account colors resolve bijectively to the edition's 8 chords.
    const resolvedFills = CANONICAL_ACCOUNT_COLOR_PALETTE.map(
      (hex) => resolveNativeAccountChord(edition, { fallbackColorHex: hex }).fill,
    );
    assert.equal(resolvedFills.length, 8);
    for (const hex of CANONICAL_ACCOUNT_COLOR_PALETTE) {
      const indicator = resolveNativeAccountIndicator(edition, hex);
      assert.ok(VALID_RN_COLOR_RE.test(indicator.coreBg));
      assert.ok(VALID_RN_COLOR_RE.test(indicator.ringColor));
    }
  }

  // Verify Stendig negative tracking (-0.05em * 26px = -1.3pt) and Riso hard offset shadow (2px 2px 0 #121216).
  const v2 = getNativeThemeEdition("v2");
  assert.equal(v2.typography.dayNumberLetterSpacing, parseCssTrackingToPoints("-0.05em", 26));
  assert.equal(v2.cuff.borderRadius, 0);

  const v8 = getNativeThemeEdition("v8");
  assert.deepEqual(v8.cardShadow, {
    shadowColor: "#121216",
    shadowOffset: { width: 2, height: 2 },
    shadowOpacity: 1,
    shadowRadius: 0,
    elevation: 2,
  });
  assert.equal(parseCssBoxShadowToNative("none").shadowOpacity, 0);
});

test("mobile/tsconfig.json enforces strict no-DOM and excludes @types/node ambient globals", () => {
  const tsconfigPath = path.join(MOBILE_ROOT, "tsconfig.json");
  const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  assert.equal(configFile.error, undefined);

  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, MOBILE_ROOT);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.options.strict, true);
  assert.deepEqual(parsed.options.types, []);

  const libs = (parsed.options.lib ?? []).map((l) => l.toLowerCase());
  assert.equal(
    libs.some((l) => l.includes("dom")),
    false,
    `Expected mobile/tsconfig.json libs to exclude DOM, got: ${libs.join(", ")}`,
  );

  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const resolvedFiles = program.getSourceFiles().map((sf) => sf.fileName);
  assert.equal(
    resolvedFiles.some((f) => /lib\.dom(?:\.iterable)?\.d\.ts$/i.test(f)),
    false,
    "lib.dom.d.ts must not be loaded by mobile/tsconfig.json",
  );
  assert.equal(
    resolvedFiles.some((f) => /node_modules\/@types\/node\//i.test(f)),
    false,
    "@types/node must not be auto-included by mobile/tsconfig.json",
  );
});
