import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  KnowledgeBaseRecord,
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
import { CollapsibleSection, SchemaBasicInput } from "./SchemaPrimitives";
import {
  groupSchemaProperties,
  isConfigSectionOpen,
  toggleConfigSectionOpen,
  type ConfigSectionId,
  type ConfigSectionOpenMap,
} from "../utils/configSectionUtils";
import { getChunkerUnitLabel, getChunkerValidationErrors } from "../utils/chunkerUiUtils";
import {
  findKnowledgeBaseForCollection,
  formatKnowledgeBaseOptionLabel,
  getKnowledgeBaseFieldWarning,
} from "../utils/knowledgeBaseUtils";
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
  Trash2,
} from "lucide-react";

interface ConfigPanelProps {
  nodeId: string | null;
  manifest: NodeManifest | null;
  config: Record<string, any>;
  onConfigChange: (nodeId: string, updatedConfig: Record<string, any>) => void;
  onDeleteNode?: (nodeId: string) => void;
  onClose: () => void;
  readOnly?: boolean;
  providerCatalog?: ProviderCatalogEntry[];
  providerProfiles?: ProviderProfileRecord[];
  discoveredModelsByProfile?: Record<string, ProviderModelsResponse>;
  loadingModelsProfileId?: string | null;
  onLoadProfileModels?: (profileId: string, forceRefresh?: boolean) => void;
  onOpenProviders?: () => void;
  knowledgeBases?: KnowledgeBaseRecord[];
}

export const ConfigPanel: React.FC<ConfigPanelProps> = React.memo(({
  nodeId,
  manifest,
  config,
  onConfigChange,
  onDeleteNode,
  readOnly = false,
  providerCatalog = [],
  providerProfiles = [],
  discoveredModelsByProfile = {},
  loadingModelsProfileId = null,
  onLoadProfileModels,
  onOpenProviders,
  knowledgeBases = [],
}) => {
  const [browsingField, setBrowsingField] = useState<string | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  // UI-only fold state keyed by node type; never written into workflow config JSON.
  const [openSectionsByType, setOpenSectionsByType] = useState<ConfigSectionOpenMap>({});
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

  const properties = manifest?.config_schema?.properties || {};
  const requiredFields = Array.isArray(manifest?.config_schema?.required)
    ? (manifest!.config_schema.required as string[])
    : [];

  const sectionGroups = useMemo(
    () => groupSchemaProperties(properties, requiredFields),
    [properties, requiredFields]
  );

  const hasKnowledgeBaseField = useMemo(() => {
    const schemaProps: Record<string, unknown> = manifest?.config_schema?.properties || {};
    return Object.values(schemaProps).some(
      (p) => resolvePropertySchema(p, manifest?.config_schema).format === "knowledge_base"
    );
  }, [manifest]);

  if (!nodeId || !manifest) return null;

  const hasEmbeddingSchema =
    "dimension" in properties ||
    Object.values(properties).some(
      (p) => resolvePropertySchema(p, manifest.config_schema).format === "embedding_model"
    );

  const handleFieldChange = (key: string, value: any) => {
    onConfigChange(nodeId, {
      ...config,
      [key]: value,
    });
  };

  const handleToggleSection = (sectionId: ConfigSectionId) => {
    setOpenSectionsByType((prev) => toggleConfigSectionOpen(prev, manifest.id, sectionId));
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

  const renderField = (key: string, rawPropSchema: any) => {
    if (key === "knowledge_base_id" && hasKnowledgeBaseField) {
      return null;
    }
    const propSchema = resolvePropertySchema(rawPropSchema, manifest.config_schema);
    const currentVal = config[key] !== undefined ? config[key] : propSchema.default ?? "";
    const pathFormat =
      propSchema.format === "directory" || propSchema.format === "file"
        ? (propSchema.format as "directory" | "file")
        : null;
    const isProviderProfileFormat = propSchema.format === "provider_profile";
    const isCodePythonFormat = propSchema.format === "code_python";
    const isKnowledgeBaseFormat = propSchema.format === "knowledge_base";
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
        isCodePythonFormat ||
        isKnowledgeBaseFormat);

    const dynamicUnit = getChunkerUnitLabel(manifest.id, config, key);
    const typeLabel = dynamicUnit || pathFormat || propSchema.type;

    return (
      <div key={key} className="rs-cfg-field">
        <div className="rs-cfg-field-header">
          <label htmlFor={fieldId} className="rs-cfg-field-label">
            {key}
          </label>
          {typeLabel && (
            <span className="rs-cfg-field-type">
              {typeLabel}
              {propSchema.nullable ? "?" : ""}
            </span>
          )}
        </div>

        {propSchema.description && (
          <span className="rs-cfg-field-desc">{propSchema.description}</span>
        )}

        {/* Schema-driven Provider Profile Selector */}
        {propSchema.type === "string" && isProviderProfileFormat && (
          <div className="rs-cfg-field-stack">
            <div className="rs-cfg-inline-row">
              <select
                id={fieldId}
                value={String(currentVal || "auto")}
                onChange={(e) => {
                  const nextProfileId = e.target.value;
                  if (onLoadProfileModels && nextProfileId !== "auto") {
                    onLoadProfileModels(nextProfileId);
                  }
                  const { nextConfig, syncedModel } = resolveSyncedConfigForProfileChange({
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
                className="rs-cfg-control rs-cfg-flex-1"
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
                  className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                >
                  <KeyRound size={12} aria-hidden="true" />
                  Keys
                </button>
              )}
            </div>
            {embeddingProfileWarning && (
              <div className="rs-cfg-alert rs-cfg-alert-warning" role="note">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{embeddingProfileWarning}</span>
              </div>
            )}
            {missingKeyWarning && (
              <div className="rs-cfg-alert rs-cfg-alert-warning" role="alert">
                <div className="rs-cfg-alert-row">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>{missingKeyWarning}</span>
                </div>
                {onOpenProviders && (
                  <button
                    type="button"
                    onClick={onOpenProviders}
                    className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                  >
                    Open Providers &amp; Keys
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Schema-driven LLM / Embedding Model Preset Picker + Custom Input */}
        {propSchema.type === "string" && modelFormat && modelPresetInfo && (
          <div className="rs-cfg-field-stack">
            {modelPresetInfo.warning && (
              <div className="rs-cfg-alert rs-cfg-alert-warning" role="note">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{modelPresetInfo.warning}</span>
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
                className="rs-cfg-control"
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
                allowBlankModel ? "Blank = profile default (or heuristic in auto)" : undefined
              }
              value={currentVal === null || currentVal === undefined ? "" : String(currentVal)}
              onChange={(e) => {
                autoSyncedRef.current = null;
                handleFieldChange(key, e.target.value);
              }}
              className="rs-cfg-control rs-cfg-mono"
            />
            {activeProfileId && activeProfileId !== "auto" && (
              <div className="rs-cfg-model-meta">
                <span>
                  {loadingModelsProfileId === activeProfileId
                    ? `Fetching live models for ${activeProfileId}...`
                    : activeDiscovered?.source === "live"
                    ? `${modelPresetInfo.options.length} models (${
                        activeDiscovered.chat_models?.length ?? 0
                      } LLM / ${activeDiscovered.embedding_models?.length ?? 0} embed live)`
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
                    className="rs-cfg-refresh-btn"
                  >
                    <RefreshCw size={11} aria-hidden="true" />
                    Refresh
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Schema-driven Path Picker (directory / file) */}
        {propSchema.type === "string" && pathFormat && (
          <div className="rs-cfg-inline-row">
            <input
              id={fieldId}
              type="text"
              value={String(currentVal ?? "")}
              onChange={(e) => handleFieldChange(key, e.target.value)}
              className="rs-cfg-control rs-cfg-flex-1"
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
              className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
            >
              Allow
            </button>
            <button
              type="button"
              disabled={browsingField !== null}
              onClick={() => handleBrowse(key, pathFormat, String(currentVal ?? ""), propSchema)}
              title={pathFormat === "directory" ? "Browse local folder" : "Browse local file"}
              className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
            >
              {pathFormat === "directory" ? (
                <FolderOpen size={13} aria-hidden="true" />
              ) : (
                <FileSearch size={13} aria-hidden="true" />
              )}
              Browse
            </button>
          </div>
        )}

        {/* Schema-driven Python Code Editor (format === "code_python") */}
        {propSchema.type === "string" && isCodePythonFormat && (
          <div className="rs-cfg-field-stack">
            <div role="note" className="rs-cfg-alert rs-cfg-alert-warning">
              <span>
                Local-trust Python subprocess (host secrets and .env keys are scrubbed from child
                env via allowlist, not filesystem isolation — code runs with your OS user
                permissions).
              </span>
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
              className="rs-cfg-control rs-cfg-textarea rs-cfg-code"
            />
          </div>
        )}

        {/* Knowledge Base Selector (format === "knowledge_base") */}
        {propSchema.type === "string" && isKnowledgeBaseFormat && (() => {
          const isSink = manifest.id === "lancedb_store";
          const isOptionalBm25 = manifest.id === "bm25_retriever";
          const currentName = String(currentVal ?? "").trim();
          const defaultUri = String(
            resolvePropertySchema(properties.uri, manifest.config_schema).default ?? ""
          );
          const currentKbId =
            typeof config.knowledge_base_id === "string" ? config.knowledge_base_id : "";
          const selectedKb = findKnowledgeBaseForCollection(
            knowledgeBases,
            currentName,
            currentKbId,
            typeof config.uri === "string" && config.uri.trim()
              ? { backend: "lancedb", uri: config.uri.trim() }
              : undefined
          );
          const kbWarning = getKnowledgeBaseFieldWarning(selectedKb, manifest.id);
          const sentinelValue = currentName ? `__raw__:${currentName}` : "";
          const selectValue = selectedKb ? selectedKb.id : sentinelValue;
          return (
            <div className="rs-cfg-field-stack">
              <select
                id={fieldId}
                value={selectValue}
                onChange={(e) => {
                  const picked = e.target.value;
                  if (!picked) {
                    onConfigChange(nodeId, {
                      ...config,
                      [key]: "",
                      knowledge_base_id: "",
                      uri: defaultUri,
                    });
                    return;
                  }
                  if (picked.startsWith("__raw__:")) {
                    const rawName = picked.slice("__raw__:".length);
                    onConfigChange(nodeId, {
                      ...config,
                      [key]: rawName,
                      knowledge_base_id: "",
                      uri: defaultUri,
                    });
                    return;
                  }
                  const pickedKb = knowledgeBases.find((kb) => kb.id === picked);
                  if (!pickedKb) return;
                  onConfigChange(nodeId, {
                    ...config,
                    [key]: pickedKb.collection_name,
                    knowledge_base_id: pickedKb.id,
                    uri: pickedKb.uri,
                  });
                }}
                className="rs-cfg-control rs-cfg-select"
              >
                {isOptionalBm25 && <option value="">Wired candidates only (no FTS)</option>}
                {!selectedKb && currentName && (
                  <option value={sentinelValue}>
                    {isSink ? `${currentName} (new KB)` : `${currentName} (missing)`}
                  </option>
                )}
                {!isOptionalBm25 && knowledgeBases.length === 0 && !currentName && (
                  <option value="">No Knowledge Bases yet</option>
                )}
                {knowledgeBases.map((kb) => (
                  <option key={kb.id} value={kb.id}>
                    {formatKnowledgeBaseOptionLabel(kb, knowledgeBases)}
                  </option>
                ))}
              </select>
              {isSink && (
                <input
                  type="text"
                  placeholder="Or enter new KB name (e.g. standardiq_v2)"
                  aria-label="New Knowledge Base name"
                  value={currentName}
                  onChange={(e) => {
                    const typed = e.target.value;
                    const trimmed = typed.trim();
                    const matches = knowledgeBases.filter((kb) => kb.collection_name === trimmed);
                    const matched = matches.length === 1 ? matches[0] : undefined;
                    onConfigChange(nodeId, {
                      ...config,
                      [key]: typed,
                      knowledge_base_id: matched ? matched.id : "",
                      uri: matched ? matched.uri : defaultUri,
                    });
                  }}
                  className="rs-cfg-control"
                />
              )}
              {kbWarning && (
                <div
                  role="note"
                  className={`rs-cfg-alert ${
                    kbWarning.tone === "warning" ? "rs-cfg-alert-warning" : "rs-cfg-alert-info"
                  }`}
                >
                  <AlertTriangle size={12} aria-hidden="true" />
                  <span>{kbWarning.text}</span>
                </div>
              )}
            </div>
          );
        })()}

        {/* Shared JSON-Schema Basic Field Renderer */}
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
            <div role="note" className="rs-cfg-alert rs-cfg-alert-info">
              <span>
                Affects chunk measurement only &mdash; independent of the embedding model&apos;s own
                tokenizer.
              </span>
            </div>
          )}
      </div>
    );
  };

  const chunkerErrors = getChunkerValidationErrors(manifest.id, config);

  return (
    <div className="rs-cfg-panel">
      {/* Node Identity Bar */}
      <div className="rs-cfg-identity">
        <div className="rs-cfg-identity-left">
          <div className="rs-cfg-identity-title-row">
            <span className="rs-cfg-node-title">{manifest.id.replace(/_/g, " ")}</span>
            <span className="rs-theme-badge rs-theme-badge-neutral">{manifest.category}</span>
          </div>
          <code className="rs-cfg-node-id">{manifest.id}</code>
        </div>
        {onDeleteNode && (
          <button
            type="button"
            disabled={readOnly}
            onClick={() => onDeleteNode(nodeId)}
            title={readOnly ? "Locked during run" : "Delete this component"}
            aria-label="Delete component"
            className="rs-wf-icon-btn is-danger"
          >
            <Trash2 size={15} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Collapsible JSON-Schema Config Sections (Hard Rule 10) */}
      <div className="rs-cfg-scroll">
        <fieldset disabled={readOnly} className="rs-cfg-fieldset">
        {browseError && (
          <div className="rs-cfg-alert rs-cfg-alert-error" role="alert">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>Browse failed: {browseError}</span>
          </div>
        )}

        {manifest.id === "query_transform" && (
          <div role="note" className="rs-cfg-alert rs-cfg-alert-info">
            <span>
              Tip: Connect <strong>query transform</strong> into retrieval nodes (such as{" "}
              <strong>litellm embedder</strong>) while keeping <strong>query input</strong> wired
              directly to <strong>prompt template</strong> and <strong>reranker</strong>.
            </span>
          </div>
        )}

        {chunkerErrors.length > 0 && (
          <div role="alert" className="rs-cfg-alert rs-cfg-alert-error">
            {chunkerErrors.map((err, i) => (
              <div key={i} className="rs-cfg-alert-row">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{err}</span>
              </div>
            ))}
          </div>
        )}

        {sectionGroups.length === 0 ? (
          <div className="rs-cfg-empty-note">No configuration parameters for this component.</div>
        ) : (
          <>
            {sectionGroups.map((group) => {
              const count = group.entries.length;
              const isOpen = isConfigSectionOpen(openSectionsByType, manifest.id, group.id);
              return (
                <CollapsibleSection
                  key={`${manifest.id}-${group.id}`}
                  id={`cfg-sec-${nodeId}-${group.id}`}
                  title={group.label}
                  badgeText={`${count} field${count === 1 ? "" : "s"}`}
                  isOpen={isOpen}
                  onToggle={() => handleToggleSection(group.id)}
                >
                  {group.entries.map(([key, rawSchema]) => renderField(key, rawSchema))}
                </CollapsibleSection>
              );
            })}
            <p className="rs-cfg-ui-only-note">
              Section fold state is UI-only and is not saved into workflow JSON.
            </p>
          </>
        )}
        </fieldset>
      </div>

      {/* Bottom Remove Component Action */}
      {onDeleteNode && (
        <div className="rs-cfg-footer">
          <button
            type="button"
            disabled={readOnly}
            onClick={() => onDeleteNode(nodeId)}
            className="rs-cfg-remove-btn"
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>Remove Component</span>
          </button>
        </div>
      )}
    </div>
  );
});

ConfigPanel.displayName = "ConfigPanel";
