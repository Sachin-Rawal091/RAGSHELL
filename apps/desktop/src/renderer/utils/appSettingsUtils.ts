import {
  normalizeHexColor,
  pickReadableForegroundMode,
  shiftHexLuminance,
} from "./colorThemeUtils";

export type SettingsSectionId =
  | "providers"
  | "general"
  | "appearance"
  | "execution"
  | "storage"
  | "shortcuts"
  | "about";

export type AccentPresetId = "lime" | "chartreuse" | "amethyst" | "amber" | "coral";
export type BackgroundPresetId = "obsidian" | "pitch" | "graphite" | "slate" | "forest";
export type CornerRadiusPreset = "sharp" | "default" | "soft";
export type UiFontPreset = "sans" | "mono" | "rounded";
export type BorderIntensity = "subtle" | "default" | "strong";
export type AutoSaveDelayMs = 1000 | 2000 | 5000 | 10000 | 30000;
export type UiDensity = "comfortable" | "compact";
export type FontScale = 90 | 100 | 110;
export type CanvasBackgroundStyle = "dots" | "grid" | "plain";
export type StartupPagePref = "home" | "last_workflow";
export type DefaultWorkflowMode = "query" | "ingestion";

export interface AppSettingsV1 {
  version: 1;
  autoSaveEnabled: boolean;
  autoSaveDelayMs: AutoSaveDelayMs;
  saveBeforeRun: boolean;
  startupPage: StartupPagePref;
  confirmBeforeDelete: boolean;
  warnOnUnsavedClose: boolean;
  defaultWorkflowMode: DefaultWorkflowMode;
  accentPreset: AccentPresetId;
  backgroundPreset: BackgroundPresetId;
  customBgHex: string | null;
  customSurfaceHex: string | null;
  customBorderHex: string | null;
  customTextHex: string | null;
  customAccentHex: string | null;
  surfaceOpacity: number;
  surfaceBlurPx: number;
  cornerRadius: CornerRadiusPreset;
  uiFont: UiFontPreset;
  borderIntensity: BorderIntensity;
  canvasPatternOpacity: number;
  uiDensity: UiDensity;
  fontScale: FontScale;
  canvasBackground: CanvasBackgroundStyle;
  reducedMotion: boolean;
  enableNodeCaching: boolean;
  autoOpenTraceOnRun: boolean;
  defaultKeepLatestRuns: number;
}

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  label: string;
  description: string;
  keywords: string[];
}

export interface AccentPresetMeta {
  id: AccentPresetId;
  label: string;
  cssVar: string;
  hoverVar: string;
  secondaryVar: string;
}

export interface BackgroundPresetMeta {
  id: BackgroundPresetId;
  label: string;
  swatchVar: string;
  hint: string;
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export const APP_SETTINGS_STORAGE_KEY = "ragshell.appSettings.v1";

export const AUTO_SAVE_DELAY_OPTIONS: AutoSaveDelayMs[] = [
  1000,
  2000,
  5000,
  10000,
  30000,
];

export const FONT_SCALE_OPTIONS: FontScale[] = [90, 100, 110];

export const ACCENT_PRESETS: AccentPresetMeta[] = [
  {
    id: "lime",
    label: "Electric Acid Lime",
    cssVar: "var(--accent-preset-lime)",
    hoverVar: "var(--accent-preset-lime-hover)",
    secondaryVar: "var(--accent-preset-chartreuse)",
  },
  {
    id: "chartreuse",
    label: "Soft Chartreuse",
    cssVar: "var(--accent-preset-chartreuse)",
    hoverVar: "var(--accent-preset-lime)",
    secondaryVar: "var(--accent-preset-chartreuse)",
  },
  {
    id: "amethyst",
    label: "Dusty Amethyst",
    cssVar: "var(--accent-preset-amethyst)",
    hoverVar: "var(--accent-preset-amethyst)",
    secondaryVar: "var(--accent-preset-amethyst)",
  },
  {
    id: "amber",
    label: "Warm Amber",
    cssVar: "var(--accent-preset-amber)",
    hoverVar: "var(--accent-preset-amber)",
    secondaryVar: "var(--accent-preset-amber)",
  },
  {
    id: "coral",
    label: "Soft Coral",
    cssVar: "var(--accent-preset-coral)",
    hoverVar: "var(--accent-preset-coral)",
    secondaryVar: "var(--accent-preset-coral)",
  },
];

export const BACKGROUND_PRESETS: BackgroundPresetMeta[] = [
  { id: "obsidian", label: "Matte Obsidian", swatchVar: "var(--bg-preset-obsidian)", hint: "Default" },
  { id: "pitch", label: "Pitch Black", swatchVar: "var(--bg-preset-pitch)", hint: "OLED" },
  { id: "graphite", label: "Soft Graphite", swatchVar: "var(--bg-preset-graphite)", hint: "Low glare" },
  { id: "slate", label: "Midnight Slate", swatchVar: "var(--bg-preset-slate)", hint: "Cool" },
  { id: "forest", label: "Deep Forest", swatchVar: "var(--bg-preset-forest)", hint: "Warm dark" },
];

export const CORNER_RADIUS_MAP: Record<CornerRadiusPreset, { card: string; panel: string }> = {
  sharp: { card: "8px", panel: "12px" },
  default: { card: "16px", panel: "20px" },
  soft: { card: "22px", panel: "26px" },
};

export const UI_FONT_MAP: Record<UiFontPreset, string> = {
  sans: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  mono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  rounded: '"Segoe UI Variable", "SF Pro Rounded", ui-rounded, system-ui, sans-serif',
};

export const SETTINGS_SECTIONS: SettingsSectionMeta[] = [
  {
    id: "providers",
    label: "Providers",
    description: "Local Ollama endpoints, cloud API keys, and OS keychain storage.",
    keywords: ["provider", "api", "key", "keychain", "ollama", "gemini", "openai", "openrouter", "env", "model"],
  },
  {
    id: "general",
    label: "General & Auto-save",
    description: "Local persistence, startup behavior, and safety prompts.",
    keywords: ["auto-save", "autosave", "save", "startup", "home", "delete", "confirm", "unsaved", "close", "default", "mode"],
  },
  {
    id: "appearance",
    label: "Appearance",
    description: "Background, accent color, panel opacity, blur, borders, roundness, fonts, and motion.",
    keywords: [
      "appearance",
      "theme",
      "preset",
      "hex",
      "copy",
      "paste",
      "json",
      "accent",
      "background",
      "opacity",
      "blur",
      "glass",
      "radius",
      "roundness",
      "border",
      "color",
      "density",
      "compact",
      "font",
      "scale",
      "canvas",
      "dots",
      "grid",
      "motion",
    ],
  },
  {
    id: "execution",
    label: "Execution & Cache",
    description: "Default caching and live trace drawer behavior during runs.",
    keywords: ["execution", "cache", "caching", "trace", "run", "auto-open", "performance"],
  },
  {
    id: "storage",
    label: "Storage & Privacy",
    description: "Historical run retention, purge controls, and local-first privacy.",
    keywords: ["storage", "privacy", "purge", "history", "runs", "sqlite", "local", "cleanup"],
  },
  {
    id: "shortcuts",
    label: "Keyboard Shortcuts",
    description: "Reference for navigation, editing, and composer shortcuts.",
    keywords: ["keyboard", "shortcut", "hotkey", "ctrl", "cmd", "undo", "redo", "search"],
  },
  {
    id: "about",
    label: "About & Engine",
    description: "Local Python engine status, environment file, and app version.",
    keywords: ["about", "engine", "status", "version", "diagnostics", "env"],
  },
];

export const DEFAULT_APP_SETTINGS: AppSettingsV1 = {
  version: 1,
  autoSaveEnabled: true,
  autoSaveDelayMs: 2000,
  saveBeforeRun: true,
  startupPage: "home",
  confirmBeforeDelete: true,
  warnOnUnsavedClose: true,
  defaultWorkflowMode: "query",
  accentPreset: "lime",
  backgroundPreset: "obsidian",
  customBgHex: null,
  customSurfaceHex: null,
  customBorderHex: null,
  customTextHex: null,
  customAccentHex: null,
  surfaceOpacity: 100,
  surfaceBlurPx: 0,
  cornerRadius: "default",
  uiFont: "sans",
  borderIntensity: "default",
  canvasPatternOpacity: 100,
  uiDensity: "comfortable",
  fontScale: 100,
  canvasBackground: "dots",
  reducedMotion: false,
  enableNodeCaching: true,
  autoOpenTraceOnRun: true,
  defaultKeepLatestRuns: 10,
};

export const APPEARANCE_DEFAULTS: Pick<
  AppSettingsV1,
  | "accentPreset"
  | "backgroundPreset"
  | "customBgHex"
  | "customSurfaceHex"
  | "customBorderHex"
  | "customTextHex"
  | "customAccentHex"
  | "surfaceOpacity"
  | "surfaceBlurPx"
  | "cornerRadius"
  | "uiFont"
  | "borderIntensity"
  | "canvasPatternOpacity"
  | "uiDensity"
  | "fontScale"
  | "canvasBackground"
  | "reducedMotion"
> = {
  accentPreset: DEFAULT_APP_SETTINGS.accentPreset,
  backgroundPreset: DEFAULT_APP_SETTINGS.backgroundPreset,
  customBgHex: DEFAULT_APP_SETTINGS.customBgHex,
  customSurfaceHex: DEFAULT_APP_SETTINGS.customSurfaceHex,
  customBorderHex: DEFAULT_APP_SETTINGS.customBorderHex,
  customTextHex: DEFAULT_APP_SETTINGS.customTextHex,
  customAccentHex: DEFAULT_APP_SETTINGS.customAccentHex,
  surfaceOpacity: DEFAULT_APP_SETTINGS.surfaceOpacity,
  surfaceBlurPx: DEFAULT_APP_SETTINGS.surfaceBlurPx,
  cornerRadius: DEFAULT_APP_SETTINGS.cornerRadius,
  uiFont: DEFAULT_APP_SETTINGS.uiFont,
  borderIntensity: DEFAULT_APP_SETTINGS.borderIntensity,
  canvasPatternOpacity: DEFAULT_APP_SETTINGS.canvasPatternOpacity,
  uiDensity: DEFAULT_APP_SETTINGS.uiDensity,
  fontScale: DEFAULT_APP_SETTINGS.fontScale,
  canvasBackground: DEFAULT_APP_SETTINGS.canvasBackground,
  reducedMotion: DEFAULT_APP_SETTINGS.reducedMotion,
};

const VALID_SECTION_IDS = new Set<string>(SETTINGS_SECTIONS.map((s) => s.id));
const VALID_DELAYS = new Set<number>(AUTO_SAVE_DELAY_OPTIONS);
const VALID_ACCENTS = new Set<string>(ACCENT_PRESETS.map((a) => a.id));
const VALID_BACKGROUNDS = new Set<string>(BACKGROUND_PRESETS.map((b) => b.id));
const VALID_FONT_SCALES = new Set<number>(FONT_SCALE_OPTIONS);

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function normalizeSettingsSection(raw: string | null | undefined): SettingsSectionId {
  const clean = (raw ?? "").trim().toLowerCase();
  if (VALID_SECTION_IDS.has(clean)) {
    return clean as SettingsSectionId;
  }
  return "providers";
}

export function normalizeAppSettings(raw: unknown): AppSettingsV1 {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_APP_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  const autoSaveDelayMs =
    typeof obj.autoSaveDelayMs === "number" && VALID_DELAYS.has(obj.autoSaveDelayMs)
      ? (obj.autoSaveDelayMs as AutoSaveDelayMs)
      : DEFAULT_APP_SETTINGS.autoSaveDelayMs;
  const accentPreset =
    typeof obj.accentPreset === "string" && VALID_ACCENTS.has(obj.accentPreset)
      ? (obj.accentPreset as AccentPresetId)
      : DEFAULT_APP_SETTINGS.accentPreset;
  const backgroundPreset =
    typeof obj.backgroundPreset === "string" && VALID_BACKGROUNDS.has(obj.backgroundPreset)
      ? (obj.backgroundPreset as BackgroundPresetId)
      : DEFAULT_APP_SETTINGS.backgroundPreset;
  const cornerRadius: CornerRadiusPreset =
    obj.cornerRadius === "sharp" || obj.cornerRadius === "soft"
      ? obj.cornerRadius
      : "default";
  const uiFont: UiFontPreset =
    obj.uiFont === "mono" || obj.uiFont === "rounded" ? obj.uiFont : "sans";
  const borderIntensity: BorderIntensity =
    obj.borderIntensity === "subtle" || obj.borderIntensity === "strong"
      ? obj.borderIntensity
      : "default";
  const fontScale =
    typeof obj.fontScale === "number" && VALID_FONT_SCALES.has(obj.fontScale)
      ? (obj.fontScale as FontScale)
      : DEFAULT_APP_SETTINGS.fontScale;
  const uiDensity: UiDensity =
    obj.uiDensity === "compact" ? "compact" : "comfortable";
  const canvasBackground: CanvasBackgroundStyle =
    obj.canvasBackground === "grid" || obj.canvasBackground === "plain"
      ? obj.canvasBackground
      : "dots";
  const startupPage: StartupPagePref =
    obj.startupPage === "last_workflow" ? "last_workflow" : "home";
  const defaultWorkflowMode: DefaultWorkflowMode =
    obj.defaultWorkflowMode === "ingestion" ? "ingestion" : "query";

  return {
    version: 1,
    autoSaveEnabled:
      typeof obj.autoSaveEnabled === "boolean"
        ? obj.autoSaveEnabled
        : DEFAULT_APP_SETTINGS.autoSaveEnabled,
    autoSaveDelayMs,
    saveBeforeRun:
      typeof obj.saveBeforeRun === "boolean"
        ? obj.saveBeforeRun
        : DEFAULT_APP_SETTINGS.saveBeforeRun,
    startupPage,
    confirmBeforeDelete:
      typeof obj.confirmBeforeDelete === "boolean"
        ? obj.confirmBeforeDelete
        : DEFAULT_APP_SETTINGS.confirmBeforeDelete,
    warnOnUnsavedClose:
      typeof obj.warnOnUnsavedClose === "boolean"
        ? obj.warnOnUnsavedClose
        : DEFAULT_APP_SETTINGS.warnOnUnsavedClose,
    defaultWorkflowMode,
    accentPreset,
    backgroundPreset,
    customBgHex:
      typeof obj.customBgHex === "string" ? normalizeHexColor(obj.customBgHex) : null,
    customSurfaceHex:
      typeof obj.customSurfaceHex === "string"
        ? normalizeHexColor(obj.customSurfaceHex)
        : null,
    customBorderHex:
      typeof obj.customBorderHex === "string"
        ? normalizeHexColor(obj.customBorderHex)
        : null,
    customTextHex:
      typeof obj.customTextHex === "string" ? normalizeHexColor(obj.customTextHex) : null,
    customAccentHex:
      typeof obj.customAccentHex === "string"
        ? normalizeHexColor(obj.customAccentHex)
        : null,
    surfaceOpacity: clampInt(obj.surfaceOpacity, 60, 100, DEFAULT_APP_SETTINGS.surfaceOpacity),
    surfaceBlurPx: clampInt(obj.surfaceBlurPx, 0, 24, DEFAULT_APP_SETTINGS.surfaceBlurPx),
    cornerRadius,
    uiFont,
    borderIntensity,
    canvasPatternOpacity: clampInt(
      obj.canvasPatternOpacity,
      20,
      100,
      DEFAULT_APP_SETTINGS.canvasPatternOpacity
    ),
    uiDensity,
    fontScale,
    canvasBackground,
    reducedMotion:
      typeof obj.reducedMotion === "boolean"
        ? obj.reducedMotion
        : DEFAULT_APP_SETTINGS.reducedMotion,
    enableNodeCaching:
      typeof obj.enableNodeCaching === "boolean"
        ? obj.enableNodeCaching
        : DEFAULT_APP_SETTINGS.enableNodeCaching,
    autoOpenTraceOnRun:
      typeof obj.autoOpenTraceOnRun === "boolean"
        ? obj.autoOpenTraceOnRun
        : DEFAULT_APP_SETTINGS.autoOpenTraceOnRun,
    defaultKeepLatestRuns: clampInt(
      obj.defaultKeepLatestRuns,
      0,
      500,
      DEFAULT_APP_SETTINGS.defaultKeepLatestRuns
    ),
  };
}

export function loadAppSettings(storage?: StorageLike | null): AppSettingsV1 {
  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
  if (!store) return { ...DEFAULT_APP_SETTINGS };
  try {
    const raw = store.getItem(APP_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APP_SETTINGS };
    return normalizeAppSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

export function saveAppSettings(
  settings: AppSettingsV1,
  storage?: StorageLike | null
): void {
  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
  if (!store) return;
  try {
    store.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota or private-mode errors gracefully
  }
}

export function filterSettingsSections(query: string): SettingsSectionMeta[] {
  const q = query.trim().toLowerCase();
  if (!q) return SETTINGS_SECTIONS;
  return SETTINGS_SECTIONS.filter(
    (s) =>
      s.label.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      s.keywords.some((k) => k.includes(q))
  );
}

/**
 * Apply live appearance settings (accent preset, background palette, surface opacity/blur,
 * corner radius, font family, border intensity, density, font scale, reduced motion)
 * to the document root using CSS custom properties and data attributes.
 */
export function applyAppearanceSettingsToDocument(
  settings: AppSettingsV1,
  rootEl?: HTMLElement | null
): void {
  const target =
    rootEl ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!target) return;

  const preset =
    ACCENT_PRESETS.find((p) => p.id === settings.accentPreset) ?? ACCENT_PRESETS[0];
  const radii = CORNER_RADIUS_MAP[settings.cornerRadius] ?? CORNER_RADIUS_MAP.default;

  // Custom accent hex overrides accent preset and auto-selects readable foreground contrast
  const customAccent = settings.customAccentHex
    ? normalizeHexColor(settings.customAccentHex)
    : null;
  if (customAccent) {
    const fgMode = pickReadableForegroundMode(customAccent);
    const fgVal = fgMode === "dark" ? "var(--bg-preset-obsidian)" : "var(--fg-on-dark-accent)";
    target.style.setProperty("--accent-primary", customAccent);
    target.style.setProperty("--accent-hover", shiftHexLuminance(customAccent, fgMode === "dark" ? -0.07 : 0.08));
    target.style.setProperty("--accent-secondary", shiftHexLuminance(customAccent, 0.12));
    target.style.setProperty("--on-accent", fgVal);
    target.style.setProperty("--primary-foreground", fgVal);
  } else {
    target.style.setProperty("--accent-primary", preset.cssVar);
    target.style.setProperty("--accent-hover", preset.hoverVar);
    target.style.setProperty("--accent-secondary", preset.secondaryVar);
    target.style.setProperty("--on-accent", "var(--bg-preset-obsidian)");
    target.style.removeProperty("--primary-foreground");
  }

  // Custom background / surface / border / text hex overrides (cleared when null so presets apply)
  const customBg = settings.customBgHex ? normalizeHexColor(settings.customBgHex) : null;
  const customSurface = settings.customSurfaceHex
    ? normalizeHexColor(settings.customSurfaceHex)
    : null;
  const customBorder = settings.customBorderHex
    ? normalizeHexColor(settings.customBorderHex)
    : null;
  const customText = settings.customTextHex ? normalizeHexColor(settings.customTextHex) : null;

  if (customBg) {
    target.style.setProperty("--bg-primary", customBg);
    target.style.setProperty("--bg-secondary", shiftHexLuminance(customBg, 0.04));
    if (!customSurface) {
      target.style.setProperty("--surface-elevated", shiftHexLuminance(customBg, 0.08));
      target.style.setProperty("--surface-panel", shiftHexLuminance(customBg, 0.12));
      target.style.setProperty("--surface-hover", shiftHexLuminance(customBg, 0.15));
    }
  } else {
    target.style.removeProperty("--bg-primary");
    target.style.removeProperty("--bg-secondary");
    if (!customSurface) {
      target.style.removeProperty("--surface-elevated");
      target.style.removeProperty("--surface-panel");
      target.style.removeProperty("--surface-hover");
    }
  }

  if (customSurface) {
    target.style.setProperty("--surface-elevated", customSurface);
    target.style.setProperty("--surface-panel", shiftHexLuminance(customSurface, 0.04));
    target.style.setProperty("--surface-hover", shiftHexLuminance(customSurface, 0.08));
  } else if (!customBg) {
    target.style.removeProperty("--surface-elevated");
    target.style.removeProperty("--surface-panel");
    target.style.removeProperty("--surface-hover");
  }

  if (customBorder) {
    target.style.setProperty("--border-subtle", customBorder);
  } else {
    target.style.removeProperty("--border-subtle");
  }

  if (customText) {
    target.style.setProperty("--text-primary", customText);
    target.style.setProperty(
      "--text-secondary",
      `color-mix(in srgb, ${customText} 68%, var(--bg-primary))`
    );
  } else {
    target.style.removeProperty("--text-primary");
    target.style.removeProperty("--text-secondary");
  }

  target.style.setProperty("--radius-card", radii.card);
  target.style.setProperty("--radius-panel", radii.panel);
  target.style.setProperty("--surface-opacity", `${settings.surfaceOpacity}%`);
  target.style.setProperty("--surface-blur", `${settings.surfaceBlurPx}px`);
  target.style.setProperty("--canvas-pattern-opacity", `${settings.canvasPatternOpacity / 100}`);
  target.style.setProperty("--font-ui", UI_FONT_MAP[settings.uiFont] ?? UI_FONT_MAP.sans);
  target.style.fontSize = `${(settings.fontScale / 100) * 16}px`;

  target.dataset.bgPreset = settings.backgroundPreset;
  target.dataset.borderIntensity = settings.borderIntensity;
  target.dataset.density = settings.uiDensity;
  target.dataset.canvasBg = settings.canvasBackground;
  target.dataset.reducedMotion = settings.reducedMotion ? "true" : "false";
}
