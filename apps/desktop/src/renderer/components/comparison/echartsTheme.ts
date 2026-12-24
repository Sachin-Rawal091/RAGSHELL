/**
 * Live CSS-variable theme bridge for Apache ECharts (zero hardcoded hex literals).
 * Reads active theme tokens from documentElement computed styles so every chart
 * adapts immediately to presets, custom hex colors, fonts, and reducedMotion.
 */

export interface EChartsThemeTokens {
  bgPrimary: string;
  surfaceElevated: string;
  borderSubtle: string;
  textPrimary: string;
  textSecondary: string;
  accentPrimary: string;
  seriesA: string;
  seriesB: string;
  statusSuccess: string;
  statusWarning: string;
  statusError: string;
  chartPink: string;
  chartOrange: string;
  fontFamily: string;
  reducedMotion: boolean;
}

function readVar(styles: CSSStyleDeclaration, name: string, fallback = ""): string {
  return styles.getPropertyValue(name).trim() || fallback;
}

function resolveColor(varName: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") return "";
  const rootStyles = window.getComputedStyle(document.documentElement);
  const direct = rootStyles.getPropertyValue(varName).trim();
  if (direct && !direct.includes("var(") && !direct.includes("color-mix(")) {
    return direct;
  }
  const probe = document.createElement("span");
  probe.style.cssText = `position:fixed;visibility:hidden;pointer-events:none;color:var(${varName});`;
  document.body.appendChild(probe);
  const resolved = window.getComputedStyle(probe).color;
  probe.remove();
  return resolved;
}

export function resolveEChartsTheme(): EChartsThemeTokens {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return {
      bgPrimary: "",
      surfaceElevated: "",
      borderSubtle: "",
      textPrimary: "",
      textSecondary: "",
      accentPrimary: "",
      seriesA: "",
      seriesB: "",
      statusSuccess: "",
      statusWarning: "",
      statusError: "",
      chartPink: "",
      chartOrange: "",
      fontFamily: "sans-serif",
      reducedMotion: false,
    };
  }
  const root = document.documentElement;
  const styles = window.getComputedStyle(root);
  return {
    bgPrimary: resolveColor("--bg-primary"),
    surfaceElevated: resolveColor("--surface-elevated"),
    borderSubtle: resolveColor("--border-subtle"),
    textPrimary: resolveColor("--text-primary"),
    textSecondary: resolveColor("--text-secondary"),
    accentPrimary: resolveColor("--accent-primary"),
    seriesA: resolveColor("--chart-purple"),
    seriesB: resolveColor("--accent-primary") || resolveColor("--chart-lime"),
    statusSuccess: resolveColor("--status-success"),
    statusWarning: resolveColor("--status-warning"),
    statusError: resolveColor("--status-error"),
    chartPink: resolveColor("--chart-pink"),
    chartOrange: resolveColor("--chart-orange"),
    fontFamily: readVar(styles, "--font-ui", "Inter, system-ui, sans-serif"),
    reducedMotion: root.dataset.reducedMotion === "true",
  };
}

/**
 * Escape untrusted text before inserting into HTML tooltip strings.
 */
export function escapeTooltipText(raw: unknown): string {
  const str = String(raw ?? "");
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
