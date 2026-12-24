export type ThemeHexField =
  | "customBgHex"
  | "customSurfaceHex"
  | "customBorderHex"
  | "customTextHex"
  | "customAccentHex";

export interface ThemeShareableSettings {
  accentPreset: string;
  backgroundPreset: string;
  surfaceOpacity: number;
  surfaceBlurPx: number;
  cornerRadius: string;
  uiFont: string;
  borderIntensity: string;
  canvasPatternOpacity: number;
  uiDensity: string;
  fontScale: number;
  canvasBackground: string;
  reducedMotion: boolean;
  customBgHex: string | null;
  customSurfaceHex: string | null;
  customBorderHex: string | null;
  customTextHex: string | null;
  customAccentHex: string | null;
}

export interface ThemePresetMeta {
  id: string;
  label: string;
  description: string;
  bgSwatchVar: string;
  accentSwatchVar: string;
  patch: Partial<ThemeShareableSettings>;
}

export const THEME_PRESETS: ThemePresetMeta[] = [
  {
    id: "ragshell-dark",
    label: "Ragshell Dark",
    description: "Matte obsidian & acid lime",
    bgSwatchVar: "var(--bg-preset-obsidian)",
    accentSwatchVar: "var(--accent-preset-lime)",
    patch: {
      backgroundPreset: "obsidian",
      accentPreset: "lime",
      surfaceOpacity: 100,
      surfaceBlurPx: 0,
      cornerRadius: "default",
      borderIntensity: "default",
      canvasBackground: "dots",
      canvasPatternOpacity: 100,
      customBgHex: null,
      customSurfaceHex: null,
      customBorderHex: null,
      customTextHex: null,
      customAccentHex: null,
    },
  },
  {
    id: "midnight-slate",
    label: "Midnight Slate",
    description: "Cool slate & lime glass",
    bgSwatchVar: "var(--bg-preset-slate)",
    accentSwatchVar: "var(--accent-preset-lime)",
    patch: {
      backgroundPreset: "slate",
      accentPreset: "lime",
      surfaceOpacity: 88,
      surfaceBlurPx: 10,
      cornerRadius: "default",
      borderIntensity: "default",
      canvasBackground: "grid",
      canvasPatternOpacity: 70,
      customBgHex: null,
      customSurfaceHex: null,
      customBorderHex: null,
      customTextHex: null,
      customAccentHex: null,
    },
  },
  {
    id: "oled-amethyst",
    label: "OLED Amethyst",
    description: "Pitch black & violet",
    bgSwatchVar: "var(--bg-preset-pitch)",
    accentSwatchVar: "var(--accent-preset-amethyst)",
    patch: {
      backgroundPreset: "pitch",
      accentPreset: "amethyst",
      surfaceOpacity: 95,
      surfaceBlurPx: 6,
      cornerRadius: "default",
      borderIntensity: "subtle",
      canvasBackground: "dots",
      canvasPatternOpacity: 60,
      customBgHex: null,
      customSurfaceHex: null,
      customBorderHex: null,
      customTextHex: null,
      customAccentHex: null,
    },
  },
  {
    id: "deep-forest",
    label: "Deep Forest",
    description: "Warm dark green & chartreuse",
    bgSwatchVar: "var(--bg-preset-forest)",
    accentSwatchVar: "var(--accent-preset-chartreuse)",
    patch: {
      backgroundPreset: "forest",
      accentPreset: "chartreuse",
      surfaceOpacity: 92,
      surfaceBlurPx: 8,
      cornerRadius: "soft",
      borderIntensity: "default",
      canvasBackground: "dots",
      canvasPatternOpacity: 80,
      customBgHex: null,
      customSurfaceHex: null,
      customBorderHex: null,
      customTextHex: null,
      customAccentHex: null,
    },
  },
  {
    id: "amber-carbon",
    label: "Amber Carbon",
    description: "Soft graphite & warm amber",
    bgSwatchVar: "var(--bg-preset-graphite)",
    accentSwatchVar: "var(--accent-preset-amber)",
    patch: {
      backgroundPreset: "graphite",
      accentPreset: "amber",
      surfaceOpacity: 100,
      surfaceBlurPx: 0,
      cornerRadius: "sharp",
      borderIntensity: "strong",
      canvasBackground: "grid",
      canvasPatternOpacity: 85,
      customBgHex: null,
      customSurfaceHex: null,
      customBorderHex: null,
      customTextHex: null,
      customAccentHex: null,
    },
  },
  {
    id: "coral-night",
    label: "Coral Night",
    description: "Pitch matte & soft coral",
    bgSwatchVar: "var(--bg-preset-pitch)",
    accentSwatchVar: "var(--accent-preset-coral)",
    patch: {
      backgroundPreset: "pitch",
      accentPreset: "coral",
      surfaceOpacity: 90,
      surfaceBlurPx: 12,
      cornerRadius: "soft",
      borderIntensity: "default",
      canvasBackground: "plain",
      canvasPatternOpacity: 50,
      customBgHex: null,
      customSurfaceHex: null,
      customBorderHex: null,
      customTextHex: null,
      customAccentHex: null,
    },
  },
];

const HEX_SHORT_RE = /^([0-9a-fA-F]{3})$/;
const HEX_FULL_RE = /^([0-9a-fA-F]{6})$/;

/**
 * Normalize a CSS hex color string (3 or 6 digits, with or without leading hash)
 * into uppercase hash + 6 hex digits, or return null if invalid.
 */
export function normalizeHexColor(raw: string): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.trim();
  if (cleaned.startsWith("#")) {
    cleaned = cleaned.slice(1);
  }
  const shortMatch = HEX_SHORT_RE.exec(cleaned);
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].toUpperCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const fullMatch = HEX_FULL_RE.exec(cleaned);
  if (fullMatch) {
    return `#${fullMatch[1].toUpperCase()}`;
  }
  return null;
}

export function hexToRgb(hex: string): [number, number, number] | null {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return null;
  const r = parseInt(normalized.slice(1, 3), 16);
  const g = parseInt(normalized.slice(3, 5), 16);
  const b = parseInt(normalized.slice(5, 7), 16);
  return [r, g, b];
}

function byteToHex(value: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(value)));
  return clamped.toString(16).padStart(2, "0").toUpperCase();
}

/**
 * Shift an RGB hex color lighter (positive delta) or darker (negative delta),
 * where delta is in [-1, 1]. Result is clamped strictly within [0, 255].
 */
export function shiftHexLuminance(hex: string, delta: number): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  const shift = Math.round(delta * 255);
  return `#${byteToHex(rgb[0] + shift)}${byteToHex(rgb[1] + shift)}${byteToHex(rgb[2] + shift)}`;
}

function channelToLinear(channel: number): number {
  const srgb = channel / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
}

/**
 * Compute WCAG relative luminance and choose whether dark or light foreground
 * text provides stronger contrast on top of the supplied hex background.
 */
export function pickReadableForegroundMode(hex: string): "dark" | "light" {
  const rgb = hexToRgb(hex);
  if (!rgb) return "dark";
  const lum =
    0.2126 * channelToLinear(rgb[0]) +
    0.7152 * channelToLinear(rgb[1]) +
    0.0722 * channelToLinear(rgb[2]);
  const darkBaseLum = 0.007;
  const lightBaseLum = 1.0;
  const contrastWithDark = (Math.max(lum, darkBaseLum) + 0.05) / (Math.min(lum, darkBaseLum) + 0.05);
  const contrastWithLight =
    (Math.max(lum, lightBaseLum) + 0.05) / (Math.min(lum, lightBaseLum) + 0.05);
  return contrastWithDark >= contrastWithLight ? "dark" : "light";
}

/**
 * Convert a computed CSS rgb(...) / rgba(...) color string into normalized uppercase hex.
 */
export function cssColorToHex(cssColor: string): string | null {
  const direct = normalizeHexColor(cssColor);
  if (direct) return direct;
  const trimmed = cssColor.trim();
  const rgbMatch = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(trimmed);
  if (rgbMatch) {
    return `#${byteToHex(Number(rgbMatch[1]))}${byteToHex(Number(rgbMatch[2]))}${byteToHex(Number(rgbMatch[3]))}`;
  }
  const srgbMatch = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i.exec(trimmed);
  if (srgbMatch) {
    return `#${byteToHex(Number(srgbMatch[1]) * 255)}${byteToHex(Number(srgbMatch[2]) * 255)}${byteToHex(Number(srgbMatch[3]) * 255)}`;
  }
  return null;
}

const VALID_ACCENT_PRESETS = new Set(["lime", "chartreuse", "amethyst", "amber", "coral"]);
const VALID_BG_PRESETS = new Set(["obsidian", "pitch", "graphite", "slate", "forest"]);
const VALID_CORNER_RADII = new Set(["sharp", "default", "soft"]);
const VALID_FONTS = new Set(["sans", "mono", "rounded"]);
const VALID_BORDERS = new Set(["subtle", "default", "strong"]);
const VALID_DENSITIES = new Set(["comfortable", "compact"]);
const VALID_FONT_SCALES = new Set([90, 100, 110]);
const VALID_CANVAS_BGS = new Set(["dots", "grid", "plain"]);

function clampNumber(val: unknown, min: number, max: number): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  return Math.max(min, Math.min(max, Math.round(val)));
}

/**
 * Serialize full appearance settings (including custom hex colors, opacity, blur, etc.)
 * as a compact shareable JSON bundle.
 */
export function buildThemeShareText(settings: ThemeShareableSettings): string {
  const payload = {
    ragshellTheme: 1,
    accentPreset: settings.accentPreset,
    backgroundPreset: settings.backgroundPreset,
    surfaceOpacity: settings.surfaceOpacity,
    surfaceBlurPx: settings.surfaceBlurPx,
    cornerRadius: settings.cornerRadius,
    uiFont: settings.uiFont,
    borderIntensity: settings.borderIntensity,
    canvasPatternOpacity: settings.canvasPatternOpacity,
    uiDensity: settings.uiDensity,
    fontScale: settings.fontScale,
    canvasBackground: settings.canvasBackground,
    reducedMotion: settings.reducedMotion,
    customBgHex: settings.customBgHex,
    customSurfaceHex: settings.customSurfaceHex,
    customBorderHex: settings.customBorderHex,
    customTextHex: settings.customTextHex,
    customAccentHex: settings.customAccentHex,
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Validate and parse a pasted Ragshell theme JSON bundle.
 * Returns null if the input is invalid JSON or lacks the `ragshellTheme: 1` marker.
 */
export function parseThemeShareText(raw: string): Partial<ThemeShareableSettings> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.ragshellTheme !== 1) return null;

  const patch: Partial<ThemeShareableSettings> = {};
  if (typeof obj.accentPreset === "string" && VALID_ACCENT_PRESETS.has(obj.accentPreset)) {
    patch.accentPreset = obj.accentPreset;
  }
  if (typeof obj.backgroundPreset === "string" && VALID_BG_PRESETS.has(obj.backgroundPreset)) {
    patch.backgroundPreset = obj.backgroundPreset;
  }
  const opacity = clampNumber(obj.surfaceOpacity, 60, 100);
  if (opacity !== undefined) patch.surfaceOpacity = opacity;
  const blur = clampNumber(obj.surfaceBlurPx, 0, 24);
  if (blur !== undefined) patch.surfaceBlurPx = blur;
  if (typeof obj.cornerRadius === "string" && VALID_CORNER_RADII.has(obj.cornerRadius)) {
    patch.cornerRadius = obj.cornerRadius;
  }
  if (typeof obj.uiFont === "string" && VALID_FONTS.has(obj.uiFont)) {
    patch.uiFont = obj.uiFont;
  }
  if (typeof obj.borderIntensity === "string" && VALID_BORDERS.has(obj.borderIntensity)) {
    patch.borderIntensity = obj.borderIntensity;
  }
  const patternOpacity = clampNumber(obj.canvasPatternOpacity, 20, 100);
  if (patternOpacity !== undefined) patch.canvasPatternOpacity = patternOpacity;
  if (typeof obj.uiDensity === "string" && VALID_DENSITIES.has(obj.uiDensity)) {
    patch.uiDensity = obj.uiDensity;
  }
  if (typeof obj.fontScale === "number" && VALID_FONT_SCALES.has(obj.fontScale)) {
    patch.fontScale = obj.fontScale;
  }
  if (typeof obj.canvasBackground === "string" && VALID_CANVAS_BGS.has(obj.canvasBackground)) {
    patch.canvasBackground = obj.canvasBackground;
  }
  if (typeof obj.reducedMotion === "boolean") {
    patch.reducedMotion = obj.reducedMotion;
  }

  const hexFields: ThemeHexField[] = [
    "customBgHex",
    "customSurfaceHex",
    "customBorderHex",
    "customTextHex",
    "customAccentHex",
  ];
  for (const field of hexFields) {
    if (obj[field] === null) {
      patch[field] = null;
    } else if (typeof obj[field] === "string") {
      patch[field] = normalizeHexColor(obj[field]);
    }
  }

  return patch;
}
