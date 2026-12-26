import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  Database,
  Info,
  KeyRound,
  Keyboard,
  Palette,
  Play,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  X,
  Zap,
} from "lucide-react";
import type { ProviderCatalogEntry, ProviderProfileRecord } from "../../types";
import {
  ACCENT_PRESETS,
  APPEARANCE_DEFAULTS,
  AUTO_SAVE_DELAY_OPTIONS,
  BACKGROUND_PRESETS,
  FONT_SCALE_OPTIONS,
  filterSettingsSections,
  type AppSettingsV1,
  type BorderIntensity,
  type CanvasBackgroundStyle,
  type CornerRadiusPreset,
  type DefaultWorkflowMode,
  type SettingsSectionId,
  type StartupPagePref,
  type UiDensity,
  type UiFontPreset,
} from "../../utils/appSettingsUtils";
import {
  THEME_PRESETS,
  buildThemeShareText,
  cssColorToHex,
  normalizeHexColor,
  parseThemeShareText,
  pickReadableForegroundMode,
  type ThemeHexField,
} from "../../utils/colorThemeUtils";
import { compactDatabase } from "../../api";
import { ProvidersSettingsPanel } from "../ProvidersSettingsPanel";
import { PurgeRunsDrawer } from "../PurgeRunsDrawer";
import { VectorStorageManager } from "../VectorStorageManager";

export interface SettingsScreenProps {
  activeSection: SettingsSectionId;
  onSelectSection: (section: SettingsSectionId) => void;
  onBack: () => void;
  settings: AppSettingsV1;
  onUpdateSettings: (patch: Partial<AppSettingsV1>) => void;
  onResetDefaults: () => void;
  engineStatus: "connecting" | "ready" | "error";
  engineError: string | null;
  providerCatalog: ProviderCatalogEntry[];
  providerProfiles: ProviderProfileRecord[];
  envFile: string | null;
  onCatalogUpdated: () => Promise<void>;
  selectedProviderProfileId: string;
  onSelectProviderProfileId: (id: string) => void;
  readyProviderCount: number;
  isRunning?: boolean;
  onIndicesChanged?: () => void;
}

const SECTION_ICONS: Record<SettingsSectionId, React.ReactNode> = {
  providers: <KeyRound size={15} aria-hidden="true" />,
  general: <SlidersHorizontal size={15} aria-hidden="true" />,
  appearance: <Palette size={15} aria-hidden="true" />,
  execution: <Zap size={15} aria-hidden="true" />,
  storage: <Database size={15} aria-hidden="true" />,
  shortcuts: <Keyboard size={15} aria-hidden="true" />,
  about: <Info size={15} aria-hidden="true" />,
};

const SHORTCUTS = [
  { keys: "Ctrl / ⌘ + K", action: "Search saved workflows on Home" },
  { keys: "Ctrl / ⌘ + N", action: "Create a new blank Query workflow" },
  { keys: "Ctrl / ⌘ + ,", action: "Open or toggle Settings" },
  { keys: "Ctrl / ⌘ + Z", action: "Undo canvas edit" },
  { keys: "Ctrl / ⌘ + Shift + Z", action: "Redo canvas edit" },
  { keys: "Enter", action: "Send Chat query / commit workflow rename" },
  { keys: "Shift + Enter", action: "Insert newline in Chat composer" },
  { keys: "Esc", action: "Cancel rename or stop editing query" },
  { keys: "Delete / Backspace", action: "Remove selected node or edge" },
];

const CUSTOM_HEX_FIELDS: Array<{
  field: ThemeHexField;
  label: string;
  hint: string;
  cssVar: string;
}> = [
  {
    field: "customAccentHex",
    label: "Accent",
    hint: "Buttons, focus rings & active toggles (auto button text contrast)",
    cssVar: "--accent-primary",
  },
  {
    field: "customBgHex",
    label: "Background",
    hint: "Primary canvas and window background",
    cssVar: "--bg-primary",
  },
  {
    field: "customSurfaceHex",
    label: "Surface & Panels",
    hint: "Cards, nodes, sidebars & inspector containers",
    cssVar: "--surface-elevated",
  },
  {
    field: "customBorderHex",
    label: "Borders",
    hint: "Hairline dividers around cards and inputs",
    cssVar: "--border-subtle",
  },
  {
    field: "customTextHex",
    label: "Primary Text",
    hint: "Headings, labels and body copy",
    cssVar: "--text-primary",
  },
];

function readComputedVarHex(cssVar: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") return "";
  const direct = cssColorToHex(
    window.getComputedStyle(document.documentElement).getPropertyValue(cssVar).trim()
  );
  if (direct) return direct;
  // Resolve color-mix(...) and nested var(...) values via a transient probe element.
  const probe = document.createElement("span");
  probe.style.cssText = `position:fixed;visibility:hidden;pointer-events:none;color:var(${cssVar});`;
  document.body.appendChild(probe);
  const resolved = window.getComputedStyle(probe).color;
  probe.remove();
  return cssColorToHex(resolved) ?? "";
}

const ToggleSwitch: React.FC<{
  id: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}> = ({ id, checked, onChange, label }) => (
  <button
    id={id}
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    onClick={() => onChange(!checked)}
    className={`rs-switch${checked ? " is-on" : ""}`}
  >
    <span className="rs-switch-thumb" aria-hidden="true" />
  </button>
);

export const SettingsScreen: React.FC<SettingsScreenProps> = ({
  activeSection,
  onSelectSection,
  onBack,
  settings,
  onUpdateSettings,
  onResetDefaults,
  engineStatus,
  engineError,
  providerCatalog,
  providerProfiles,
  envFile,
  onCatalogUpdated,
  selectedProviderProfileId,
  onSelectProviderProfileId,
  readyProviderCount,
  isRunning = false,
  onIndicesChanged,
}) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [purgeOpen, setPurgeOpen] = useState(true);
  const [compactBusy, setCompactBusy] = useState(false);
  const [compactNotice, setCompactNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null
  );

  useEffect(() => {
    if (activeSection !== "storage") {
      setCompactNotice(null);
    }
  }, [activeSection]);
  const [savedPulse, setSavedPulse] = useState(false);
  const [hexDrafts, setHexDrafts] = useState<Partial<Record<ThemeHexField, string>>>({});
  const [hexErrors, setHexErrors] = useState<Partial<Record<ThemeHexField, string>>>({});
  const [copiedField, setCopiedField] = useState<ThemeHexField | null>(null);
  const [computedHexes, setComputedHexes] = useState<Record<ThemeHexField, string>>({
    customAccentHex: "",
    customBgHex: "",
    customSurfaceHex: "",
    customBorderHex: "",
    customTextHex: "",
  });
  const [sharePasteText, setSharePasteText] = useState("");
  const [shareStatus, setShareStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null
  );

  const visibleSections = useMemo(
    () => filterSettingsSections(searchQuery),
    [searchQuery]
  );

  useEffect(() => {
    if (activeSection !== "appearance") return;
    const syncComputed = () => {
      const next: Record<ThemeHexField, string> = {
        customAccentHex: settings.customAccentHex ?? readComputedVarHex("--accent-primary"),
        customBgHex: settings.customBgHex ?? readComputedVarHex("--bg-primary"),
        customSurfaceHex: settings.customSurfaceHex ?? readComputedVarHex("--surface-elevated"),
        customBorderHex: settings.customBorderHex ?? readComputedVarHex("--border-subtle"),
        customTextHex: settings.customTextHex ?? readComputedVarHex("--text-primary"),
      };
      setComputedHexes(next);
    };
    // Defer one frame so parent App.tsx applies CSS custom properties before we read them.
    const rafId = window.requestAnimationFrame(syncComputed);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    activeSection,
    settings.accentPreset,
    settings.backgroundPreset,
    settings.borderIntensity,
    settings.customAccentHex,
    settings.customBgHex,
    settings.customSurfaceHex,
    settings.customBorderHex,
    settings.customTextHex,
  ]);

  const updateWithBadge = (patch: Partial<AppSettingsV1>) => {
    onUpdateSettings(patch);
    setSavedPulse(true);
    window.setTimeout(() => setSavedPulse(false), 1200);
  };

  const applyHexField = (field: ThemeHexField, raw: string) => {
    setHexDrafts((prev) => ({ ...prev, [field]: raw }));
    const trimmed = raw.trim();
    if (!trimmed) {
      setHexErrors((prev) => ({ ...prev, [field]: undefined }));
      updateWithBadge({ [field]: null } as Partial<AppSettingsV1>);
      return;
    }
    const normalized = normalizeHexColor(trimmed);
    if (!normalized) {
      setHexErrors((prev) => ({ ...prev, [field]: "Use a 3- or 6-digit hex color" }));
      return;
    }
    setHexErrors((prev) => ({ ...prev, [field]: undefined }));
    setHexDrafts((prev) => ({ ...prev, [field]: undefined }));
    updateWithBadge({ [field]: normalized } as Partial<AppSettingsV1>);
  };

  const handleCopyHex = async (field: ThemeHexField) => {
    const val = settings[field] ?? computedHexes[field];
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField((cur) => (cur === field ? null : cur)), 1400);
    } catch {
      setHexErrors((prev) => ({ ...prev, [field]: "Clipboard unavailable" }));
    }
  };

  const handlePasteHex = async (field: ThemeHexField) => {
    try {
      const text = await navigator.clipboard.readText();
      const normalized = normalizeHexColor(text);
      if (!normalized) {
        setHexErrors((prev) => ({
          ...prev,
          [field]: `Clipboard "${text.trim().slice(0, 18)}" is not a valid hex color`,
        }));
        return;
      }
      setHexErrors((prev) => ({ ...prev, [field]: undefined }));
      setHexDrafts((prev) => ({ ...prev, [field]: undefined }));
      updateWithBadge({ [field]: normalized } as Partial<AppSettingsV1>);
    } catch {
      setHexErrors((prev) => ({ ...prev, [field]: "Paste directly into the hex field" }));
    }
  };

  const handleCopyThemeJson = async () => {
    const bundle = buildThemeShareText(settings);
    try {
      await navigator.clipboard.writeText(bundle);
      setShareStatus({ kind: "ok", text: "Theme JSON copied to clipboard" });
    } catch {
      setSharePasteText(bundle);
      setShareStatus({ kind: "ok", text: "Theme JSON placed below — copy it manually" });
    }
  };

  const handlePasteAndApplyTheme = async () => {
    let source = sharePasteText.trim();
    if (!source) {
      try {
        source = (await navigator.clipboard.readText()).trim();
      } catch {
        setShareStatus({ kind: "error", text: "Paste a theme JSON bundle into the box first" });
        return;
      }
    }
    const parsed = parseThemeShareText(source);
    if (!parsed) {
      setShareStatus({ kind: "error", text: "Invalid theme JSON bundle" });
      return;
    }
    setHexDrafts({});
    setHexErrors({});
    updateWithBadge(parsed as Partial<AppSettingsV1>);
    setSharePasteText("");
    setShareStatus({ kind: "ok", text: "Theme applied" });
  };

  const hasCustomHex = Boolean(
    settings.customAccentHex ||
      settings.customBgHex ||
      settings.customSurfaceHex ||
      settings.customBorderHex ||
      settings.customTextHex
  );

  return (
    <div className="rs-set-page">
      {/* Top Bar */}
      <header className="rs-set-topbar">
        <div className="rs-set-topbar-left">
          <button type="button" className="rs-topbar-btn" onClick={onBack}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>Back</span>
          </button>
          <span className="rs-chat-topbar-sep" aria-hidden="true" />
          <span className="rs-set-topbar-title">
            <Settings size={15} className="rs-topbar-accent-icon" aria-hidden="true" />
            <span>Settings</span>
          </span>
          <span className="rs-theme-badge rs-theme-badge-success">
            <CheckCircle2 size={11} aria-hidden="true" />
            {savedPulse ? "Saved" : "Auto-saved"}
          </span>
        </div>

        <div className="rs-set-topbar-right">
          <span
            className={`rs-theme-badge ${
              engineStatus === "error"
                ? "rs-theme-badge-error"
                : engineStatus === "connecting"
                ? "rs-theme-badge-warning"
                : "rs-theme-badge-success"
            }`}
          >
            <span className="rs-home-footer-dot" aria-hidden="true" />
            {engineStatus === "error"
              ? "Engine Offline"
              : engineStatus === "connecting"
              ? "Connecting"
              : "Engine Ready"}
          </span>

          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
            onClick={onResetDefaults}
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>Reset defaults</span>
          </button>
        </div>
      </header>

      {/* Main Two-Column Settings Shell */}
      <div className="rs-set-layout">
        <aside className="rs-set-sidebar" aria-label="Settings categories">
          <div className="rs-home-search-wrap">
            <Search size={14} className="rs-home-search-icon" aria-hidden="true" />
            <input
              type="text"
              aria-label="Search settings"
              placeholder="Search settings..."
              className="rs-theme-input rs-home-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="rs-home-search-clear"
                aria-label="Clear settings search"
                onClick={() => setSearchQuery("")}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>

          <nav className="rs-set-nav">
            {visibleSections.length === 0 ? (
              <div className="rs-set-nav-empty">
                No settings match &ldquo;{searchQuery}&rdquo;
              </div>
            ) : (
              visibleSections.map((sec) => {
                const isActive = activeSection === sec.id;
                return (
                  <button
                    key={sec.id}
                    type="button"
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => onSelectSection(sec.id)}
                    className={`rs-set-nav-item${isActive ? " is-active" : ""}`}
                  >
                    <span className="rs-set-nav-left">
                      <span className="rs-set-nav-icon">{SECTION_ICONS[sec.id]}</span>
                      <span>{sec.label}</span>
                    </span>
                    {sec.id === "providers" && (
                      <span className="rs-theme-badge rs-theme-badge-success">
                        {readyProviderCount} ready
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </nav>

          <div className="rs-set-local-card">
            <div className="rs-set-local-head">
              <ShieldCheck size={14} aria-hidden="true" />
              <span>Local-first</span>
            </div>
            <p className="rs-set-local-desc">
              Keys stored in OS keychain &middot; 127.0.0.1 engine
            </p>
          </div>
        </aside>

        <main className="rs-set-content">
          <div className="rs-set-content-inner">
            {activeSection === "providers" && (
              <section aria-labelledby="set-providers-h">
                <header className="rs-set-section-header">
                  <h1 id="set-providers-h" className="rs-set-title">
                    Providers &amp; API Keys
                  </h1>
                  <p className="rs-set-subtitle">
                    Configure local Ollama endpoints, cloud API keys, and custom OpenAI-compatible
                    servers.
                  </p>
                </header>

                <ProvidersSettingsPanel
                  catalog={providerCatalog}
                  profiles={providerProfiles}
                  envFile={envFile}
                  onCatalogUpdated={onCatalogUpdated}
                  selectedProfileId={selectedProviderProfileId}
                  onSelectProfileId={onSelectProviderProfileId}
                />

                <div className="rs-set-sync-footer">
                  <span>All changes apply immediately to the local engine</span>
                  <code>Ctrl/⌘+, to toggle Settings</code>
                </div>
              </section>
            )}

            {activeSection === "general" && (
              <section aria-labelledby="set-general-h">
                <header className="rs-set-section-header">
                  <h1 id="set-general-h" className="rs-set-title">
                    General &amp; Auto-save
                  </h1>
                  <p className="rs-set-subtitle">
                    Configure local persistence, startup behavior, and safety prompts.
                  </p>
                </header>

                <div className="rs-set-card">
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-autosave" className="rs-set-row-title">
                        Auto-save workflows
                      </label>
                      <span className="rs-set-row-desc">
                        Automatically persist canvas edits to your local SQLite store.
                      </span>
                    </div>
                    <ToggleSwitch
                      id="set-autosave"
                      checked={settings.autoSaveEnabled}
                      label="Auto-save workflows"
                      onChange={(next) => updateWithBadge({ autoSaveEnabled: next })}
                    />
                  </div>

                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Auto-save delay</span>
                      <span className="rs-set-row-desc">
                        Debounce interval after your last node or edge edit.
                      </span>
                    </div>
                    <div className="rs-segmented" role="group" aria-label="Auto-save delay">
                      {AUTO_SAVE_DELAY_OPTIONS.map((ms) => (
                        <button
                          key={ms}
                          type="button"
                          disabled={!settings.autoSaveEnabled}
                          aria-pressed={settings.autoSaveDelayMs === ms}
                          className={`rs-segmented-btn rs-set-mono-btn${
                            settings.autoSaveDelayMs === ms ? " is-active-lime" : ""
                          }`}
                          onClick={() => updateWithBadge({ autoSaveDelayMs: ms })}
                        >
                          {ms / 1000}s
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-save-run" className="rs-set-row-title">
                        Save before running
                      </label>
                      <span className="rs-set-row-desc">
                        Commit pending pipeline changes before executing any node.
                      </span>
                    </div>
                    <ToggleSwitch
                      id="set-save-run"
                      checked={settings.saveBeforeRun}
                      label="Save before running"
                      onChange={(next) => updateWithBadge({ saveBeforeRun: next })}
                    />
                  </div>

                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-startup" className="rs-set-row-title">
                        Default startup page
                      </label>
                      <span className="rs-set-row-desc">
                        Choose what Ragshell opens when launched.
                      </span>
                    </div>
                    <select
                      id="set-startup"
                      className="rs-cfg-control rs-set-select"
                      value={settings.startupPage}
                      onChange={(e) =>
                        updateWithBadge({
                          startupPage: e.target.value as StartupPagePref,
                        })
                      }
                    >
                      <option value="home">Home (Templates &amp; Saved)</option>
                      <option value="last_workflow">Last workflow (Builder)</option>
                    </select>
                  </div>

                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-confirm-del" className="rs-set-row-title">
                        Confirm before deleting workflows
                      </label>
                      <span className="rs-set-row-desc">
                        Show a confirmation step before permanently removing a pipeline.
                      </span>
                    </div>
                    <ToggleSwitch
                      id="set-confirm-del"
                      checked={settings.confirmBeforeDelete}
                      label="Confirm before deleting workflows"
                      onChange={(next) => updateWithBadge({ confirmBeforeDelete: next })}
                    />
                  </div>

                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-warn-close" className="rs-set-row-title">
                        Warn on unsaved close
                      </label>
                      <span className="rs-set-row-desc">
                        Prompt before closing a window with unpersisted edits.
                      </span>
                    </div>
                    <ToggleSwitch
                      id="set-warn-close"
                      checked={settings.warnOnUnsavedClose}
                      label="Warn on unsaved close"
                      onChange={(next) => updateWithBadge({ warnOnUnsavedClose: next })}
                    />
                  </div>

                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Default new workflow mode</span>
                      <span className="rs-set-row-desc">
                        Initial graph template when clicking + Workflow.
                      </span>
                    </div>
                    <div
                      className="rs-segmented"
                      role="group"
                      aria-label="Default new workflow mode"
                    >
                      {(["query", "ingestion"] as DefaultWorkflowMode[]).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          aria-pressed={settings.defaultWorkflowMode === mode}
                          className={`rs-segmented-btn${
                            settings.defaultWorkflowMode === mode ? " is-active-lime" : ""
                          }`}
                          onClick={() => updateWithBadge({ defaultWorkflowMode: mode })}
                        >
                          {mode === "query" ? "Query" : "Ingestion"}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </section>
            )}

            {activeSection === "appearance" && (
              <section aria-labelledby="set-appearance-h">
                <header className="rs-set-section-header rs-set-section-header-row">
                  <div>
                    <h1 id="set-appearance-h" className="rs-set-title">
                      Appearance Customization
                    </h1>
                    <p className="rs-set-subtitle">
                      Tailor background palette, accent color, panel opacity, blur, borders,
                      roundness, typography, and canvas style.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                    onClick={() => updateWithBadge(APPEARANCE_DEFAULTS)}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>Reset appearance</span>
                  </button>
                </header>

                <div className="rs-set-card">
                  {/* Live preview pinned at top so changes are immediately visible */}
                  <div className="rs-set-row rs-set-preview-row">
                    <div className={`rs-set-preview-box is-${settings.canvasBackground}`}>
                      <div className="rs-set-preview-node">
                        <CheckCircle2 size={13} aria-hidden="true" />
                        <span>Hybrid Retriever</span>
                        <span className="rs-set-preview-ms">Done 11ms</span>
                      </div>
                      <div className="rs-set-preview-right">
                        <span className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm">
                          <Play size={11} fill="currentColor" aria-hidden="true" />
                          <span>Run</span>
                        </span>
                        <span className="rs-theme-badge rs-theme-badge-info">
                          <Zap size={10} aria-hidden="true" />
                          Cached &middot; 0ms
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Named Theme Presets */}
                  <div className="rs-set-row rs-set-col-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Themes</span>
                      <span className="rs-set-row-desc">
                        One-click curated presets combining background, accent, opacity, blur,
                        borders, and canvas style.
                      </span>
                    </div>
                    <div className="rs-theme-presets-grid" role="group" aria-label="Theme presets">
                      {THEME_PRESETS.map((theme) => {
                        const isActive =
                          !hasCustomHex &&
                          settings.backgroundPreset === theme.patch.backgroundPreset &&
                          settings.accentPreset === theme.patch.accentPreset &&
                          settings.surfaceOpacity === theme.patch.surfaceOpacity &&
                          settings.surfaceBlurPx === theme.patch.surfaceBlurPx;
                        return (
                          <button
                            key={theme.id}
                            type="button"
                            aria-pressed={isActive}
                            className={`rs-theme-preset-card${isActive ? " is-active" : ""}`}
                            onClick={() => {
                              setHexDrafts({});
                              setHexErrors({});
                              setShareStatus(null);
                              updateWithBadge(theme.patch as Partial<AppSettingsV1>);
                            }}
                          >
                            <span className="rs-theme-preset-swatches" aria-hidden="true">
                              <span
                                className="rs-theme-preset-bg"
                                style={{ backgroundColor: theme.bgSwatchVar }}
                              />
                              <span
                                className="rs-theme-preset-accent"
                                style={{ backgroundColor: theme.accentSwatchVar }}
                              />
                            </span>
                            <span className="rs-theme-preset-copy">
                              <span className="rs-theme-preset-name">{theme.label}</span>
                              <span className="rs-theme-preset-desc">{theme.description}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Custom Hex Colors (Copy / Paste) */}
                  <div className="rs-set-row rs-set-col-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Custom hex colors</span>
                      <span className="rs-set-row-desc">
                        Pick, copy, or paste any hex color to customize the app instantly. Accent
                        button text automatically adapts for readable contrast.
                      </span>
                    </div>
                    <div className="rs-hex-list">
                      {CUSTOM_HEX_FIELDS.map((item) => {
                        const activeOverride = settings[item.field];
                        const effectiveHex = activeOverride ?? computedHexes[item.field];
                        const displayVal = hexDrafts[item.field] ?? effectiveHex;
                        const err = hexErrors[item.field];
                        const isCopied = copiedField === item.field;
                        const contrastHint =
                          item.field === "customAccentHex" && activeOverride
                            ? `Auto ${
                                pickReadableForegroundMode(activeOverride) === "dark"
                                  ? "dark"
                                  : "light"
                              } text`
                            : null;
                        return (
                          <div key={item.field} className="rs-hex-row">
                            <div className="rs-hex-row-meta">
                              <div className="rs-hex-controls">
                                <label
                                  htmlFor={`hex-${item.field}`}
                                  className="rs-hex-row-label"
                                >
                                  {item.label}
                                </label>
                                {activeOverride && <span className="rs-hex-tag">Custom</span>}
                                {contrastHint && <span className="rs-hex-tag">{contrastHint}</span>}
                              </div>
                              <span className="rs-hex-row-hint">{item.hint}</span>
                            </div>

                            <div className="rs-hex-controls">
                              <input
                                type="color"
                                aria-label={`Pick ${item.label} color`}
                                className="rs-hex-picker"
                                value={normalizeHexColor(effectiveHex) ?? ""}
                                onChange={(e) => applyHexField(item.field, e.target.value)}
                              />
                              <input
                                id={`hex-${item.field}`}
                                type="text"
                                aria-label={`${item.label} hex code`}
                                spellCheck={false}
                                className={`rs-hex-input${err ? " is-invalid" : ""}`}
                                value={displayVal}
                                onChange={(e) => applyHexField(item.field, e.target.value)}
                              />
                              <button
                                type="button"
                                className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
                                title={`Copy ${item.label} hex`}
                                aria-label={`Copy ${item.label} hex`}
                                onClick={() => void handleCopyHex(item.field)}
                              >
                                {isCopied ? (
                                  <Check size={13} aria-hidden="true" />
                                ) : (
                                  <Copy size={13} aria-hidden="true" />
                                )}
                                <span>{isCopied ? "Copied" : "Copy"}</span>
                              </button>
                              <button
                                type="button"
                                className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
                                title={`Paste ${item.label} hex`}
                                aria-label={`Paste ${item.label} hex`}
                                onClick={() => void handlePasteHex(item.field)}
                              >
                                <ClipboardPaste size={13} aria-hidden="true" />
                                <span>Paste</span>
                              </button>
                              {activeOverride && (
                                <button
                                  type="button"
                                  className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
                                  title={`Reset ${item.label} to preset`}
                                  aria-label={`Reset ${item.label}`}
                                  onClick={() => {
                                    setHexDrafts((prev) => ({ ...prev, [item.field]: undefined }));
                                    setHexErrors((prev) => ({ ...prev, [item.field]: undefined }));
                                    updateWithBadge({
                                      [item.field]: null,
                                    } as Partial<AppSettingsV1>);
                                  }}
                                >
                                  <X size={13} aria-hidden="true" />
                                </button>
                              )}
                            </div>

                            {err && (
                              <span className="rs-hex-error" role="alert">
                                {err}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Share / Copy & Paste full theme JSON */}
                  <div className="rs-set-row rs-set-col-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Share theme (JSON)</span>
                      <span className="rs-set-row-desc">
                        Copy your entire theme (colors, opacity, blur, borders, roundness, fonts)
                        or paste a shared theme bundle to apply it in one click.
                      </span>
                    </div>
                    <div className="rs-theme-share-col">
                      <div className="rs-theme-share-actions">
                        <button
                          type="button"
                          className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                          onClick={() => void handleCopyThemeJson()}
                        >
                          <Copy size={13} aria-hidden="true" />
                          <span>Copy theme JSON</span>
                        </button>
                        <button
                          type="button"
                          className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
                          onClick={() => void handlePasteAndApplyTheme()}
                        >
                          <ClipboardPaste size={13} aria-hidden="true" />
                          <span>Apply pasted theme</span>
                        </button>
                        {shareStatus && (
                          <span
                            role={shareStatus.kind === "error" ? "alert" : "status"}
                            className={`rs-theme-share-status ${
                              shareStatus.kind === "ok" ? "is-ok" : "is-error"
                            }`}
                          >
                            {shareStatus.text}
                          </span>
                        )}
                      </div>
                      <textarea
                        aria-label="Paste theme JSON"
                        className="rs-theme-share-textarea"
                        placeholder='Paste a Ragshell theme JSON bundle here (or click "Apply pasted theme" to read from clipboard)...'
                        value={sharePasteText}
                        onChange={(e) => {
                          setSharePasteText(e.target.value);
                          setShareStatus(null);
                        }}
                      />
                    </div>
                  </div>

                  {/* Background Color Palette */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Background color</span>
                      <span className="rs-set-row-desc">
                        Choose the matte dark base palette for canvas and panels.
                      </span>
                    </div>
                    <div className="rs-set-bg-grid" role="group" aria-label="Background color">
                      {BACKGROUND_PRESETS.map((bg) => {
                        const isSelected =
                          !settings.customBgHex && settings.backgroundPreset === bg.id;
                        return (
                          <button
                            key={bg.id}
                            type="button"
                            aria-pressed={isSelected}
                            className={`rs-set-bg-card${isSelected ? " is-active" : ""}`}
                            onClick={() =>
                              updateWithBadge({
                                backgroundPreset: bg.id,
                                customBgHex: null,
                                customSurfaceHex: null,
                              })
                            }
                          >
                            <span
                              className="rs-set-bg-swatch"
                              style={{ backgroundColor: bg.swatchVar }}
                              aria-hidden="true"
                            >
                              {isSelected && <Check size={12} />}
                            </span>
                            <span className="rs-set-bg-label">{bg.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Accent Color */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Accent color</span>
                      <span className="rs-set-row-desc">
                        Primary buttons, focus rings, active toggles, and selection outlines.
                      </span>
                    </div>
                    <div className="rs-set-swatches" role="group" aria-label="Accent color">
                      {ACCENT_PRESETS.map((preset) => {
                        const isSelected =
                          !settings.customAccentHex && settings.accentPreset === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            aria-label={preset.label}
                            aria-pressed={isSelected}
                            title={preset.label}
                            className={`rs-set-swatch${isSelected ? " is-active" : ""}`}
                            style={{ backgroundColor: preset.cssVar }}
                            onClick={() =>
                              updateWithBadge({
                                accentPreset: preset.id,
                                customAccentHex: null,
                              })
                            }
                          >
                            {isSelected && <Check size={14} aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Panel / Surface Opacity */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-surface-opacity" className="rs-set-row-title">
                        Surface opacity
                      </label>
                      <span className="rs-set-row-desc">
                        Adjust transparency of sidebars, cards, and inspector panels (text stays
                        100% opaque).
                      </span>
                    </div>
                    <div className="rs-set-slider-wrap">
                      <input
                        id="set-surface-opacity"
                        type="range"
                        min={60}
                        max={100}
                        step={5}
                        className="rs-set-slider"
                        value={settings.surfaceOpacity}
                        onChange={(e) =>
                          updateWithBadge({ surfaceOpacity: Number(e.target.value) })
                        }
                      />
                      <span className="rs-set-slider-val">{settings.surfaceOpacity}%</span>
                    </div>
                  </div>

                  {/* Backdrop Blur */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-surface-blur" className="rs-set-row-title">
                        Backdrop blur
                      </label>
                      <span className="rs-set-row-desc">
                        Frosted glass blur behind translucent panels when opacity is below 100%.
                      </span>
                    </div>
                    <div className="rs-set-slider-wrap">
                      <input
                        id="set-surface-blur"
                        type="range"
                        min={0}
                        max={24}
                        step={2}
                        className="rs-set-slider"
                        value={settings.surfaceBlurPx}
                        onChange={(e) =>
                          updateWithBadge({ surfaceBlurPx: Number(e.target.value) })
                        }
                      />
                      <span className="rs-set-slider-val">{settings.surfaceBlurPx}px</span>
                    </div>
                  </div>

                  {/* Corner Roundness */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Corner roundness</span>
                      <span className="rs-set-row-desc">
                        Controls card and panel border radius across all screens.
                      </span>
                    </div>
                    <div className="rs-segmented" role="group" aria-label="Corner roundness">
                      {(["sharp", "default", "soft"] as CornerRadiusPreset[]).map((r) => (
                        <button
                          key={r}
                          type="button"
                          aria-pressed={settings.cornerRadius === r}
                          className={`rs-segmented-btn${
                            settings.cornerRadius === r ? " is-active-lime" : ""
                          }`}
                          onClick={() => updateWithBadge({ cornerRadius: r })}
                        >
                          {r === "sharp" ? "Sharp" : r === "soft" ? "Soft" : "Default"}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Border Intensity */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Border intensity</span>
                      <span className="rs-set-row-desc">
                        Adjust contrast of hairline dividers framing panels, cards, and inputs.
                      </span>
                    </div>
                    <div className="rs-segmented" role="group" aria-label="Border intensity">
                      {(["subtle", "default", "strong"] as BorderIntensity[]).map((b) => (
                        <button
                          key={b}
                          type="button"
                          aria-pressed={settings.borderIntensity === b}
                          className={`rs-segmented-btn${
                            settings.borderIntensity === b ? " is-active-lime" : ""
                          }`}
                          onClick={() => updateWithBadge({ borderIntensity: b })}
                        >
                          {b === "subtle" ? "Subtle" : b === "strong" ? "Strong" : "Default"}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* UI Density */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">UI density</span>
                      <span className="rs-set-row-desc">
                        Controls node padding and inspector spacing.
                      </span>
                    </div>
                    <div className="rs-segmented" role="group" aria-label="UI density">
                      {(["comfortable", "compact"] as UiDensity[]).map((d) => (
                        <button
                          key={d}
                          type="button"
                          aria-pressed={settings.uiDensity === d}
                          className={`rs-segmented-btn${
                            settings.uiDensity === d ? " is-active-lime" : ""
                          }`}
                          onClick={() => updateWithBadge({ uiDensity: d })}
                        >
                          {d === "comfortable" ? "Comfortable" : "Compact"}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Font Family */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Interface font</span>
                      <span className="rs-set-row-desc">
                        Switch between clean sans-serif, monospace studio, or rounded system type.
                      </span>
                    </div>
                    <div className="rs-segmented" role="group" aria-label="Interface font">
                      {(["sans", "mono", "rounded"] as UiFontPreset[]).map((f) => (
                        <button
                          key={f}
                          type="button"
                          aria-pressed={settings.uiFont === f}
                          className={`rs-segmented-btn${
                            settings.uiFont === f ? " is-active-lime" : ""
                          }`}
                          onClick={() => updateWithBadge({ uiFont: f })}
                        >
                          {f === "sans" ? "Sans" : f === "mono" ? "Mono" : "Rounded"}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Font Scale */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Font scale</span>
                      <span className="rs-set-row-desc">
                        Adjusts base UI and monospace trace legibility.
                      </span>
                    </div>
                    <div className="rs-segmented" role="group" aria-label="Font scale">
                      {FONT_SCALE_OPTIONS.map((scale) => (
                        <button
                          key={scale}
                          type="button"
                          aria-pressed={settings.fontScale === scale}
                          className={`rs-segmented-btn rs-set-mono-btn${
                            settings.fontScale === scale ? " is-active-lime" : ""
                          }`}
                          onClick={() => updateWithBadge({ fontScale: scale })}
                        >
                          {scale}%
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Canvas Background */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Canvas background</span>
                      <span className="rs-set-row-desc">
                        Pattern rendered behind pipeline nodes.
                      </span>
                    </div>
                    <div className="rs-segmented" role="group" aria-label="Canvas background">
                      {(["dots", "grid", "plain"] as CanvasBackgroundStyle[]).map((bg) => (
                        <button
                          key={bg}
                          type="button"
                          aria-pressed={settings.canvasBackground === bg}
                          className={`rs-segmented-btn${
                            settings.canvasBackground === bg ? " is-active-lime" : ""
                          }`}
                          onClick={() => updateWithBadge({ canvasBackground: bg })}
                        >
                          {bg === "dots" ? "Dots" : bg === "grid" ? "Grid" : "Plain"}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Canvas Pattern Opacity */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-pattern-opacity" className="rs-set-row-title">
                        Canvas pattern opacity
                      </label>
                      <span className="rs-set-row-desc">
                        Fade dots or grid lines behind the workflow graph.
                      </span>
                    </div>
                    <div className="rs-set-slider-wrap">
                      <input
                        id="set-pattern-opacity"
                        type="range"
                        min={20}
                        max={100}
                        step={5}
                        disabled={settings.canvasBackground === "plain"}
                        className="rs-set-slider"
                        value={settings.canvasPatternOpacity}
                        onChange={(e) =>
                          updateWithBadge({ canvasPatternOpacity: Number(e.target.value) })
                        }
                      />
                      <span className="rs-set-slider-val">{settings.canvasPatternOpacity}%</span>
                    </div>
                  </div>

                  {/* Reduced Motion */}
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-reduced-motion" className="rs-set-row-title">
                        Reduced motion
                      </label>
                      <span className="rs-set-row-desc">
                        Disables pulse animations and transitions across the studio.
                      </span>
                    </div>
                    <ToggleSwitch
                      id="set-reduced-motion"
                      checked={settings.reducedMotion}
                      label="Reduced motion"
                      onChange={(next) => updateWithBadge({ reducedMotion: next })}
                    />
                  </div>
                </div>
              </section>
            )}

            {activeSection === "execution" && (
              <section aria-labelledby="set-exec-h">
                <header className="rs-set-section-header">
                  <h1 id="set-exec-h" className="rs-set-title">
                    Execution &amp; Cache
                  </h1>
                  <p className="rs-set-subtitle">
                    Control default caching behavior and trace inspection during runs.
                  </p>
                </header>

                <div className="rs-set-card">
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-cache" className="rs-set-row-title">
                        Enable node output caching
                      </label>
                      <span className="rs-set-row-desc">
                        Reuse unchanged node outputs across consecutive runs.
                      </span>
                    </div>
                    <ToggleSwitch
                      id="set-cache"
                      checked={settings.enableNodeCaching}
                      label="Enable node output caching"
                      onChange={(next) => updateWithBadge({ enableNodeCaching: next })}
                    />
                  </div>

                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-auto-trace" className="rs-set-row-title">
                        Auto-open Trace on Run
                      </label>
                      <span className="rs-set-row-desc">
                        Automatically fold the palette and expand the Trace panel when a run starts.
                      </span>
                    </div>
                    <ToggleSwitch
                      id="set-auto-trace"
                      checked={settings.autoOpenTraceOnRun}
                      label="Auto-open Trace on Run"
                      onChange={(next) => updateWithBadge({ autoOpenTraceOnRun: next })}
                    />
                  </div>
                </div>
              </section>
            )}

            {activeSection === "storage" && (
              <section aria-labelledby="set-storage-h">
                <header className="rs-set-section-header">
                  <h1 id="set-storage-h" className="rs-set-title">
                    Storage &amp; Privacy
                  </h1>
                  <p className="rs-set-subtitle">
                    All workflows, vector database indices, and execution traces remain strictly on
                    your machine.
                  </p>
                </header>

                <VectorStorageManager
                  isRunning={isRunning}
                  onIndicesChanged={onIndicesChanged}
                />

                <div className="rs-set-card">
                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <label htmlFor="set-keep-runs" className="rs-set-row-title">
                        Default keep latest runs
                      </label>
                      <span className="rs-set-row-desc">
                        Default retention count when cleaning historical run traces.
                      </span>
                    </div>
                    <input
                      id="set-keep-runs"
                      type="number"
                      min={0}
                      max={500}
                      className="rs-purge-input rs-set-number-input"
                      value={settings.defaultKeepLatestRuns}
                      onChange={(e) => {
                        const val = Number.parseInt(e.target.value, 10);
                        updateWithBadge({
                          defaultKeepLatestRuns: Number.isNaN(val)
                            ? 0
                            : Math.max(0, Math.min(500, val)),
                        });
                      }}
                    />
                  </div>

                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Clean historical runs</span>
                      <span className="rs-set-row-desc">
                        Preview how many old runs and trace records can be reclaimed before
                        deleting.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                      onClick={() => setPurgeOpen((v) => !v)}
                    >
                      {purgeOpen ? "Hide purge tool" : "Open purge tool"}
                    </button>
                  </div>

                  {purgeOpen && (
                    <div className="rs-set-purge-wrap">
                      <PurgeRunsDrawer
                        open
                        isRunning={isRunning}
                        inputId="rs-settings-purge-keep"
                      />
                    </div>
                  )}

                  <div className="rs-set-row">
                    <div className="rs-set-row-copy">
                      <span className="rs-set-row-title">Compact database</span>
                      <span className="rs-set-row-desc">
                        Truncates the WAL log and runs SQLite VACUUM to reclaim freed disk space
                        after purging runs.
                      </span>
                      {compactNotice && (
                        <span
                          role={compactNotice.kind === "error" ? "alert" : "status"}
                          className={`rs-set-compact-note ${
                            compactNotice.kind === "error" ? "is-error" : "is-ok"
                          }`}
                        >
                          {compactNotice.text}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                      disabled={compactBusy || isRunning}
                      onClick={() => {
                        setCompactBusy(true);
                        setCompactNotice(null);
                        void compactDatabase()
                          .then((res) => {
                            const fmtBytes = (b: number) =>
                              b < 50 * 1024
                                ? `${Math.round(b / 1024)} KiB`
                                : `${(b / 1048576).toFixed(1)} MiB`;
                            setCompactNotice({
                              kind: "ok",
                              text: `Reclaimed ${fmtBytes(res.reclaimed_bytes)} (now ${fmtBytes(
                                res.after_bytes
                              )}).`,
                            });
                          })
                          .catch((err) => {
                            setCompactNotice({
                              kind: "error",
                              text: err instanceof Error ? err.message : "Compaction failed.",
                            });
                          })
                          .finally(() => setCompactBusy(false));
                      }}
                    >
                      {compactBusy ? "Compacting..." : "Compact DB"}
                    </button>
                  </div>
                </div>
              </section>
            )}

            {activeSection === "shortcuts" && (
              <section aria-labelledby="set-shortcuts-h">
                <header className="rs-set-section-header">
                  <h1 id="set-shortcuts-h" className="rs-set-title">
                    Keyboard Shortcuts
                  </h1>
                  <p className="rs-set-subtitle">
                    Quick reference for navigating and editing across Ragshell.
                  </p>
                </header>

                <div className="rs-set-card">
                  {SHORTCUTS.map((sc) => (
                    <div key={sc.keys} className="rs-set-row">
                      <span className="rs-set-row-title">{sc.action}</span>
                      <kbd className="rs-set-kbd">{sc.keys}</kbd>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {activeSection === "about" && (
              <section aria-labelledby="set-about-h">
                <header className="rs-set-section-header">
                  <h1 id="set-about-h" className="rs-set-title">
                    About &amp; Engine
                  </h1>
                  <p className="rs-set-subtitle">
                    Local-first Visual RAG Pipeline Builder &amp; Debugger.
                  </p>
                </header>

                <div className="rs-set-card">
                  <div className="rs-set-row">
                    <span className="rs-set-row-title">Application</span>
                    <code className="rs-chat-run-id">ragshell-desktop v0.1.0</code>
                  </div>
                  <div className="rs-set-row">
                    <span className="rs-set-row-title">Engine status</span>
                    <span
                      className={`rs-theme-badge ${
                        engineStatus === "error"
                          ? "rs-theme-badge-error"
                          : engineStatus === "connecting"
                          ? "rs-theme-badge-warning"
                          : "rs-theme-badge-success"
                      }`}
                    >
                      {engineStatus}
                    </span>
                  </div>
                  {engineError && (
                    <div className="rs-set-row">
                      <span className="rs-set-row-title">Engine error</span>
                      <code className="rs-set-error-code">{engineError}</code>
                    </div>
                  )}
                  <div className="rs-set-row">
                    <span className="rs-set-row-title">Configured provider profiles</span>
                    <span className="rs-set-mono-val">
                      {readyProviderCount} / {providerProfiles.length} ready
                    </span>
                  </div>
                  <div className="rs-set-row">
                    <span className="rs-set-row-title">Workspace .env</span>
                    <code className="rs-chat-run-id">{envFile || "Not detected"}</code>
                  </div>
                </div>
              </section>
            )}
          </div>
        </main>
      </div>
    </div>
  );
};
