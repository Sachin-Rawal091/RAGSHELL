import type { Edge, Node } from "@xyflow/react";
import type { DialogFilter, NodeManifest } from "../types";
import { decorateEdgesWithPortColors } from "./edgeUtils";
import { parseNodeRunOutputs } from "./graphConversion";

export type IngestionLoaderType = "folder_loader" | "file_loader";

export interface GraphSnapshot {
  nodes: Node[];
  edges: Edge[];
}

export interface ApplyIngestionSourceParams {
  sourceType: IngestionLoaderType;
  selectedPath: string;
  graphMode: "query" | "ingestion";
  currentNodes: Node[];
  currentEdges: Edge[];
  ingestionGraphState: GraphSnapshot;
  selectedNodeId: string | null;
  manifests: Record<string, NodeManifest>;
  idSuffix?: string;
}

export interface ApplyIngestionSourceResult {
  nextGraphMode: "ingestion";
  nextNodes: Node[];
  nextEdges: Edge[];
  nextQueryGraphState?: GraphSnapshot;
  focusNodeId: string;
}

/**
 * Type guard restricting generic array rendering to string-item arrays only.
 */
export function isStringArraySchema(propSchema: unknown): boolean {
  if (!propSchema || typeof propSchema !== "object" || Array.isArray(propSchema)) {
    return false;
  }
  const schema = propSchema as Record<string, unknown>;
  const items = schema.items;
  return (
    schema.type === "array" &&
    Boolean(items) &&
    typeof items === "object" &&
    !Array.isArray(items) &&
    (items as Record<string, unknown>).type === "string"
  );
}

/**
 * Parse comma-separated input into clean non-empty string entries.
 */
export function parseStringArrayInput(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Normalize optional dialog filters declared on a JSON Schema property.
 */
export function extractSchemaFilters(propSchema: unknown): DialogFilter[] | undefined {
  if (!propSchema || typeof propSchema !== "object") return undefined;
  const raw = (propSchema as Record<string, unknown>).filters;
  if (!Array.isArray(raw)) return undefined;
  const valid = raw.filter(
    (f): f is DialogFilter =>
      Boolean(f) &&
      typeof f === "object" &&
      typeof (f as DialogFilter).name === "string" &&
      Array.isArray((f as DialogFilter).extensions)
  );
  return valid.length > 0 ? valid : undefined;
}

/**
 * Create the baseline Phase 2 Ingestion Flow when none has been initialized yet.
 */
export function createDefaultIngestionGraph(
  manifests: Record<string, NodeManifest>
): GraphSnapshot {
  const ingNodes: Node[] = [
    {
      id: "f_load",
      type: "customNode",
      position: { x: 80, y: 150 },
      data: {
        manifestId: "folder_loader",
        manifest: manifests["folder_loader"],
        config: { folder_path: "./data", recursive: true },
      },
    },
    {
      id: "r_chunk",
      type: "customNode",
      position: { x: 380, y: 150 },
      data: {
        manifestId: "recursive_chunker",
        manifest: manifests["recursive_chunker"],
        config: { chunk_size: 500, chunk_overlap: 50 },
      },
    },
    {
      id: "emb_ing",
      type: "customNode",
      position: { x: 680, y: 100 },
      data: {
        manifestId: "litellm_embedder",
        manifest: manifests["litellm_embedder"],
        config: { model: "ollama/nomic-embed-text", dimension: 768 },
      },
    },
    {
      id: "st_ing",
      type: "customNode",
      position: { x: 980, y: 150 },
      data: {
        manifestId: "lancedb_store",
        manifest: manifests["lancedb_store"],
        config: { uri: ".ragshell/lancedb", table_name: "knowledge" },
      },
    },
  ].filter((n) => n.data.manifest);

  const presentIds = new Set(ingNodes.map((n) => n.id));
  const ingEdges: Edge[] = [
    { id: "ie1", source: "f_load", sourceHandle: "documents", target: "r_chunk", targetHandle: "documents", animated: true },
    { id: "ie2", source: "r_chunk", sourceHandle: "chunks", target: "emb_ing", targetHandle: "chunks", animated: true },
    { id: "ie3", source: "r_chunk", sourceHandle: "chunks", target: "st_ing", targetHandle: "chunks", animated: true },
    { id: "ie4", source: "emb_ing", sourceHandle: "embeddings", target: "st_ing", targetHandle: "embeddings", animated: true },
  ].filter((e) => presentIds.has(e.source) && presentIds.has(e.target));

  return {
    nodes: ingNodes,
    edges: decorateEdgesWithPortColors(ingEdges, ingNodes, manifests),
  };
}

/**
 * Determine the preferred initial path for a Data-tab picker before opening the dialog.
 */
export function resolveDataTabDefaultPath(
  sourceType: IngestionLoaderType,
  graphMode: "query" | "ingestion",
  currentNodes: Node[],
  ingestionGraphState: GraphSnapshot,
  selectedNodeId: string | null
): string {
  const pathKey = sourceType === "folder_loader" ? "folder_path" : "file_path";
  const candidateNodes = graphMode === "ingestion" ? currentNodes : ingestionGraphState.nodes;
  const matching = candidateNodes.filter((n) => n.data?.manifestId === sourceType);
  const selected =
    graphMode === "ingestion" && selectedNodeId
      ? matching.find((n) => n.id === selectedNodeId)
      : undefined;
  const target = selected || (matching.length === 1 ? matching[0] : undefined);
  const configuredPath = (target?.data?.config as Record<string, unknown> | undefined)?.[pathKey];
  return typeof configuredPath === "string" && configuredPath.trim() ? configuredPath : "./data";
}

/**
 * Deterministically update or insert a loader node after native path selection while preserving
 * both Query and existing Ingestion graph states.
 */
export function applyIngestionSourceSelection(
  params: ApplyIngestionSourceParams
): ApplyIngestionSourceResult {
  const {
    sourceType,
    selectedPath,
    graphMode,
    currentNodes,
    currentEdges,
    ingestionGraphState,
    selectedNodeId,
    manifests,
    idSuffix,
  } = params;

  const pathKey = sourceType === "folder_loader" ? "folder_path" : "file_path";
  const switchingFromQuery = graphMode === "query";

  const baseGraph: GraphSnapshot = switchingFromQuery
    ? ingestionGraphState.nodes.length > 0
      ? ingestionGraphState
      : createDefaultIngestionGraph(manifests)
    : { nodes: currentNodes, edges: currentEdges };

  const matchingLoaders = baseGraph.nodes.filter((n) => n.data?.manifestId === sourceType);
  const effectiveSelectedId = switchingFromQuery ? null : selectedNodeId;
  const selectedMatch = effectiveSelectedId
    ? matchingLoaders.find((n) => n.id === effectiveSelectedId)
    : undefined;
  const targetNode = selectedMatch || (matchingLoaders.length === 1 ? matchingLoaders[0] : undefined);

  if (targetNode) {
    const nextNodes = baseGraph.nodes.map((n) =>
      n.id === targetNode.id
        ? {
            ...n,
            data: {
              ...n.data,
              config: {
                ...((n.data.config as Record<string, any>) || {}),
                [pathKey]: selectedPath,
              },
            },
          }
        : n
    );

    return {
      nextGraphMode: "ingestion",
      nextNodes,
      nextEdges: baseGraph.edges,
      nextQueryGraphState: switchingFromQuery ? { nodes: currentNodes, edges: currentEdges } : undefined,
      focusNodeId: targetNode.id,
    };
  }

  // Zero or multiple unselected loaders -> create a new loader node cleanly without mutating existing ones.
  const allExistingLoaders = baseGraph.nodes.filter(
    (n) => n.data?.manifestId === "folder_loader" || n.data?.manifestId === "file_loader"
  );
  const newNodeId = `${sourceType.slice(0, 4)}_${idSuffix || Date.now().toString(36)}`;
  const newNode: Node = {
    id: newNodeId,
    type: "customNode",
    position: { x: 80, y: 150 + allExistingLoaders.length * 140 },
    data: {
      manifestId: sourceType,
      manifest: manifests[sourceType],
      config:
        sourceType === "folder_loader"
          ? { folder_path: selectedPath, recursive: true }
          : { file_path: selectedPath },
    },
  };

  return {
    nextGraphMode: "ingestion",
    nextNodes: [...baseGraph.nodes, newNode],
    nextEdges: baseGraph.edges,
    nextQueryGraphState: switchingFromQuery ? { nodes: currentNodes, edges: currentEdges } : undefined,
    focusNodeId: newNodeId,
  };
}

export interface ResolvedPropertySchema extends Record<string, any> {
  nullable?: boolean;
}

/**
 * Unwrap Pydantic v2 ``$ref`` / ``anyOf`` / ``oneOf`` nullable wrappers while preserving UI metadata.
 */
export function resolvePropertySchema(
  propSchema: unknown,
  rootSchema?: Record<string, any>
): ResolvedPropertySchema {
  if (!propSchema || typeof propSchema !== "object" || Array.isArray(propSchema)) {
    return {};
  }
  const raw = { ...(propSchema as Record<string, any>) };
  const defs =
    rootSchema && typeof rootSchema === "object"
      ? (rootSchema.$defs as Record<string, any> | undefined) ??
        (rootSchema.definitions as Record<string, any> | undefined)
      : undefined;

  const unwrapRef = (candidate: Record<string, any>): Record<string, any> => {
    const ref = typeof candidate.$ref === "string" ? candidate.$ref : null;
    if (!ref || !defs) return candidate;
    const prefix = ref.startsWith("#/$defs/")
      ? "#/$defs/"
      : ref.startsWith("#/definitions/")
      ? "#/definitions/"
      : null;
    if (!prefix) return candidate;
    const targetName = ref.slice(prefix.length);
    const resolved = defs[targetName];
    if (!resolved || typeof resolved !== "object") return candidate;
    const { $ref: _ignored, ...rest } = candidate;
    return { ...resolved, ...rest };
  };

  const base = unwrapRef(raw);
  if (base.type && base.type !== "null") {
    return base;
  }
  const variants = Array.isArray(base.anyOf)
    ? base.anyOf
    : Array.isArray(base.oneOf)
    ? base.oneOf
    : null;

  if (!variants) {
    return base;
  }

  const resolvedVariants = variants.map((v: any) =>
    v && typeof v === "object" ? unwrapRef(v) : v
  );
  const nonNullVariant = resolvedVariants.find(
    (v: any) => v && typeof v === "object" && (v.type || Array.isArray(v.enum)) && v.type !== "null"
  );
  const hasNullVariant = resolvedVariants.some((v: any) => v && v.type === "null");
  if (!nonNullVariant) {
    return base;
  }

  const inferredType =
    nonNullVariant.type ??
    (Array.isArray(nonNullVariant.enum) && typeof nonNullVariant.enum[0] === "number"
      ? "number"
      : Array.isArray(nonNullVariant.enum)
      ? "string"
      : undefined);

  return {
    ...nonNullVariant,
    ...base,
    type: inferredType,
    nullable: hasNullVariant,
  };
}

/**
 * Parse a numeric input string safely without returning NaN.
 */
export function parseSafeNumber(raw: string, isInteger: boolean): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = isInteger ? Number.parseInt(trimmed, 10) : Number.parseFloat(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Extract retrieved/ingested context chunks from the final executed context-producing NODE_RUN.
 */
export function extractSourcesFromNodeRuns(nodeRuns: Array<{ node_id: string; outputs?: any }>): any[] {
  for (let i = nodeRuns.length - 1; i >= 0; i--) {
    const parsed = parseNodeRunOutputs(nodeRuns[i]?.outputs);
    if (!parsed || parsed.__skipped__) {
      continue;
    }
    if (Array.isArray(parsed.final_context)) {
      return parsed.final_context;
    }
    if (Array.isArray(parsed.context)) {
      return parsed.context;
    }
    if (Array.isArray(parsed.primary_context) && parsed.primary_context.length > 0) {
      return parsed.primary_context;
    }
    if (Array.isArray(parsed.fallback_context) && parsed.fallback_context.length > 0) {
      return parsed.fallback_context;
    }
  }
  return [];
}

