import type {
  ProviderCatalogEntry,
  ProviderModelsResponse,
  ProviderProfileRecord,
} from "../types";
import { resolvePropertySchema } from "./ingestionSource";

export interface ModelPresetOption {
  id: string;
  label: string;
  providerId: string;
  providerLabel: string;
  dimension?: number;
  live?: boolean;
}

export function formatKeySourceBadge(
  profile: ProviderProfileRecord
): { label: string; color: string; bg: string } {
  switch (profile.key_source) {
    case "local":
      return { label: "Local", color: "#34d399", bg: "#064e3b" };
    case "keychain":
      return { label: "Keychain", color: "#38bdf8", bg: "#0c4a6e" };
    case "env":
      return { label: ".env / Shell", color: "#a78bfa", bg: "#3b0764" };
    default:
      return { label: "No key", color: "#fbbf24", bg: "#451a03" };
  }
}

export function doesModelBelongToProvider(
  modelId: string | undefined | null,
  providerId: string | undefined | null,
  providerOptions: ModelPresetOption[] = []
): boolean {
  const cleaned = (modelId || "").trim();
  const provider = (providerId || "").trim().toLowerCase();
  if (!cleaned || !provider) return false;
  if (providerOptions.some((opt) => opt.id === cleaned)) return true;

  const low = cleaned.toLowerCase();
  switch (provider) {
    case "ollama":
      return low.startsWith("ollama/") || low.startsWith("ollama_chat/");
    case "gemini":
      return low.startsWith("gemini/");
    case "groq":
      return low.startsWith("groq/");
    case "anthropic":
      return low.startsWith("anthropic/") || low.startsWith("claude-");
    case "openrouter":
      return low.startsWith("openrouter/");
    case "openai":
      return (
        low.startsWith("openai/") ||
        low.startsWith("gpt-") ||
        low.startsWith("o1") ||
        low.startsWith("o3") ||
        low.startsWith("o4") ||
        low.startsWith("chatgpt-") ||
        low.startsWith("text-embedding-")
      );
    case "openai_compatible":
      return low.startsWith("openai/");
    default:
      return false;
  }
}

/**
 * Resolve schema-driven model preset options for llm_model or embedding_model fields,
 * merging live discovered provider models (when available) with built-in catalog entries.
 */
export function getProviderModelsForSchemaFormat(
  format: "llm_model" | "embedding_model",
  activeProfileId: string | undefined,
  profiles: ProviderProfileRecord[],
  catalog: ProviderCatalogEntry[],
  discoveredModels?: ProviderModelsResponse | null
): {
  options: ModelPresetOption[];
  warning: string | null;
} {
  const catalogMap = new Map(catalog.map((entry) => [entry.id, entry]));
  const selectedProfile =
    activeProfileId && activeProfileId !== "auto"
      ? profiles.find((p) => p.id === activeProfileId) ?? null
      : null;

  let warning: string | null = null;
  const targetCatalogEntries: ProviderCatalogEntry[] = [];

  if (selectedProfile) {
    const spec = catalogMap.get(selectedProfile.provider);
    if (spec) {
      if (format === "embedding_model" && !spec.supports_embeddings) {
        warning =
          spec.embedding_note ||
          `${spec.label} does not support embeddings. Choose Ollama, OpenAI, Gemini, or OpenRouter for embedders.`;
      } else {
        targetCatalogEntries.push(spec);
      }
    }
  } else {
    for (const entry of catalog) {
      if (format === "llm_model" && entry.supports_chat) {
        targetCatalogEntries.push(entry);
      } else if (format === "embedding_model" && entry.supports_embeddings) {
        targetCatalogEntries.push(entry);
      }
    }
  }

  const options: ModelPresetOption[] = [];
  const seenIds = new Set<string>();
  const singleProviderMode = Boolean(selectedProfile);
  let hasAuthoritativeLive = false;

  // Use live account models exclusively when a specific profile returns live discovery results
  if (selectedProfile && discoveredModels && !warning) {
    const spec = catalogMap.get(selectedProfile.provider);
    const providerLabel = spec?.label || selectedProfile.provider;
    const isLive = discoveredModels.source === "live";

    if (format === "llm_model" && Array.isArray(discoveredModels.chat_models)) {
      for (const modelId of discoveredModels.chat_models) {
        if (!modelId || seenIds.has(modelId)) continue;
        seenIds.add(modelId);
        options.push({
          id: modelId,
          label: isLive ? `${modelId} (live)` : modelId,
          providerId: selectedProfile.provider,
          providerLabel,
          live: isLive,
        });
      }
      hasAuthoritativeLive = isLive && options.length > 0;
    } else if (format === "embedding_model" && Array.isArray(discoveredModels.embedding_models)) {
      for (const preset of discoveredModels.embedding_models) {
        if (!preset?.id || seenIds.has(preset.id)) continue;
        seenIds.add(preset.id);
        const dimSuffix = preset.dimension ? ` (${preset.dimension}d)` : "";
        options.push({
          id: preset.id,
          label: `${preset.id}${dimSuffix}${isLive ? " (live)" : ""}`,
          providerId: selectedProfile.provider,
          providerLabel,
          dimension: preset.dimension,
          live: isLive,
        });
      }
      hasAuthoritativeLive = isLive && options.length > 0;
    }
  }

  if (!hasAuthoritativeLive) {
    for (const entry of targetCatalogEntries) {
      if (format === "llm_model") {
        for (const modelId of entry.chat_models) {
          if (seenIds.has(modelId)) continue;
          seenIds.add(modelId);
          options.push({
            id: modelId,
            label: singleProviderMode ? modelId : `${entry.label}: ${modelId}`,
            providerId: entry.id,
            providerLabel: entry.label,
          });
        }
      } else {
        for (const preset of entry.embedding_models) {
          if (seenIds.has(preset.id)) continue;
          seenIds.add(preset.id);
          options.push({
            id: preset.id,
            label: singleProviderMode
              ? `${preset.id} (${preset.dimension}d)`
              : `${entry.label}: ${preset.id} (${preset.dimension}d)`,
            providerId: entry.id,
            providerLabel: entry.label,
            dimension: preset.dimension,
          });
        }
      }
    }
  }

  return { options, warning };
}

/**
 * Look up the known vector dimension for an embedding model preset across live & catalog models.
 */
export function getMatchingDimensionForModel(
  modelId: string,
  catalog: ProviderCatalogEntry[],
  discoveredModels?: ProviderModelsResponse | null
): number | null {
  const cleaned = modelId.trim();
  if (!cleaned) return null;

  if (discoveredModels && Array.isArray(discoveredModels.embedding_models)) {
    for (const preset of discoveredModels.embedding_models) {
      if (preset.id === cleaned && typeof preset.dimension === "number") {
        return preset.dimension;
      }
    }
  }

  for (const entry of catalog) {
    for (const preset of entry.embedding_models) {
      if (preset.id === cleaned) {
        return preset.dimension;
      }
    }
  }
  return null;
}

/**
 * Check if a selected provider_profile is incompatible with embeddings.
 */
export function isEmbeddingIncompatibleProfile(
  activeProfileId: string | undefined,
  profiles: ProviderProfileRecord[],
  catalog: ProviderCatalogEntry[]
): string | null {
  if (!activeProfileId || activeProfileId === "auto") return null;
  const profile = profiles.find((p) => p.id === activeProfileId);
  if (!profile) return null;
  const spec = catalog.find((c) => c.id === profile.provider);
  if (spec && !spec.supports_embeddings) {
    return (
      spec.embedding_note ||
      `${spec.label} cannot generate embeddings.`
    );
  }
  return null;
}

/**
 * Automatically sync node model name (and embedding dimension) when switching provider_profile.
 */
export function resolveSyncedConfigForProfileChange(params: {
  currentConfig: Record<string, unknown>;
  providerKey: string;
  newProfileId: string;
  properties: Record<string, unknown>;
  profiles: ProviderProfileRecord[];
  catalog: ProviderCatalogEntry[];
  discoveredModels?: ProviderModelsResponse | null;
}): {
  nextConfig: Record<string, unknown>;
  syncedModel: string | null;
} {
  const {
    currentConfig,
    providerKey,
    newProfileId,
    properties,
    profiles,
    catalog,
    discoveredModels,
  } = params;

  const nextConfig: Record<string, unknown> = {
    ...currentConfig,
    [providerKey]: newProfileId,
  };

  if (!newProfileId || newProfileId === "auto") {
    return { nextConfig, syncedModel: null };
  }

  let modelKey: string | null = null;
  let modelFormat: "llm_model" | "embedding_model" | null = null;

  for (const [key, rawSchema] of Object.entries(properties)) {
    const schema = resolvePropertySchema(rawSchema);
    if (schema.format === "llm_model" || schema.format === "embedding_model") {
      modelKey = key;
      modelFormat = schema.format;
      break;
    }
  }

  if (!modelKey || !modelFormat) {
    return { nextConfig, syncedModel: null };
  }

  const profile = profiles.find((p) => p.id === newProfileId) ?? null;
  const { options } = getProviderModelsForSchemaFormat(
    modelFormat,
    newProfileId,
    profiles,
    catalog,
    discoveredModels
  );

  if (options.length === 0) {
    return { nextConfig, syncedModel: null };
  }

  const rawCurrentModel = currentConfig[modelKey];
  const currentModel = typeof rawCurrentModel === "string" ? rawCurrentModel : "";
  if (doesModelBelongToProvider(currentModel, profile?.provider, options)) {
    if (modelFormat === "embedding_model" && "dimension" in properties) {
      const matchedDim = getMatchingDimensionForModel(currentModel, catalog, discoveredModels);
      if (matchedDim !== null) {
        nextConfig.dimension = matchedDim;
      }
    }
    return { nextConfig, syncedModel: currentModel };
  }

  const spec = profile ? catalog.find((c) => c.id === profile.provider) ?? null : null;
  if (modelFormat === "llm_model" && spec?.kind === "custom") {
    // Custom endpoints do not assume a hardcoded default model slug
    return {
      nextConfig,
      syncedModel: currentModel || null,
    };
  }

  const preferred =
    modelFormat === "llm_model" && spec?.default_chat_model
      ? options.find((o) => o.id === spec.default_chat_model)?.id ?? spec.default_chat_model
      : options[0].id;
  nextConfig[modelKey] = preferred;

  if (modelFormat === "embedding_model" && "dimension" in properties) {
    const matchedDim = getMatchingDimensionForModel(preferred, catalog, discoveredModels);
    if (matchedDim !== null) {
      nextConfig.dimension = matchedDim;
    }
  }

  return { nextConfig, syncedModel: preferred };
}

/**
 * Determine whether Endpoint Base URL should be shown directly upfront in
 * Provider Settings. Only Local (ollama) and Custom (openai_compatible)
 * endpoints expose it directly; built-in cloud providers keep it tucked under
 * an optional Advanced toggle so API Key stays primary.
 */
export function isDirectBaseUrlProvider(
  spec?: Pick<ProviderCatalogEntry, "id" | "kind"> | null
): boolean {
  if (!spec) return false;
  return (
    spec.kind === "local" ||
    spec.kind === "custom" ||
    spec.id === "ollama" ||
    spec.id === "openai_compatible"
  );
}
