import React, { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import type { ProviderCatalogEntry, ProviderProfileRecord } from "../types";
import {
  deleteProviderSecret,
  discoverProviderModels,
  importEnvFile,
  isKeychainAvailable,
  reloadEnvFile,
  testProviderConnection,
} from "../api";
import {
  deleteProviderProfileAndSecret,
  saveProviderProfileAndSecret,
} from "../utils/providerSettingsActions";
import {
  formatKeySourceBadge,
  isDirectBaseUrlProvider,
} from "../utils/providerHelpers";

export interface ProvidersSettingsPanelProps {
  catalog: ProviderCatalogEntry[];
  profiles: ProviderProfileRecord[];
  envFile: string | null;
  onCatalogUpdated: () => Promise<void>;
  selectedProfileId?: string;
  onSelectProfileId?: (profileId: string) => void;
}

function getKeyBadgeClass(prof: ProviderProfileRecord): string {
  if (prof.key_source === "keychain" || prof.key_source === "env") {
    return "rs-theme-badge-success";
  }
  if (prof.key_source === "local") {
    return "rs-theme-badge-info";
  }
  return "rs-theme-badge-neutral";
}

export const ProvidersSettingsPanel: React.FC<ProvidersSettingsPanelProps> = ({
  catalog,
  profiles,
  envFile,
  onCatalogUpdated,
  selectedProfileId: controlledSelectedId,
  onSelectProfileId,
}) => {
  const [internalSelectedId, setInternalSelectedId] = useState<string>(
    controlledSelectedId ?? "ollama_local"
  );
  const selectedId = controlledSelectedId ?? internalSelectedId;
  const setSelectedId = useCallback(
    (nextId: string) => {
      setInternalSelectedId(nextId);
      onSelectProfileId?.(nextId);
    },
    [onSelectProfileId]
  );

  const [creatingCustom, setCreatingCustom] = useState(false);
  const [customId, setCustomId] = useState("");
  const [providerType, setProviderType] = useState("openai_compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showKeyText, setShowKeyText] = useState(false);
  const [keychainReady, setKeychainReady] = useState(false);
  const [keychainBackend, setKeychainBackend] = useState<string | null>(null);
  const [keychainWeakFallback, setKeychainWeakFallback] = useState(false);
  const [keychainCorruptedError, setKeychainCorruptedError] = useState<string | null>(null);
  const [keychainNeedsRestart, setKeychainNeedsRestart] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [isReloadingEnv, setIsReloadingEnv] = useState(false);
  const [showAdvancedBaseUrl, setShowAdvancedBaseUrl] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [statusMessage, setStatusMessage] = useState<{
    type: "ok" | "error" | "info";
    text: string;
  } | null>(null);

  useEffect(() => {
    isKeychainAvailable()
      .then((res) => {
        setKeychainReady(res.available);
        setKeychainBackend(res.backend ?? null);
        setKeychainWeakFallback(Boolean(res.isWeakFallback));
        setKeychainCorruptedError(res.corruptedError ?? null);
        setKeychainNeedsRestart(Boolean(res.needsRestart));
      })
      .catch(() => {
        setKeychainReady(false);
        setKeychainBackend(null);
        setKeychainWeakFallback(false);
        setKeychainCorruptedError(null);
        setKeychainNeedsRestart(false);
      });
  }, []);

  const activeProfile = !creatingCustom
    ? profiles.find((p) => p.id === selectedId) ?? profiles[0] ?? null
    : null;

  useEffect(() => {
    setDiscoveredModels([]);
    setStatusMessage(null);
    setApiKeyInput("");
    setShowKeyText(false);
    if (creatingCustom) {
      setProviderType("openai_compatible");
      const customSpec = catalog.find((c) => c.id === "openai_compatible");
      setBaseUrl(customSpec?.default_base_url || "http://127.0.0.1:1234/v1");
      setShowAdvancedBaseUrl(false);
      return;
    }
    if (activeProfile) {
      setSelectedId(activeProfile.id);
      setProviderType(activeProfile.provider);
      setBaseUrl(activeProfile.base_url || "");
      setShowAdvancedBaseUrl(Boolean((activeProfile.base_url || "").trim()));
    }
  }, [selectedId, creatingCustom, activeProfile?.id]);

  const activeSpec =
    catalog.find((c) => c.id === (creatingCustom ? providerType : activeProfile?.provider)) ??
    catalog[0];
  const showDirectBaseUrl = isDirectBaseUrlProvider(activeSpec);

  const handleSave = async () => {
    const profileId = creatingCustom ? customId.trim() : activeProfile?.id || "";
    if (!profileId || !/^[a-zA-Z0-9_-]{2,48}$/.test(profileId)) {
      setStatusMessage({
        type: "error",
        text: "Profile ID must be 2–48 letters, numbers, underscores, or hyphens.",
      });
      return;
    }
    const effectiveProvider = creatingCustom
      ? providerType
      : activeProfile?.provider || providerType;
    const isLocal = activeSpec?.kind === "local";
    const secretRef = isLocal ? null : activeProfile?.secret_ref || `provider_key:${profileId}`;

    setIsSaving(true);
    setStatusMessage(null);
    try {
      const { savedNewKey } = await saveProviderProfileAndSecret({
        profileId,
        provider: effectiveProvider,
        baseUrl: baseUrl.trim() || null,
        secretRef,
        isLocal,
        newApiKey: apiKeyInput,
        previousProfile: creatingCustom ? null : activeProfile,
      });
      if (savedNewKey) {
        setApiKeyInput("");
      }

      setCreatingCustom(false);
      setCustomId("");
      setSelectedId(profileId);
      await onCatalogUpdated();
      setStatusMessage({
        type: "ok",
        text: `Saved '${profileId}' (${savedNewKey ? "with encrypted keychain key" : "profile updated"}).`,
      });
    } catch (err) {
      setStatusMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleClearKey = async () => {
    if (!activeProfile) return;
    const secretRef = activeProfile.secret_ref || `provider_key:${activeProfile.id}`;
    setIsSaving(true);
    setStatusMessage(null);
    try {
      await deleteProviderSecret(secretRef);
      setApiKeyInput("");
      await onCatalogUpdated();
      setStatusMessage({
        type: "info",
        text: `Cleared saved keychain key for '${activeProfile.id}'. (.env keys, if set, still apply.)`,
      });
    } catch (err) {
      setStatusMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteCustomProfile = async () => {
    if (!activeProfile || activeProfile.builtin) return;
    setIsSaving(true);
    setStatusMessage(null);
    try {
      await deleteProviderProfileAndSecret(activeProfile);
      setSelectedId("ollama_local");
      await onCatalogUpdated();
      setStatusMessage({ type: "info", text: `Removed profile '${activeProfile.id}'.` });
    } catch (err) {
      setStatusMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleTest = async () => {
    if (!activeSpec) return;
    setIsTesting(true);
    setStatusMessage(null);
    setDiscoveredModels([]);
    try {
      const res = await testProviderConnection({
        provider: activeSpec.id,
        base_url: baseUrl.trim() || null,
        profile_id: creatingCustom ? null : activeProfile?.id || null,
        api_key: apiKeyInput.trim() || null,
      });
      if (res.status === "ok") {
        if (res.models && res.models.length > 0) {
          setDiscoveredModels(res.models.slice(0, 30));
        }
        setStatusMessage({
          type: "ok",
          text: res.message || "Provider reachable and authenticated.",
        });
      } else {
        setStatusMessage({
          type: "error",
          text: res.message || "Connection check failed.",
        });
      }
    } catch (err) {
      setStatusMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleDiscover = async () => {
    if (!activeProfile) return;
    setIsDiscovering(true);
    setStatusMessage(null);
    setDiscoveredModels([]);
    try {
      const res = await discoverProviderModels(activeProfile.id);
      if (res.models && res.models.length > 0) {
        setDiscoveredModels(res.models.slice(0, 30));
        setStatusMessage({
          type: "ok",
          text: `Discovered ${res.models.length} live models from ${activeProfile.id}.`,
        });
      } else {
        setStatusMessage({
          type: "error",
          text: res.error || "No live models returned from endpoint.",
        });
      }
    } catch (err) {
      setStatusMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsDiscovering(false);
    }
  };

  const handleReloadEnv = async () => {
    setIsReloadingEnv(true);
    setStatusMessage(null);
    try {
      const res = await reloadEnvFile();
      await onCatalogUpdated();
      setStatusMessage({
        type: res.env_file ? "ok" : "info",
        text: res.env_file
          ? `Reloaded .env from ${res.env_file}`
          : "No .env file found in workspace root (copy .env.example to .env if needed).",
      });
    } catch (err) {
      setStatusMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsReloadingEnv(false);
    }
  };

  const handleImportEnv = async () => {
    setIsReloadingEnv(true);
    setStatusMessage(null);
    try {
      const res = await importEnvFile();
      if (res.canceled) return;
      await onCatalogUpdated();
      setStatusMessage({
        type: res.env_file ? "ok" : "info",
        text: res.env_file
          ? `Loaded allowlisted keys from ${res.env_file}`
          : "No allowlisted keys loaded from selected file.",
      });
    } catch (err) {
      setStatusMessage({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsReloadingEnv(false);
    }
  };

  const baseUrlField = (
    <div className="rs-set-field">
      <label className="rs-set-field-label">
        Endpoint Base URL{" "}
        <span className="rs-set-field-hint">
          {showDirectBaseUrl ? "(local / custom endpoint)" : "(optional proxy / gateway override)"}
        </span>
      </label>
      <input
        type="text"
        className="rs-theme-input"
        placeholder={activeSpec?.default_base_url || "Provider default endpoint"}
        value={baseUrl}
        onChange={(e) => setBaseUrl(e.target.value)}
      />
    </div>
  );

  return (
    <div className="rs-prov-root">
      {/* OS Keychain & .env Banner */}
      <div
        className={`rs-prov-keychain-banner${
          keychainCorruptedError
            ? " is-error"
            : keychainWeakFallback
            ? " is-warning"
            : keychainReady
            ? " is-ok"
            : ""
        }`}
      >
        <div className="rs-prov-keychain-copy">
          <ShieldCheck size={16} aria-hidden="true" />
          <div>
            <div className="rs-prov-keychain-title">
              {keychainCorruptedError
                ? "OS Keychain store corrupted (failed closed)"
                : keychainReady
                ? keychainWeakFallback
                  ? `Weak keychain fallback (${keychainBackend || "basic_text"})`
                  : `OS Keychain active (${keychainBackend || "safeStorage"})`
                : keychainNeedsRestart
                ? "Restart app (npm start) to enable OS Keychain"
                : "OS Keychain unavailable"}
            </div>
            <div className="rs-prov-keychain-sub">
              {envFile
                ? `API keys stay encrypted locally and never enter workflow JSON · .env: ${envFile}`
                : "API keys are encrypted locally and never written to workflow JSON."}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
            disabled={isReloadingEnv}
            onClick={handleImportEnv}
            title="Select a .env file to load allowlisted provider keys into memory"
          >
            <Upload size={12} aria-hidden="true" />
            <span>Import .env</span>
          </button>
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
            disabled={isReloadingEnv}
            onClick={handleReloadEnv}
            title="Reload keys from project-root or currently loaded .env file"
          >
            <RefreshCw
              size={12}
              className={isReloadingEnv ? "ragshell-spin" : undefined}
              aria-hidden="true"
            />
            <span>Reload .env</span>
          </button>
        </div>
      </div>

      {/* Two-panel Profile List + Detail Form */}
      <div className="rs-prov-card">
        <div className="rs-prov-list">
          <div className="rs-prov-list-head">
            <span className="rs-set-section-eyebrow">Profiles</span>
            <button
              type="button"
              className="rs-prov-add-btn"
              onClick={() => setCreatingCustom(true)}
            >
              <Plus size={12} aria-hidden="true" />
              <span>Add Custom</span>
            </button>
          </div>

          <div className="rs-prov-list-items">
            {profiles.map((prof) => {
              const spec = catalog.find((c) => c.id === prof.provider);
              const badge = formatKeySourceBadge(prof);
              const isSelected = !creatingCustom && activeProfile?.id === prof.id;
              return (
                <button
                  key={prof.id}
                  type="button"
                  onClick={() => {
                    setCreatingCustom(false);
                    setSelectedId(prof.id);
                  }}
                  className={`rs-prov-row${isSelected ? " is-selected" : ""}`}
                >
                  <div className="rs-prov-row-top">
                    <span className="rs-prov-row-name">{spec?.label || prof.provider}</span>
                    <span className={`rs-theme-badge ${getKeyBadgeClass(prof)}`}>
                      {badge.label}
                    </span>
                  </div>
                  <code className="rs-prov-row-id">{prof.id}</code>
                </button>
              );
            })}
          </div>
        </div>

        <div className="rs-prov-editor">
          <div className="rs-prov-editor-head">
            <div className="rs-prov-editor-title-wrap">
              <div className="rs-prov-editor-title-row">
                <h3 className="rs-prov-editor-title">
                  {creatingCustom
                    ? "New Custom Provider Profile"
                    : activeSpec?.label || activeProfile?.id}
                </h3>
                {!creatingCustom && activeProfile && (
                  <code className="rs-chat-run-id">{activeProfile.id}</code>
                )}
              </div>
              {activeSpec && (
                <div className="rs-prov-editor-caps">
                  <span>
                    LLM: {activeSpec.supports_chat ? "Yes" : "No"} &middot; Embeddings:{" "}
                    {activeSpec.supports_embeddings ? "Yes" : "Chat Only"}
                  </span>
                  {activeSpec.env_var && (
                    <span>
                      {" "}
                      &middot; <code>{activeSpec.env_var}</code>
                    </span>
                  )}
                </div>
              )}
            </div>

            {!creatingCustom && activeProfile?.has_api_key && (
              <span className="rs-theme-badge rs-theme-badge-success">
                <CheckCircle2 size={11} aria-hidden="true" />
                {activeProfile.key_source === "keychain"
                  ? "Keychain verified"
                  : activeProfile.key_source === "env"
                  ? "Env active"
                  : "Local ready"}
              </span>
            )}

            {!creatingCustom && activeProfile && !activeProfile.builtin && (
              <button
                type="button"
                className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm rs-prov-delete-btn"
                onClick={handleDeleteCustomProfile}
              >
                <Trash2 size={12} aria-hidden="true" />
                <span>Delete</span>
              </button>
            )}
          </div>

          {activeSpec?.embedding_note && (
            <div className="rs-cfg-alert rs-cfg-alert-warning" role="note">
              <span>{activeSpec.embedding_note}</span>
            </div>
          )}

          {creatingCustom && (
            <div className="rs-prov-custom-grid">
              <div className="rs-set-field">
                <label className="rs-set-field-label">Profile ID</label>
                <input
                  type="text"
                  className="rs-theme-input"
                  placeholder="e.g. lmstudio_local"
                  value={customId}
                  onChange={(e) => setCustomId(e.target.value)}
                />
              </div>
              <div className="rs-set-field">
                <label className="rs-set-field-label">Provider Adapter</label>
                <select
                  className="rs-cfg-control"
                  value={providerType}
                  onChange={(e) => {
                    const next = e.target.value;
                    setProviderType(next);
                    const spec = catalog.find((c) => c.id === next);
                    setBaseUrl(spec?.default_base_url || "");
                    setShowAdvancedBaseUrl(false);
                  }}
                >
                  {catalog.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {showDirectBaseUrl && baseUrlField}

          {activeSpec?.kind !== "local" && (
            <div className="rs-set-field">
              <label className="rs-set-field-label">API Key</label>
              <div className="rs-prov-key-row">
                <div className="rs-prov-key-input-wrap">
                  <input
                    type={showKeyText ? "text" : "password"}
                    autoComplete="off"
                    className="rs-theme-input rs-prov-key-input"
                    placeholder={
                      activeProfile?.key_source === "keychain"
                        ? "Saved in Keychain (enter new value to replace)"
                        : activeProfile?.key_source === "env"
                        ? "Loaded from .env (optional override)"
                        : `Enter ${activeSpec?.env_var || "API key"}`
                    }
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="rs-prov-eye-btn"
                    aria-label={showKeyText ? "Hide API key" : "Show API key"}
                    onClick={() => setShowKeyText((v) => !v)}
                  >
                    {showKeyText ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>

                {activeProfile?.key_source === "keychain" && (
                  <button
                    type="button"
                    className="rs-theme-btn rs-theme-btn-outline rs-prov-delete-btn"
                    onClick={handleClearKey}
                    disabled={isSaving}
                  >
                    Delete key
                  </button>
                )}

                <button
                  type="button"
                  className="rs-theme-btn rs-theme-btn-primary"
                  onClick={handleSave}
                  disabled={isSaving}
                >
                  {isSaving ? "Saving..." : "Save key"}
                </button>
              </div>
            </div>
          )}

          {!showDirectBaseUrl && (
            <div className="rs-prov-advanced">
              <button
                type="button"
                className="rs-prov-advanced-toggle"
                aria-expanded={showAdvancedBaseUrl}
                onClick={() => setShowAdvancedBaseUrl((prev) => !prev)}
              >
                {showAdvancedBaseUrl ? (
                  <ChevronDown size={14} aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} aria-hidden="true" />
                )}
                <span>
                  Advanced Endpoint Base URL
                  {baseUrl.trim() && !showAdvancedBaseUrl ? " (override set)" : ""}
                </span>
              </button>
              {showAdvancedBaseUrl && baseUrlField}
            </div>
          )}

          <div className="rs-prov-actions">
            {activeSpec?.kind === "local" && (
              <button
                type="button"
                className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
                onClick={handleSave}
                disabled={isSaving}
              >
                <CheckCircle2 size={13} aria-hidden="true" />
                <span>{isSaving ? "Saving..." : "Save Profile"}</span>
              </button>
            )}

            <button
              type="button"
              className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
              onClick={handleTest}
              disabled={isTesting}
            >
              <CheckCircle2 size={13} aria-hidden="true" />
              <span>{isTesting ? "Testing..." : "Test Connection"}</span>
            </button>

            {!creatingCustom && activeProfile && (
              <button
                type="button"
                className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                onClick={handleDiscover}
                disabled={isDiscovering}
              >
                <Cpu size={13} aria-hidden="true" />
                <span>{isDiscovering ? "Discovering..." : "Discover Models"}</span>
              </button>
            )}
          </div>

          {statusMessage && (
            <div
              role={statusMessage.type === "error" ? "alert" : "status"}
              className={`rs-prov-status is-${statusMessage.type}`}
            >
              {statusMessage.text}
            </div>
          )}

          {discoveredModels.length > 0 && (
            <div className="rs-prov-models-well">
              <div className="rs-prov-models-head">
                <span>Live discovered models</span>
                <span className="rs-prov-models-count">{discoveredModels.length} shown</span>
              </div>
              <div className="rs-prov-models-chips">
                {discoveredModels.map((modelId) => (
                  <code key={modelId} className="rs-prov-model-chip">
                    {modelId}
                  </code>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
