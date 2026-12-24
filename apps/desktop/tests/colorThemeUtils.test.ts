import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  THEME_PRESETS,
  buildThemeShareText,
  cssColorToHex,
  normalizeHexColor,
  parseThemeShareText,
  pickReadableForegroundMode,
  shiftHexLuminance,
} from "../src/renderer/utils/colorThemeUtils";
import {
  DEFAULT_APP_SETTINGS,
  normalizeAppSettings,
} from "../src/renderer/utils/appSettingsUtils";

test("normalizeHexColor accepts #RRGGBB, RRGGBB, and #RGB and rejects invalid strings", () => {
  assert.equal(normalizeHexColor("#d7fe66"), "#D7FE66");
  assert.equal(normalizeHexColor("  2f81f7 "), "#2F81F7");
  assert.equal(normalizeHexColor("#0af"), "#00AAFF");
  assert.equal(normalizeHexColor("abc"), "#AABBCC");
  assert.equal(normalizeHexColor("not-a-color"), null);
  assert.equal(normalizeHexColor("#12345"), null);
  assert.equal(normalizeHexColor("#GGGGGG"), null);
});

test("shiftHexLuminance derives darker and lighter surface shades within RGB bounds", () => {
  const lighter = shiftHexLuminance("#141414", 0.08);
  assert.match(lighter, /^#[0-9A-F]{6}$/);
  assert.notEqual(lighter, "#141414");

  const clampedWhite = shiftHexLuminance("#FEFEFE", 0.5);
  assert.equal(clampedWhite, "#FFFFFF");
  const clampedBlack = shiftHexLuminance("#010101", -0.5);
  assert.equal(clampedBlack, "#000000");
});

test("pickReadableForegroundMode guarantees readable contrast on light vs dark accents", () => {
  assert.equal(pickReadableForegroundMode("#D7FE66"), "dark"); // Electric Acid Lime -> dark text
  assert.equal(pickReadableForegroundMode("#F6C156"), "dark"); // Warm Amber -> dark text
  assert.equal(pickReadableForegroundMode("#1E3A8A"), "light"); // Deep blue -> light text
  assert.equal(pickReadableForegroundMode("#000000"), "light");
});

test("theme share copy/paste serializes and validates full appearance bundles", () => {
  assert.ok(THEME_PRESETS.length >= 5);
  const custom = normalizeAppSettings({
    ...DEFAULT_APP_SETTINGS,
    customBgHex: "#0f172a",
    customAccentHex: "#38bdf8",
    customSurfaceHex: "#1e293b",
    customBorderHex: "#334155",
    surfaceOpacity: 85,
    surfaceBlurPx: 10,
    cornerRadius: "soft",
  });

  assert.equal(custom.customBgHex, "#0F172A");
  assert.equal(custom.customAccentHex, "#38BDF8");
  assert.equal(custom.customSurfaceHex, "#1E293B");
  assert.equal(custom.customBorderHex, "#334155");

  const text = buildThemeShareText(custom);
  const parsed = parseThemeShareText(text);
  assert.ok(parsed);
  assert.equal(parsed?.customBgHex, "#0F172A");
  assert.equal(parsed?.customAccentHex, "#38BDF8");
  assert.equal(parsed?.surfaceOpacity, 85);
  assert.equal(parsed?.surfaceBlurPx, 10);
  assert.equal(parsed?.cornerRadius, "soft");

  // Also allow pasting a bare invalid string safely -> null
  assert.equal(parseThemeShareText("invalid garbage"), null);
  assert.equal(parseThemeShareText("{}"), null);
});

test("cssColorToHex parses hex, rgb(), and color(srgb ...) resolved strings", () => {
  assert.equal(cssColorToHex("rgb(37, 99, 235)"), "#2563EB");
  assert.equal(cssColorToHex("color(srgb 1 0.5 0)"), "#FF8000");
  assert.equal(cssColorToHex("color-mix(in srgb, white 10%, black)"), null);
});

test("SettingsScreen keeps zero hardcoded hex color literals", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const src = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/screens/SettingsScreen.tsx"),
    "utf8"
  );
  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  assert.equal(hexPattern.test(src), false, "SettingsScreen.tsx must not contain hardcoded hex literals");
});
