import React, { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type {
  ProviderCatalogEntry,
  ProviderProfileRecord,
} from "../types";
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
import { useAccessibleModal } from "../utils/useAccessibleModal";

interface ProviderSettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  catalog: ProviderCatalogEntry[];
  profiles: ProviderProfileRecord[];
  envFile: string | null;
  onCatalogUpdated: () => Promise<void>;
  selectedProfileId?: string;
  onSelectProfileId?: (profileId: string) => void;
}

export const ProviderSettingsModal: React.FC<ProviderSettingsModalProps> = ({
  isOpen,
  onClose,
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
  const dialogRef = useAccessibleModal(isOpen, onClose);

  useEffect(() => {
    if (!isOpen) return;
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
  }, [isOpen]);

  const activeProfile =
    !creatingCustom ? profiles.find((p) => p.id === selectedId) ?? profiles[0] ?? null : null;

  useEffect(() => {
    if (!isOpen) return;
    setDiscoveredModels([]);
    setStatusMessage(null);
    setApiKeyInput("");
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
  }, [isOpen, selectedId, creatingCustom, activeProfile?.id]);

  if (!isOpen) return null;

  const activeSpec =
    catalog.find((c) => c.id === (creatingCustom ? providerType : activeProfile?.provider)) ??
    catalog[0];
  const showDirectBaseUrl = isDirectBaseUrlProvider(activeSpec);

  const baseUrlField = (
    <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
      <label style={{ fontSize: "12px", color: "var(--text-secondary)", fontWeight: 500 }}>
        Endpoint Base URL{" "}
        <span style={{ color: "var(--text-muted)", fontSize: "11px" }}>
          {showDirectBaseUrl ? "(local / custom endpoint)" : "(optional proxy / gateway override)"}
        </span>
      </label>
      <input
        type="text"
        placeholder={activeSpec?.default_base_url || "Provider default endpoint"}
        value={baseUrl}
        onChange={(e) => setBaseUrl(e.target.value)}
        style={{
          backgroundColor: "var(--bg-primary)",
          border: "1px solid var(--border-subtle)",
          borderRadius: "6px",
          padding: "7px 10px",
          color: "var(--text-primary)",
          fontSize: "13px",
        }}
      />
    </div>
  );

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
        setDiscoveredModels([]);
        setStatusMessage({
          type: "error",
          text: res.message || "Connection check failed.",
        });
      }
    } catch (err) {
      setDiscoveredModels([]);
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
        setDiscoveredModels([]);
        setStatusMessage({
          type: "error",
          text: res.error || "No live models returned from endpoint.",
        });
      }
    } catch (err) {
      setDiscoveredModels([]);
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

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        backgroundColor: "rgba(2, 6, 23, 0.72)",
        backdropFilter: "blur(4px)",
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px",
      }}
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="providers-modal-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(860px, 100%)",
          maxHeight: "86vh",
          backgroundColor: "var(--surface-elevated)",
          border: "1px solid var(--border-subtle)",
          borderRadius: "12px",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          color: "var(--text-primary)",
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.55)",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "14px 18px",
            backgroundColor: "var(--bg-primary)",
            borderBottom: "1px solid var(--border-subtle)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <KeyRound size={18} color="var(--accent-primary)" aria-hidden="true" />
            <div>
              <h2
                id="providers-modal-title"
                style={{ margin: 0, fontWeight: 700, fontSize: "15px" }}
              >
                Hybrid Providers & API Keys
              </h2>
              <div style={{ fontSize: "11px", color: "var(--text-secondary)" }}>
                Mix Local Ollama & Cloud providers (Gemini, Groq, OpenAI, Anthropic, OpenRouter) via OS Keychain or .env
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <button
              type="button"
              onClick={handleImportEnv}
              disabled={isReloadingEnv}
              title="Select a .env file to load allowlisted provider keys into memory"
              style={{
                display: "flex",
                alignItems: "center",
                gap: "5px",
                padding: "5px 10px",
                backgroundColor: "var(--border-subtle)",
                color: "var(--text-primary)",
                border: "1px solid color-mix(in srgb, var(--text-secondary) 55%, var(--border-subtle))",
                borderRadius: "6px",
                fontSize: "11px",
                fontWeight: 600,
                cursor: isReloadingEnv ? "wait" : "pointer",
              }}
            >
              <Upload size={12} />
              Import .env
            </button>
            <button
              type="button"
              onClick={handleReloadEnv}
              disabled={isReloadingEnv}
              title="Reload keys from project-root or currently loaded .env file"
              style={{
                display: "flex",
                alignItems: "center",
                gap: "5px",
                padding: "5px 10px",
                backgroundColor: "var(--border-subtle)",
                color: "var(--text-primary)",
                border: "1px solid color-mix(in srgb, var(--text-secondary) 55%, var(--border-subtle))",
                borderRadius: "6px",
                fontSize: "11px",
                fontWeight: 600,
                cursor: isReloadingEnv ? "wait" : "pointer",
              }}
            >
              <RefreshCw size={12} />
              Reload .env
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close provider settings dialog"
              style={{
                background: "none",
                border: "none",
                color: "var(--text-secondary)",
                cursor: "pointer",
                padding: "6px",
                borderRadius: "6px",
                display: "flex",
              }}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Body: Profiles Sidebar + Detail Form */}
        <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
          {/* Sidebar */}
          <div
            style={{
              width: "255px",
              backgroundColor: "var(--bg-primary)",
              borderRight: "1px solid var(--border-subtle)",
              padding: "12px",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
              overflowY: "auto",
            }}
          >
            <div
              style={{
                fontSize: "10px",
                color: "var(--text-secondary)",
                padding: "6px 8px",
                backgroundColor: "var(--surface-elevated)",
                borderRadius: "6px",
                border: "1px solid var(--border-subtle)",
                lineHeight: 1.4,
              }}
            >
              <div>
                <strong>.env:</strong>{" "}
                {envFile ? envFile : "Not detected (copy .env.example to .env)"}
              </div>
              <div>
                <strong>OS Keychain:</strong>{" "}
                {keychainCorruptedError ? (
                  <span style={{ color: "var(--status-error)" }}>
                    Store corrupted (failed closed — restore backup or re-save keys)
                  </span>
                ) : keychainReady ? (
                  keychainWeakFallback ? (
                    <span style={{ color: "var(--status-warning)" }}>
                      Weak fallback ({keychainBackend || "basic_text"} — unlock Secret Service keyring; avoid storing keys)
                    </span>
                  ) : (
                    `Active (${keychainBackend || "safeStorage"})`
                  )
                ) : keychainNeedsRestart ? (
                  "Restart app (npm start)"
                ) : (
                  "Unavailable"
                )}
              </div>
            </div>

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
                  style={{
                    textAlign: "left",
                    padding: "9px 10px",
                    borderRadius: "7px",
                    border: isSelected ? "1px solid var(--accent-primary)" : "1px solid var(--border-subtle)",
                    backgroundColor: isSelected ? "rgba(56, 189, 248, 0.12)" : "var(--surface-elevated)",
                    color: "var(--text-primary)",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" }}>
                    <span style={{ fontSize: "12px", fontWeight: 600 }}>
                      {spec?.label || prof.provider}
                    </span>
                    <span
                      style={{
                        fontSize: "10px",
                        padding: "1px 6px",
                        borderRadius: "4px",
                        backgroundColor: badge.bg,
                        color: badge.color,
                        fontWeight: 600,
                      }}
                    >
                      {badge.label}
                    </span>
                  </div>
                  <div style={{ fontSize: "10px", color: "var(--text-secondary)", fontFamily: "monospace" }}>
                    {prof.id}
                  </div>
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setCreatingCustom(true)}
              style={{
                marginTop: "4px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "6px",
                padding: "8px 10px",
                borderRadius: "7px",
                border: creatingCustom ? "1px solid var(--accent-primary)" : "1px dashed color-mix(in srgb, var(--text-secondary) 55%, var(--border-subtle))",
                backgroundColor: creatingCustom ? "rgba(56, 189, 248, 0.12)" : "transparent",
                color: "var(--accent-primary)",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <Plus size={14} />
              Add Custom Endpoint
            </button>
          </div>

          {/* Editor */}
          <div
            style={{
              flex: 1,
              padding: "18px 20px",
              overflowY: "auto",
              display: "flex",
              flexDirection: "column",
              gap: "14px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
              <div>
                <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700 }}>
                  {creatingCustom
                    ? "New Custom Provider Profile"
                    : activeSpec?.label || activeProfile?.id}
                </h3>
                {activeSpec && (
                  <div style={{ fontSize: "12px", color: "var(--text-secondary)", marginTop: "4px" }}>
                    <span>
                      LLM: {activeSpec.supports_chat ? "Supported" : "No"} • Embeddings:{" "}
                      {activeSpec.supports_embeddings ? "Supported" : "Chat Only"}
                    </span>
                    {activeSpec.env_var && (
                      <span>
                        {" "}
                        • .env key: <code>{activeSpec.env_var}</code>
                      </span>
                    )}
                  </div>
                )}
              </div>

              {!creatingCustom && activeProfile && !activeProfile.builtin && (
                <button
                  type="button"
                  onClick={handleDeleteCustomProfile}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "5px",
                    padding: "5px 10px",
                    backgroundColor: "rgba(239, 68, 68, 0.14)",
                    border: "1px solid rgba(239, 68, 68, 0.4)",
                    borderRadius: "6px",
                    color: "var(--status-error)",
                    fontSize: "11px",
                    cursor: "pointer",
                  }}
                >
                  <Trash2 size={12} />
                  Delete Profile
                </button>
              )}
            </div>

            {activeSpec?.embedding_note && (
              <div
                style={{
                  padding: "8px 10px",
                  backgroundColor: "rgba(245, 158, 11, 0.12)",
                  border: "1px solid rgba(245, 158, 11, 0.35)",
                  borderRadius: "6px",
                  fontSize: "12px",
                  color: "var(--status-warning)",
                }}
              >
                {activeSpec.embedding_note}
              </div>
            )}

            {creatingCustom && (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                  <label style={{ fontSize: "12px", color: "var(--text-secondary)", fontWeight: 500 }}>
                    Profile ID
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. lmstudio_local"
                    value={customId}
                    onChange={(e) => setCustomId(e.target.value)}
                    style={{
                      backgroundColor: "var(--bg-primary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "6px",
                      padding: "7px 10px",
                      color: "var(--text-primary)",
                      fontSize: "13px",
                    }}
                  />
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                  <label style={{ fontSize: "12px", color: "var(--text-secondary)", fontWeight: 500 }}>
                    Provider Adapter
                  </label>
                  <select
                    value={providerType}
                    onChange={(e) => {
                      const next = e.target.value;
                      setProviderType(next);
                      const spec = catalog.find((c) => c.id === next);
                      setBaseUrl(spec?.default_base_url || "");
                      setShowAdvancedBaseUrl(false);
                    }}
                    style={{
                      backgroundColor: "var(--bg-primary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "6px",
                      padding: "7px 10px",
                      color: "var(--text-primary)",
                      fontSize: "13px",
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
              <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                <label
                  style={{
                    fontSize: "12px",
                    color: "var(--text-secondary)",
                    fontWeight: 500,
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <ShieldCheck size={13} color="var(--accent-primary)" />
                  API Key (stored encrypted in OS Keychain; never saved in SQLite)
                </label>
                <div style={{ display: "flex", gap: "8px" }}>
                  <input
                    type="password"
                    autoComplete="off"
                    placeholder={
                      activeProfile?.key_source === "keychain"
                        ? "Saved in Keychain (enter new value to replace)"
                        : activeProfile?.key_source === "env"
                        ? "Loaded from .env / shell (optional Keychain override)"
                        : `Enter ${activeSpec?.env_var || "API key"}`
                    }
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    style={{
                      flex: 1,
                      backgroundColor: "var(--bg-primary)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "6px",
                      padding: "7px 10px",
                      color: "var(--text-primary)",
                      fontSize: "13px",
                    }}
                  />
                  {activeProfile?.key_source === "keychain" && (
                    <button
                      type="button"
                      onClick={handleClearKey}
                      disabled={isSaving}
                      style={{
                        padding: "7px 10px",
                        backgroundColor: "var(--border-subtle)",
                        color: "var(--status-error)",
                        border: "1px solid color-mix(in srgb, var(--text-secondary) 55%, var(--border-subtle))",
                        borderRadius: "6px",
                        fontSize: "12px",
                        cursor: "pointer",
                      }}
                    >
                      Clear Key
                    </button>
                  )}
                </div>
              </div>
            )}

            {!showDirectBaseUrl && (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                <button
                  type="button"
                  aria-expanded={showAdvancedBaseUrl}
                  onClick={() => setShowAdvancedBaseUrl((prev) => !prev)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    alignSelf: "flex-start",
                    background: "none",
                    border: "none",
                    padding: "2px 0",
                    color: baseUrl.trim() ? "var(--accent-primary)" : "var(--text-secondary)",
                    fontSize: "12px",
                    fontWeight: 500,
                    cursor: "pointer",
                  }}
                >
                  {showAdvancedBaseUrl ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  Advanced: Custom Proxy / Base URL
                  {baseUrl.trim() && !showAdvancedBaseUrl ? " (override set)" : ""}
                </button>
                {showAdvancedBaseUrl && baseUrlField}
              </div>
            )}

            {/* Action buttons */}
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", paddingTop: "2px" }}>
              <button
                type="button"
                onClick={handleSave}
                disabled={isSaving}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "7px 14px",
                  backgroundColor: "var(--accent-primary)",
                  color: "var(--on-accent)",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: isSaving ? "wait" : "pointer",
                }}
              >
                <CheckCircle2 size={14} />
                {isSaving ? "Saving..." : "Save Profile & Key"}
              </button>

              <button
                type="button"
                onClick={handleTest}
                disabled={isTesting}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "7px 12px",
                  backgroundColor: "var(--border-subtle)",
                  color: "var(--text-primary)",
                  border: "1px solid color-mix(in srgb, var(--text-secondary) 55%, var(--border-subtle))",
                  borderRadius: "6px",
                  fontSize: "12px",
                  fontWeight: 500,
                  cursor: isTesting ? "wait" : "pointer",
                }}
              >
                {isTesting ? "Testing..." : "Test Connection"}
              </button>

              {!creatingCustom && activeProfile && (
                <button
                  type="button"
                  onClick={handleDiscover}
                  disabled={isDiscovering}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    padding: "7px 12px",
                    backgroundColor: "var(--border-subtle)",
                    color: "var(--text-primary)",
                    border: "1px solid color-mix(in srgb, var(--text-secondary) 55%, var(--border-subtle))",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: 500,
                    cursor: isDiscovering ? "wait" : "pointer",
                  }}
                >
                  <Cpu size={14} />
                  {isDiscovering ? "Discovering..." : "Discover Models"}
                </button>
              )}
            </div>

            {statusMessage && (
              <div
                style={{
                  padding: "8px 12px",
                  borderRadius: "6px",
                  fontSize: "12px",
                  backgroundColor:
                    statusMessage.type === "ok"
                      ? "rgba(16, 185, 129, 0.14)"
                      : statusMessage.type === "error"
                      ? "rgba(239, 68, 68, 0.14)"
                      : "rgba(56, 189, 248, 0.14)",
                  border:
                    statusMessage.type === "ok"
                      ? "1px solid rgba(16, 185, 129, 0.4)"
                      : statusMessage.type === "error"
                      ? "1px solid rgba(239, 68, 68, 0.4)"
                      : "1px solid rgba(56, 189, 248, 0.4)",
                  color:
                    statusMessage.type === "ok"
                      ? "var(--status-success)"
                      : statusMessage.type === "error"
                      ? "var(--status-error)"
                      : "var(--accent-secondary)",
                }}
              >
                {statusMessage.text}
              </div>
            )}

            {/* Live discovered models (only shown after Test Connection / Discover Models) */}
            {discoveredModels.length > 0 && (
              <div
                style={{
                  marginTop: "4px",
                  padding: "10px 12px",
                  backgroundColor: "var(--bg-primary)",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: "8px",
                  fontSize: "11px",
                  color: "var(--text-secondary)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                }}
              >
                <div>
                  <strong>Discovered Live Models ({discoveredModels.length}):</strong>
                  <div
                    style={{
                      marginTop: "6px",
                      maxHeight: "140px",
                      overflowY: "auto",
                      display: "flex",
                      flexWrap: "wrap",
                      gap: "5px",
                    }}
                  >
                    {discoveredModels.map((modelId) => (
                      <span
                        key={modelId}
                        style={{
                          padding: "2px 7px",
                          backgroundColor: "var(--surface-elevated)",
                          border: "1px solid var(--border-subtle)",
                          borderRadius: "4px",
                          fontFamily: "monospace",
                          fontSize: "11px",
                        }}
                      >
                        {modelId}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
