import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  APP_SETTINGS_STORAGE_KEY,
  DEFAULT_APP_SETTINGS,
  filterSettingsSections,
  loadAppSettings,
  normalizeAppSettings,
  saveAppSettings,
} from "../src/renderer/utils/appSettingsUtils";
import { buildAppRouteUrl, parseAppRoute } from "../src/renderer/utils/routeUtils";
import { resolveAppProtocolAssetPath } from "../src/main/securityUtils";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

test("appSettingsUtils provides safe defaults and normalizes invalid payloads", () => {
  assert.equal(DEFAULT_APP_SETTINGS.startupPage, "home");
  assert.equal(DEFAULT_APP_SETTINGS.autoSaveEnabled, true);
  assert.equal(DEFAULT_APP_SETTINGS.autoSaveDelayMs, 2000);
  assert.equal(DEFAULT_APP_SETTINGS.accentPreset, "lime");
  assert.equal(DEFAULT_APP_SETTINGS.backgroundPreset, "obsidian");
  assert.equal(DEFAULT_APP_SETTINGS.surfaceOpacity, 100);
  assert.equal(DEFAULT_APP_SETTINGS.surfaceBlurPx, 0);
  assert.equal(DEFAULT_APP_SETTINGS.cornerRadius, "default");
  assert.equal(DEFAULT_APP_SETTINGS.uiFont, "sans");
  assert.equal(DEFAULT_APP_SETTINGS.borderIntensity, "default");
  assert.equal(DEFAULT_APP_SETTINGS.canvasPatternOpacity, 100);
  assert.equal(DEFAULT_APP_SETTINGS.uiDensity, "comfortable");
  assert.equal(DEFAULT_APP_SETTINGS.fontScale, 100);
  assert.equal(DEFAULT_APP_SETTINGS.canvasBackground, "dots");

  const normalized = normalizeAppSettings({
    autoSaveEnabled: false,
    autoSaveDelayMs: 99999, // invalid -> fallback 2000
    accentPreset: "neon-pink", // invalid -> fallback lime
    backgroundPreset: "slate",
    surfaceOpacity: 40, // clamped to min 60
    surfaceBlurPx: 99, // clamped to max 24
    cornerRadius: "soft",
    uiFont: "mono",
    borderIntensity: "strong",
    canvasPatternOpacity: 5, // clamped to min 20
    uiDensity: "compact",
    fontScale: 110,
    canvasBackground: "grid",
    defaultKeepLatestRuns: -5,
    startupPage: "last_workflow",
  });

  assert.equal(normalized.autoSaveEnabled, false);
  assert.equal(normalized.autoSaveDelayMs, 2000);
  assert.equal(normalized.accentPreset, "lime");
  assert.equal(normalized.backgroundPreset, "slate");
  assert.equal(normalized.surfaceOpacity, 60);
  assert.equal(normalized.surfaceBlurPx, 24);
  assert.equal(normalized.cornerRadius, "soft");
  assert.equal(normalized.uiFont, "mono");
  assert.equal(normalized.borderIntensity, "strong");
  assert.equal(normalized.canvasPatternOpacity, 20);
  assert.equal(normalized.uiDensity, "compact");
  assert.equal(normalized.fontScale, 110);
  assert.equal(normalized.canvasBackground, "grid");
  assert.equal(normalized.defaultKeepLatestRuns, 0);
  assert.equal(normalized.startupPage, "last_workflow");
});

test("saveAppSettings and loadAppSettings round-trip cleanly via storage", () => {
  const storage = createMemoryStorage();
  const next = {
    ...DEFAULT_APP_SETTINGS,
    autoSaveDelayMs: 5000 as const,
    accentPreset: "amethyst" as const,
    canvasBackground: "plain" as const,
    reducedMotion: true,
  };
  saveAppSettings(next, storage);
  assert.ok(storage.getItem(APP_SETTINGS_STORAGE_KEY));
  assert.deepEqual(loadAppSettings(storage), next);

  // Corrupt JSON degrades to defaults safely
  storage.setItem(APP_SETTINGS_STORAGE_KEY, "{not-valid-json");
  assert.deepEqual(loadAppSettings(storage), DEFAULT_APP_SETTINGS);
});

test("filterSettingsSections filters sections by title, description, or keywords", () => {
  assert.equal(filterSettingsSections("").length, 7);
  const autoSave = filterSettingsSections("auto-save");
  assert.ok(autoSave.some((s) => s.id === "general"));
  const theme = filterSettingsSections("accent");
  assert.ok(theme.some((s) => s.id === "appearance"));
  const api = filterSettingsSections("keychain");
  assert.ok(api.some((s) => s.id === "providers"));
});

test("routing supports /settings and ?section= deep links plus Electron SPA protocol", () => {
  assert.deepEqual(parseAppRoute("/settings", ""), {
    page: "settings",
    a: "",
    b: "",
    cid: "",
    section: "providers",
  });
  assert.deepEqual(parseAppRoute("/settings/", "?section=appearance"), {
    page: "settings",
    a: "",
    b: "",
    cid: "",
    section: "appearance",
  });
  assert.deepEqual(parseAppRoute("/settings", "?section=bogus"), {
    page: "settings",
    a: "",
    b: "",
    cid: "",
    section: "providers",
  });
  assert.equal(buildAppRouteUrl("settings"), "/settings");
  assert.equal(buildAppRouteUrl("settings", { section: "appearance" }), "/settings?section=appearance");

  const distRoot = path.resolve("/app/desktop/dist");
  assert.equal(
    resolveAppProtocolAssetPath("app://bundle/settings?section=providers", distRoot),
    path.join(distRoot, "index.html")
  );
});

test("Settings files contain zero hardcoded hex colors", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const files = [
    "src/renderer/utils/appSettingsUtils.ts",
    "src/renderer/components/ProvidersSettingsPanel.tsx",
    "src/renderer/components/screens/SettingsScreen.tsx",
  ];
  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  for (const rel of files) {
    const src = fs.readFileSync(path.join(desktopRoot, rel), "utf8");
    assert.equal(hexPattern.test(src), false, `${rel} must not contain hardcoded hex colors`);
  }
});

test("CompareDirtySaveDialog uses active theme tokens and auto-save tracks active mode", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const appSrc = fs.readFileSync(path.join(desktopRoot, "src/renderer/App.tsx"), "utf8");
  const dialogStart = appSrc.indexOf("const CompareDirtySaveDialog");
  const dialogEnd = appSrc.indexOf("export const App:");
  assert.ok(dialogStart !== -1 && dialogEnd > dialogStart);
  const dialogSrc = appSrc.slice(dialogStart, dialogEnd);
  assert.equal(/--rs-/.test(dialogSrc), false, "CompareDirtySaveDialog must not use legacy --rs-* tokens");
  assert.equal(/variant="primary"/.test(dialogSrc), false, "CompareDirtySaveDialog must not use legacy blue Button");
  assert.ok(dialogSrc.includes("rs-modal-card"));
  assert.ok(dialogSrc.includes("rs-theme-btn-primary"));
  assert.ok(appSrc.includes("isActiveModeDirty"));
});

test("Every TSX file in renderer and legacy --rs-* CSS aliases follow the active theme", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const rendererRoot = path.join(desktopRoot, "src/renderer");
  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;

  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.name.endsWith(".tsx")) out.push(full);
    }
    return out;
  };

  for (const file of walk(rendererRoot)) {
    const src = fs.readFileSync(file, "utf8");
    assert.equal(
      hexPattern.test(src),
      false,
      `${path.relative(desktopRoot, file)} must not contain hardcoded hex colors`
    );
  }

  const css = fs.readFileSync(path.join(rendererRoot, "styles.css"), "utf8");
  assert.ok(css.includes("--rs-bg: var(--bg-primary);"));
  assert.ok(css.includes("--rs-surface: var(--bg-secondary);"));
  assert.ok(css.includes("--rs-card: var(--surface-elevated);"));
  assert.ok(css.includes("--rs-primary: var(--accent-primary);"));
  assert.ok(css.includes("--rs-accent: var(--accent-primary);"));
});
