export type ConfigSectionId = "basics" | "scoring" | "filters" | "advanced";

export interface ConfigSectionGroup {
  id: ConfigSectionId;
  label: string;
  entries: Array<[string, any]>;
}

export type ConfigSectionOpenMap = Record<string, Partial<Record<ConfigSectionId, boolean>>>;

export const CONFIG_SECTION_ORDER: ConfigSectionId[] = [
  "basics",
  "scoring",
  "filters",
  "advanced",
];

export const CONFIG_SECTION_LABELS: Record<ConfigSectionId, string> = {
  basics: "Basics",
  scoring: "Scoring",
  filters: "Filters",
  advanced: "Advanced",
};

export const DEFAULT_OPEN_SECTIONS: Record<ConfigSectionId, boolean> = {
  basics: true,
  scoring: false,
  filters: false,
  advanced: false,
};

const BASICS_EXACT_KEYS = new Set([
  "uri",
  "table_name",
  "collection",
  "collection_name",
  "folder_path",
  "file_path",
  "provider_profile",
  "model",
  "top_k",
  "chunk_size",
  "chunk_overlap",
  "system_prompt",
  "user_template",
  "prompt_template",
  "query",
  "code",
  "url",
  "method",
  "strategy",
  "mode",
  "execution_mode",
  "length_unit",
]);

const SCORING_PATTERN =
  /(^|_)(rrf_k|dense_weight|sparse_weight|alpha|score|threshold|lambda_mult|temperature|top_p|weight|boost|diversity|similarity|fetch_k|rerank|top_n)($|_)/i;

const FILTERS_PATTERN =
  /(^|_)(filter|filters|where|extensions|include|exclude|glob|pattern|metadata|tags|allowed|blocked|namespace|separators?)($|_)/i;

function isValidSectionId(raw: unknown): raw is ConfigSectionId {
  return raw === "basics" || raw === "scoring" || raw === "filters" || raw === "advanced";
}

function classifyFieldSection(
  key: string,
  rawSchema: unknown,
  requiredSet: Set<string>
): ConfigSectionId {
  if (rawSchema && typeof rawSchema === "object") {
    const hint = (rawSchema as Record<string, unknown>)["x-ui-section"];
    if (isValidSectionId(hint)) {
      return hint;
    }
  }
  if (requiredSet.has(key) || BASICS_EXACT_KEYS.has(key)) {
    return "basics";
  }
  if (SCORING_PATTERN.test(key)) {
    return "scoring";
  }
  if (FILTERS_PATTERN.test(key)) {
    return "filters";
  }
  return "advanced";
}

/**
 * Group JSON Schema properties into collapsible UI-only sections (Basics, Scoring, Filters, Advanced)
 * without altering schema definitions, defaults, validation, or saved workflow JSON.
 * Guarantees Basics is non-empty whenever a node has at least one configurable field.
 */
export function groupSchemaProperties(
  properties: Record<string, any>,
  required?: string[]
): ConfigSectionGroup[] {
  const entries = Object.entries(properties);
  if (entries.length === 0) return [];

  const requiredSet = new Set(Array.isArray(required) ? required : []);
  const buckets: Record<ConfigSectionId, Array<[string, any]>> = {
    basics: [],
    scoring: [],
    filters: [],
    advanced: [],
  };

  for (const entry of entries) {
    const [key, rawSchema] = entry;
    const section = classifyFieldSection(key, rawSchema, requiredSet);
    buckets[section].push(entry);
  }

  // Because Pydantic config models give defaults to most fields, `required` is often empty.
  // If no field landed in Basics, promote the first non-empty section so users always see
  // primary fields open immediately on node selection.
  if (buckets.basics.length === 0) {
    for (const fallbackId of ["scoring", "filters", "advanced"] as ConfigSectionId[]) {
      if (buckets[fallbackId].length > 0) {
        buckets.basics = buckets[fallbackId];
        buckets[fallbackId] = [];
        break;
      }
    }
  }

  return CONFIG_SECTION_ORDER.filter((id) => buckets[id].length > 0).map((id) => ({
    id,
    label: CONFIG_SECTION_LABELS[id],
    entries: buckets[id],
  }));
}

/**
 * Return UI-only open/closed state for a section of a node type (defaults: Basics open, others closed).
 */
export function isConfigSectionOpen(
  openMap: ConfigSectionOpenMap,
  nodeType: string,
  sectionId: ConfigSectionId
): boolean {
  const override = openMap[nodeType]?.[sectionId];
  if (typeof override === "boolean") {
    return override;
  }
  return DEFAULT_OPEN_SECTIONS[sectionId];
}

/**
 * Immutably toggle a section's UI-only open/closed state for a given node type.
 */
export function toggleConfigSectionOpen(
  openMap: ConfigSectionOpenMap,
  nodeType: string,
  sectionId: ConfigSectionId
): ConfigSectionOpenMap {
  const current = isConfigSectionOpen(openMap, nodeType, sectionId);
  return {
    ...openMap,
    [nodeType]: {
      ...(openMap[nodeType] ?? {}),
      [sectionId]: !current,
    },
  };
}
