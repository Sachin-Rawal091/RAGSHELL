import React, { useEffect, useRef, useState } from "react";
import {
  NodeManifest,
  ProviderCatalogEntry,
  ProviderModelsResponse,
  ProviderProfileRecord,
} from "../types";
import { authorizeTypedLocalPath, selectLocalPath } from "../api";
import {
  extractSchemaFilters,
  resolvePropertySchema,
} from "../utils/ingestionSource";
import { SchemaBasicInput } from "./SchemaPrimitives";
import { getChunkerUnitLabel, getChunkerValidationErrors } from "../utils/chunkerUiUtils";
import {
  formatKeySourceBadge,
  getMatchingDimensionForModel,
  getProviderModelsForSchemaFormat,
  isEmbeddingIncompatibleProfile,
  resolveSyncedConfigForProfileChange,
} from "../utils/providerHelpers";
import {
  AlertTriangle,
  FileSearch,
  FolderOpen,
  KeyRound,
  RefreshCw,
  Sliders,
  Trash2,
  X,
} from "lucide-react";

interface ConfigPanelProps {
  nodeId: string | null;
  manifest: NodeManifest | null;
  config: Record<string, any>;
  onConfigChange: (nodeId: string, updatedConfig: Record<string, any>) => void;
  onDeleteNode?: (nodeId: string) => void;
  onClose: () => void;
  providerCatalog?: ProviderCatalogEntry[];
  providerProfiles?: ProviderProfileRecord[];
  discoveredModelsByProfile?: Record<string, ProviderModelsResponse>;
  loadingModelsProfileId?: string | null;
  onLoadProfileModels?: (profileId: string, forceRefresh?: boolean) => void;
  onOpenProviders?: () => void;
}

export const ConfigPanel: React.FC<ConfigPanelProps> = React.memo(({
  nodeId,
  manifest,
  config,
  onConfigChange,
  onDeleteNode,
  onClose,
  providerCatalog = [],
  providerProfiles = [],
  discoveredModelsByProfile = {},
  loadingModelsProfileId = null,
  onLoadProfileModels,
  onOpenProviders,
}) => {
  const [browsingField, setBrowsingField] = useState<string | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const autoSyncedRef = useRef<{ nodeId: string; profileId: string; model: string } | null>(null);

  useEffect(() => {
    setBrowseError(null);
    setBrowsingField(null);
    autoSyncedRef.current = null;
  }, [nodeId]);

  const activeProfileId =
    typeof config.provider_profile === "string" ? config.provider_profile : undefined;
  const activeDiscovered =
    activeProfileId && activeProfileId !== "auto"
      ? discoveredModelsByProfile[activeProfileId] ?? null
      : null;

  useEffect(() => {
    if (!nodeId || !activeProfileId || activeProfileId === "auto" || !onLoadProfileModels) {
      return;
    }
    onLoadProfileModels(activeProfileId);
  }, [nodeId, activeProfileId, onLoadProfileModels]);

  useEffect(() => {
    if (!nodeId || !manifest || !activeProfileId || activeProfileId === "auto" || !activeDiscovered) {
      return;
    }
    if (activeDiscovered.source !== "live") return;
    const pendingSync = autoSyncedRef.current;
    if (
      !pendingSync ||
      pendingSync.nodeId !== nodeId ||
      pendingSync.profileId !== activeProfileId
    ) {
      return;
    }

    const schemaProps: Record<string, unknown> = manifest.config_schema?.properties || {};
    let modelKey: string | null = null;
    let modelFormat: "llm_model" | "embedding_model" | null = null;
    for (const [k, raw] of Object.entries(schemaProps)) {
      const s = resolvePropertySchema(raw);
      if (s.format === "llm_model" || s.format === "embedding_model") {
        modelKey = k;
        modelFormat = s.format;
        break;
      }
    }
    if (!modelKey || !modelFormat || config[modelKey] !== pendingSync.model) return;

    const { options } = getProviderModelsForSchemaFormat(
      modelFormat,
      activeProfileId,
      providerProfiles,
      providerCatalog,
      activeDiscovered
    );
    if (options.length === 0 || options.some((opt) => opt.id === pendingSync.model)) {
      autoSyncedRef.current = null;
      return;
    }

    const activeProf = providerProfiles.find((p) => p.id === activeProfileId) ?? null;
    const activeSpec = activeProf
      ? providerCatalog.find((c) => c.id === activeProf.provider) ?? null
      : null;
    const preferredDefault =
      modelFormat === "llm_model" && activeSpec?.default_chat_model
        ? options.find((opt) => opt.id === activeSpec.default_chat_model)?.id ?? null
        : null;
    const firstLive =
      modelFormat === "llm_model" && activeSpec?.kind === "custom"
        ? options[0]?.id ?? null
        : preferredDefault ?? options[0]?.id ?? null;
    if (!firstLive) {
      autoSyncedRef.current = null;
      return;
    }
    const nextConfig: Record<string, unknown> = {
      ...config,
      [modelKey]: firstLive,
    };
    if (modelFormat === "embedding_model" && "dimension" in schemaProps) {
      const dim = getMatchingDimensionForModel(firstLive, providerCatalog, activeDiscovered);
      if (dim !== null) {
        nextConfig.dimension = dim;
      }
    }
    autoSyncedRef.current = null;
    onConfigChange(nodeId, nextConfig);
  }, [
    nodeId,
    manifest,
    activeProfileId,
    activeDiscovered,
    config,
    providerProfiles,
    providerCatalog,
    onConfigChange,
  ]);

  if (!nodeId || !manifest) return null;

  const schema = manifest.config_schema || {};
  const properties: Record<string, any> = schema.properties || {};

  const handleFieldChange = (key: string, value: any) => {
    onConfigChange(nodeId, {
      ...config,
      [key]: value,
    });
  };

  const handleBrowse = async (
    key: string,
    mode: "directory" | "file",
    currentVal: string,
    propSchema: Record<string, any>
  ) => {
    if (browsingField) return;
    setBrowsingField(key);
    setBrowseError(null);
    try {
      const filters = mode === "file" ? extractSchemaFilters(propSchema) : undefined;
      const picked = await selectLocalPath({
        mode,
        defaultPath: currentVal || undefined,
        title:
          mode === "directory"
            ? `Select directory for ${propSchema.title || key}`
            : `Select file for ${propSchema.title || key}`,
        filters,
      });
      if (picked !== null) {
        handleFieldChange(key, picked);
      }
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : String(err));
    } finally {
      setBrowsingField(null);
    }
  };

  return (
    <div
      style={{
        width: "300px",
        backgroundColor: "#1e293b",
        borderLeft: "1px solid #334155",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        userSelect: "none",
      }}
    >
      {/* Header */}
      <div
        style={{
          padding: "12px 16px",
          borderBottom: "1px solid #334155",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          backgroundColor: "#0f172a",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <Sliders size={16} color="#38bdf8" />
          <span style={{ fontWeight: 600, fontSize: "14px" }}>
            Config: {manifest.id.replace(/_/g, " ")}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
          {onDeleteNode && (
            <button
              type="button"
              onClick={() => onDeleteNode(nodeId)}
              title="Delete this component"
              aria-label="Delete component"
              style={{
                background: "none",
                border: "none",
                color: "#94a3b8",
                cursor: "pointer",
                padding: "4px",
                display: "flex",
                alignItems: "center",
                borderRadius: "4px",
                transition: "all 0.15s ease",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.color = "#ef4444";
                e.currentTarget.style.backgroundColor = "rgba(239, 68, 68, 0.15)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.color = "#94a3b8";
                e.currentTarget.style.backgroundColor = "transparent";
              }}
            >
              <Trash2 size={15} aria-hidden="true" />
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
            title="Close inspector"
            aria-label="Close inspector"
            style={{
              background: "none",
              border: "none",
              color: "#94a3b8",
              cursor: "pointer",
              padding: "4px",
              display: "flex",
              alignItems: "center",
              borderRadius: "4px",
            }}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Dynamic Form generated from JSON Schema (Hard Rule 10) */}
      <div style={{ flex: 1, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "16px" }}>
        {browseError && (
          <div
            style={{
              padding: "8px 10px",
              backgroundColor: "rgba(239, 68, 68, 0.12)",
              border: "1px solid rgba(239, 68, 68, 0.4)",
              borderRadius: "6px",
              color: "#fca5a5",
              fontSize: "11px",
            }}
          >
            Browse failed: {browseError}
          </div>
        )}

        {manifest.id === "query_transform" && (
          <div
            role="note"
            style={{
              padding: "8px 10px",
              backgroundColor: "rgba(56, 189, 248, 0.1)",
              border: "1px solid rgba(56, 189, 248, 0.3)",
              borderRadius: "6px",
              color: "#bae6fd",
              fontSize: "11px",
              lineHeight: 1.45,
            }}
          >
            Tip: Connect <strong>query transform</strong> into retrieval nodes (such as{" "}
            <strong>litellm embedder</strong>) while keeping <strong>query input</strong> wired
            directly to <strong>prompt template</strong> and <strong>reranker</strong>.
          </div>
        )}

        {(() => {
          const chunkerErrors = getChunkerValidationErrors(manifest.id, config);
          if (chunkerErrors.length === 0) return null;
          return (
            <div
              role="alert"
              style={{
                padding: "8px 10px",
                backgroundColor: "rgba(239, 68, 68, 0.12)",
                border: "1px solid rgba(239, 68, 68, 0.45)",
                borderRadius: "6px",
                color: "#fca5a5",
                fontSize: "11px",
                lineHeight: 1.45,
                display: "flex",
                flexDirection: "column",
                gap: "4px",
              }}
            >
              {chunkerErrors.map((err, i) => (
                <div key={i} style={{ display: "flex", alignItems: "flex-start", gap: "6px" }}>
                  <AlertTriangle
                    size={13}
                    style={{ flexShrink: 0, marginTop: "1px" }}
                    aria-hidden="true"
                  />
                  <span>{err}</span>
                </div>
              ))}
            </div>
          );
        })()}

        {Object.keys(properties).length === 0 ? (
          <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic" }}>
            No configuration parameters for this component.
          </div>
        ) : (
          (() => {
            const hasEmbeddingSchema =
              "dimension" in properties ||
              Object.values(properties).some(
                (p) => resolvePropertySchema(p, manifest.config_schema).format === "embedding_model"
              );
            const activeProfileId =
              typeof config.provider_profile === "string"
                ? config.provider_profile
                : undefined;
            return Object.entries(properties).map(([key, rawPropSchema]) => {
              const propSchema = resolvePropertySchema(rawPropSchema, manifest.config_schema);
              const currentVal = config[key] !== undefined ? config[key] : propSchema.default ?? "";
              const pathFormat =
                propSchema.format === "directory" || propSchema.format === "file"
                  ? (propSchema.format as "directory" | "file")
                  : null;
              const isProviderProfileFormat = propSchema.format === "provider_profile";
              const isCodePythonFormat = propSchema.format === "code_python";
              const modelFormat =
                propSchema.format === "llm_model" || propSchema.format === "embedding_model"
                  ? (propSchema.format as "llm_model" | "embedding_model")
                  : null;
              const fieldId = `cfg-${nodeId}-${key}`;

              const embeddingProfileWarning =
                isProviderProfileFormat && hasEmbeddingSchema
                ? isEmbeddingIncompatibleProfile(
                    String(currentVal || ""),
                    providerProfiles,
                    providerCatalog
                  )
                : null;

            const activeProfObj =
              isProviderProfileFormat && String(currentVal || "auto") !== "auto"
                ? providerProfiles.find((p) => p.id === String(currentVal)) ?? null
                : null;
            const suppressMissingKeyWarning =
              manifest.id === "query_transform" &&
              String(config.execution_mode || "auto").toLowerCase() === "heuristic";
            const missingKeyWarning =
              !suppressMissingKeyWarning && activeProfObj && !activeProfObj.has_api_key
                ? `No API key configured for ${activeProfObj.id}. Add a key in Providers or .env before running.`
                : null;
            const allowBlankModel = propSchema.default === "";

            const modelPresetInfo = modelFormat
              ? getProviderModelsForSchemaFormat(
                  modelFormat,
                  activeProfileId,
                  providerProfiles,
                  providerCatalog,
                  activeDiscovered
                )
              : null;

            const isSpecializedStringField =
              propSchema.type === "string" &&
              (Boolean(pathFormat) ||
                isProviderProfileFormat ||
                Boolean(modelFormat) ||
                isCodePythonFormat);

            const dynamicUnit = getChunkerUnitLabel(manifest.id, config, key);
            return (
              <div key={key} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <label htmlFor={fieldId} style={{ fontSize: "12px", fontWeight: 500, color: "#cbd5e1" }}>
                  {key}
                  {(propSchema.type || dynamicUnit) && (
                    <span style={{ fontSize: "10px", color: "#64748b", marginLeft: "6px" }}>
                      ({dynamicUnit || pathFormat || propSchema.type}
                      {propSchema.nullable ? "?" : ""})
                    </span>
                  )}
                </label>

                {propSchema.description && (
                  <span style={{ fontSize: "11px", color: "#94a3b8" }}>
                    {propSchema.description}
                  </span>
                )}

                {/* Schema-driven Provider Profile Selector */}
                {propSchema.type === "string" && isProviderProfileFormat && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                      <select
                        id={fieldId}
                        value={String(currentVal || "auto")}
                        onChange={(e) => {
                          const nextProfileId = e.target.value;
                          if (onLoadProfileModels && nextProfileId !== "auto") {
                            onLoadProfileModels(nextProfileId);
                          }
                          const { nextConfig, syncedModel } =
                            resolveSyncedConfigForProfileChange({
                              currentConfig: config,
                              providerKey: key,
                              newProfileId: nextProfileId,
                              properties,
                              profiles: providerProfiles,
                              catalog: providerCatalog,
                              discoveredModels:
                                nextProfileId !== "auto"
                                  ? discoveredModelsByProfile[nextProfileId] ?? null
                                  : null,
                            });
                          if (syncedModel && nextProfileId !== "auto") {
                            autoSyncedRef.current = {
                              nodeId,
                              profileId: nextProfileId,
                              model: syncedModel,
                            };
                          } else {
                            autoSyncedRef.current = null;
                          }
                          onConfigChange(nodeId, nextConfig);
                        }}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          backgroundColor: "#0f172a",
                          border: "1px solid #334155",
                          borderRadius: "6px",
                          padding: "6px 8px",
                          color: "#f8fafc",
                          fontSize: "12px",
                          outline: "none",
                        }}
                      >
                        <option value="auto">auto (infer from model prefix / .env)</option>
                        {providerProfiles.map((prof) => {
                          const spec = providerCatalog.find((c) => c.id === prof.provider);
                          const badge = formatKeySourceBadge(prof);
                          return (
                            <option key={prof.id} value={prof.id}>
                              {spec?.label || prof.provider} ({prof.id}) [{badge.label}]
                            </option>
                          );
                        })}
                      </select>
                      {onOpenProviders && (
                        <button
                          type="button"
                          onClick={onOpenProviders}
                          title="Configure Providers & API Keys"
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "4px",
                            padding: "6px 8px",
                            backgroundColor: "#334155",
                            color: "#e2e8f0",
                            border: "1px solid #475569",
                            borderRadius: "6px",
                            fontSize: "11px",
                            cursor: "pointer",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <KeyRound size={12} color="#38bdf8" />
                          Keys
                        </button>
                      )}
                    </div>
                    {embeddingProfileWarning && (
                      <div
                        style={{
                          padding: "6px 8px",
                          backgroundColor: "rgba(245, 158, 11, 0.14)",
                          border: "1px solid rgba(245, 158, 11, 0.35)",
                          borderRadius: "6px",
                          color: "#fde68a",
                          fontSize: "11px",
                        }}
                      >
                        {embeddingProfileWarning}
                      </div>
                    )}
                    {missingKeyWarning && (
                      <div
                        style={{
                          padding: "7px 8px",
                          backgroundColor: "rgba(245, 158, 11, 0.12)",
                          border: "1px solid rgba(245, 158, 11, 0.35)",
                          borderRadius: "6px",
                          color: "#fde68a",
                          fontSize: "11px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "6px",
                        }}
                      >
                        <span style={{ display: "flex", alignItems: "flex-start", gap: "6px" }}>
                          <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: "1px" }} aria-hidden="true" />
                          <span>{missingKeyWarning}</span>
                        </span>
                        {onOpenProviders && (
                          <button
                            type="button"
                            onClick={onOpenProviders}
                            style={{
                              alignSelf: "flex-start",
                              padding: "4px 8px",
                              backgroundColor: "#92400e",
                              color: "#fef3c7",
                              border: "1px solid #d97706",
                              borderRadius: "4px",
                              fontSize: "11px",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Open Providers & Keys
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Schema-driven LLM / Embedding Model Preset Picker + Custom Input */}
                {propSchema.type === "string" && modelFormat && modelPresetInfo && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    {modelPresetInfo.warning && (
                      <div
                        style={{
                          padding: "6px 8px",
                          backgroundColor: "rgba(245, 158, 11, 0.14)",
                          border: "1px solid rgba(245, 158, 11, 0.35)",
                          borderRadius: "6px",
                          color: "#fde68a",
                          fontSize: "11px",
                        }}
                      >
                        {modelPresetInfo.warning}
                      </div>
                    )}
                    {modelPresetInfo.options.length > 0 && (
                      <select
                        value={
                          modelPresetInfo.options.some((o) => o.id === String(currentVal ?? ""))
                            ? String(currentVal ?? "")
                            : ""
                        }
                        onChange={(e) => {
                          const picked = e.target.value;
                          if (!picked && !allowBlankModel) return;
                          autoSyncedRef.current = null;
                          if (modelFormat === "embedding_model" && "dimension" in properties) {
                            const matchedDim = getMatchingDimensionForModel(
                              picked,
                              providerCatalog,
                              activeDiscovered
                            );
                            if (matchedDim !== null) {
                              onConfigChange(nodeId, {
                                ...config,
                                [key]: picked,
                                dimension: matchedDim,
                              });
                              return;
                            }
                          }
                          handleFieldChange(key, picked);
                        }}
                        style={{
                          width: "100%",
                          backgroundColor: "#0f172a",
                          border: "1px solid #334155",
                          borderRadius: "6px",
                          padding: "6px 8px",
                          color: "#93c5fd",
                          fontSize: "12px",
                          outline: "none",
                        }}
                      >
                        <option value="">
                          {allowBlankModel
                            ? "-- Auto / Profile Default --"
                            : `-- Available models (${modelPresetInfo.options.length}) --`}
                        </option>
                        {modelPresetInfo.options.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    )}
                    <input
                      id={modelPresetInfo.options.length > 0 ? `${fieldId}-custom` : fieldId}
                      type="text"
                      placeholder={
                        allowBlankModel
                          ? "Blank = profile default (or heuristic in auto)"
                          : undefined
                      }
                      value={currentVal === null || currentVal === undefined ? "" : String(currentVal)}
                      onChange={(e) => {
                        autoSyncedRef.current = null;
                        handleFieldChange(key, e.target.value);
                      }}
                      style={{
                        backgroundColor: "#0f172a",
                        border: "1px solid #334155",
                        borderRadius: "6px",
                        padding: "6px 10px",
                        color: "#f8fafc",
                        fontSize: "12px",
                        fontFamily: "monospace",
                        outline: "none",
                      }}
                    />
                    {activeProfileId && activeProfileId !== "auto" && (
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "6px",
                          fontSize: "10px",
                          color: "#94a3b8",
                        }}
                      >
                        <span>
                          {loadingModelsProfileId === activeProfileId
                            ? `Fetching live models for ${activeProfileId}...`
                            : activeDiscovered?.source === "live"
                            ? `${modelPresetInfo.options.length} models (${activeDiscovered.chat_models?.length ?? 0} LLM / ${activeDiscovered.embedding_models?.length ?? 0} embed live)`
                            : `${modelPresetInfo.options.length} catalog models${
                                activeDiscovered?.error ? ` (${activeDiscovered.error})` : ""
                              }`}
                        </span>
                        {onLoadProfileModels && (
                          <button
                            type="button"
                            onClick={() => onLoadProfileModels(activeProfileId, true)}
                            disabled={loadingModelsProfileId === activeProfileId}
                            title="Refresh available models from provider"
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "3px",
                              background: "transparent",
                              border: "none",
                              color: "#38bdf8",
                              fontSize: "10px",
                              cursor:
                                loadingModelsProfileId === activeProfileId ? "wait" : "pointer",
                              padding: "1px 4px",
                            }}
                          >
                            <RefreshCw size={11} />
                            Refresh
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Schema-driven Path Picker (directory / file) */}
                {propSchema.type === "string" && pathFormat && (
                  <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                    <input
                      id={fieldId}
                      type="text"
                      value={String(currentVal ?? "")}
                      onChange={(e) => handleFieldChange(key, e.target.value)}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        backgroundColor: "#0f172a",
                        border: "1px solid #334155",
                        borderRadius: "6px",
                        padding: "6px 10px",
                        color: "#f8fafc",
                        fontSize: "12px",
                        outline: "none",
                      }}
                    />
                    <button
                      type="button"
                      disabled={browsingField !== null || !String(currentVal ?? "").trim()}
                      onClick={() => {
                        const raw = String(currentVal ?? "").trim();
                        if (!raw) return;
                        void authorizeTypedLocalPath(raw, pathFormat).then((res) => {
                          if (res.approved && res.pathCanon) {
                            handleFieldChange(key, res.pathCanon);
                          }
                        });
                      }}
                      title="Approve manually typed path via native dialog"
                      style={{
                        padding: "6px 8px",
                        backgroundColor: "#1e293b",
                        color: "#e2e8f0",
                        border: "1px solid #334155",
                        borderRadius: "6px",
                        fontSize: "11px",
                        fontWeight: 500,
                        cursor: String(currentVal ?? "").trim() ? "pointer" : "not-allowed",
                        whiteSpace: "nowrap",
                      }}
                    >
                      Allow
                    </button>
                    <button
                      type="button"
                      disabled={browsingField !== null}
                      onClick={() =>
                        handleBrowse(key, pathFormat, String(currentVal ?? ""), propSchema)
                      }
                      title={pathFormat === "directory" ? "Browse local folder" : "Browse local file"}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "4px",
                        padding: "6px 10px",
                        backgroundColor: "#2563eb",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: 500,
                        cursor: browsingField !== null ? "wait" : "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {pathFormat === "directory" ? (
                        <FolderOpen size={13} />
                      ) : (
                        <FileSearch size={13} />
                      )}
                      Browse
                    </button>
                  </div>
                )}

                {/* Schema-driven Python Code Editor (format === "code_python") */}
                {propSchema.type === "string" && isCodePythonFormat && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    <div
                      role="note"
                      style={{
                        padding: "6px 8px",
                        borderRadius: "6px",
                        backgroundColor: "rgba(180, 83, 9, 0.22)",
                        border: "1px solid rgba(245, 158, 11, 0.45)",
                        color: "#fde68a",
                        fontSize: "10px",
                        lineHeight: 1.4,
                      }}
                    >
                      Local-trust Python subprocess (host secrets and .env keys are scrubbed from child env via allowlist, not filesystem isolation — code runs with your OS user permissions).
                    </div>
                    <textarea
                      id={fieldId}
                      rows={10}
                      spellCheck={false}
                      value={String(currentVal ?? "")}
                      onChange={(e) => handleFieldChange(key, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.currentTarget.blur();
                          return;
                        }
                        if (e.key === "Tab") {
                          e.preventDefault();
                          const el = e.currentTarget;
                          const start = el.selectionStart;
                          const end = el.selectionEnd;
                          const val = String(currentVal ?? "");
                          const nextVal = val.slice(0, start) + "    " + val.slice(end);
                          handleFieldChange(key, nextVal);
                          requestAnimationFrame(() => {
                            el.selectionStart = el.selectionEnd = start + 4;
                          });
                        }
                      }}
                      style={{
                        backgroundColor: "#020617",
                        border: "1px solid #334155",
                        borderRadius: "6px",
                        padding: "8px",
                        color: "#e2e8f0",
                        fontSize: "12px",
                        fontFamily: "monospace",
                        lineHeight: 1.45,
                        outline: "none",
                        resize: "vertical",
                      }}
                    />
                  </div>
                )}

                {/* Shared JSON-Schema Basic Field Renderer (enums, booleans, numbers, arrays, objects, strings) */}
                {!isSpecializedStringField && (
                  <SchemaBasicInput
                    key={`${nodeId}-${key}`}
                    id={fieldId}
                    fieldKey={key}
                    propSchema={propSchema}
                    value={currentVal}
                    explicitValue={config[key]}
                    onChange={(nextVal) => handleFieldChange(key, nextVal)}
                  />
                )}
                {key === "tiktoken_encoding" &&
                  (manifest.id === "recursive_chunker" || manifest.id === "token_chunker") && (
                    <div
                      role="note"
                      style={{
                        padding: "5px 8px",
                        borderRadius: "4px",
                        backgroundColor: "rgba(56, 189, 248, 0.08)",
                        border: "1px solid rgba(56, 189, 248, 0.25)",
                        color: "#93c5fd",
                        fontSize: "10px",
                        lineHeight: 1.4,
                      }}
                    >
                      Affects chunk measurement only — independent of the embedding model&apos;s
                      own tokenizer.
                    </div>
                  )}
              </div>
            );
          });
          })()
        )}
      </div>

      {/* Bottom Remove Component Button */}
      {onDeleteNode && (
        <div
          style={{
            padding: "14px 16px",
            borderTop: "1px solid #334155",
            backgroundColor: "#0f172a",
          }}
        >
          <button
            onClick={() => onDeleteNode(nodeId)}
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "8px",
              padding: "9px 12px",
              backgroundColor: "rgba(239, 68, 68, 0.12)",
              border: "1px solid rgba(239, 68, 68, 0.35)",
              borderRadius: "6px",
              color: "#f87171",
              fontSize: "13px",
              fontWeight: 600,
              cursor: "pointer",
              transition: "all 0.15s ease",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = "rgba(239, 68, 68, 0.25)";
              e.currentTarget.style.borderColor = "#ef4444";
              e.currentTarget.style.color = "#ffffff";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = "rgba(239, 68, 68, 0.12)";
              e.currentTarget.style.borderColor = "rgba(239, 68, 68, 0.35)";
              e.currentTarget.style.color = "#f87171";
            }}
          >
            <Trash2 size={15} />
            Remove Component
          </button>
        </div>
      )}
    </div>
  );
});

ConfigPanel.displayName = "ConfigPanel";
