import type { Edge, Node } from "@xyflow/react";
import type {
  GraphDefinition,
  GraphEdge,
  NodeManifest,
  NodeRun,
  RunEvent,
  RunFlowSnapshotNode,
} from "../types";
import { decorateEdgesWithPortColors, lookupManifest } from "./edgeUtils";

export interface ConvertedFlowGraph {
  nodes: Node[];
  edges: Edge[];
  missingNodeTypes: string[];
}

/**
 * Convert a backend GraphDefinition (template or saved workflow) into decorated React Flow nodes and edges.
 */
export function convertGraphDefinitionToFlow(
  graph: GraphDefinition,
  manifests: Record<string, NodeManifest>
): ConvertedFlowGraph {
  const nodes: Node[] = [];
  const missingNodeTypes: string[] = [];
  const validNodeIds = new Set<string>();

  graph.nodes.forEach((gnode, index) => {
    const manifest = lookupManifest(manifests, gnode.type);
    if (!manifest) {
      if (!missingNodeTypes.includes(gnode.type)) {
        missingNodeTypes.push(gnode.type);
      }
      return;
    }

    const rawPos = gnode.position;
    const x =
      rawPos && typeof rawPos.x === "number" && Number.isFinite(rawPos.x)
        ? rawPos.x
        : 80 + index * 260;
    const y =
      rawPos && typeof rawPos.y === "number" && Number.isFinite(rawPos.y)
        ? rawPos.y
        : 150;

    validNodeIds.add(gnode.id);
    nodes.push({
      id: gnode.id,
      type: "customNode",
      position: { x, y },
      data: {
        manifestId: gnode.type,
        manifest,
        config: gnode.config ? { ...gnode.config } : {},
      },
    });
  });

  const rawEdges: Edge[] = graph.edges
    .filter((e) => validNodeIds.has(e.source_node) && validNodeIds.has(e.target_node))
    .map((e, index) => ({
      id: `e_${e.source_node}_${e.source_port}_${e.target_node}_${e.target_port}_${index}`,
      source: e.source_node,
      sourceHandle: e.source_port,
      target: e.target_node,
      targetHandle: e.target_port,
      animated: true,
    }));

  const edges = decorateEdgesWithPortColors(rawEdges, nodes, manifests);
  return { nodes, edges, missingNodeTypes };
}

export function stableStringify(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
  maxDepth = 32
): string {
  if (depth >= maxDepth) {
    return '"[max_depth]"';
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (seen.has(value)) {
    return '"[circular]"';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableStringify(item, seen, depth + 1, maxDepth)).join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k], seen, depth + 1, maxDepth)}`).join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Produce a structural + config signature for stale-snapshot comparison (Decision L2).
 * Selection, pan/zoom, and ephemeral run-status UI flags are intentionally excluded.
 */
export function computeSnapshotSignature(nodes: Node[], edges: Edge[]): string {
  const nodeParts = nodes
    .map((n) => {
      const data = (n.data || {}) as Record<string, unknown>;
      const typeId = typeof data.manifestId === "string" ? data.manifestId : "";
      const cfg = data.config && typeof data.config === "object" ? data.config : {};
      return `${n.id}:${typeId}:${stableStringify(cfg)}`;
    })
    .sort();

  const edgeParts = edges
    .map(
      (e) =>
        `${e.source}:${e.sourceHandle ?? ""}->${e.target}:${e.targetHandle ?? ""}`
    )
    .sort();

  return `${nodeParts.join("|")}::${edgeParts.join("|")}`;
}

/**
 * Order canvas nodes topologically (breaking ties by horizontal canvas position)
 * for compact rendering in the Flow (this run) snapshot widget.
 */
export function orderNodesForSnapshotFlow(
  nodes: Node[],
  edges: Edge[]
): RunFlowSnapshotNode[] {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();

  for (const n of nodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  }

  for (const e of edges) {
    if (!nodeById.has(e.source) || !nodeById.has(e.target)) continue;
    // Ignore retry_query feedback edges so Agentic RAG pipelines still sort cleanly topologically
    if (e.sourceHandle === "retry_query") continue;
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
    outgoing.get(e.source)?.push(e.target);
  }

  const compareNodes = (aId: string, bId: string): number => {
    const a = nodeById.get(aId);
    const b = nodeById.get(bId);
    const dx = (a?.position.x ?? 0) - (b?.position.x ?? 0);
    if (dx !== 0) return dx;
    return (a?.position.y ?? 0) - (b?.position.y ?? 0);
  };

  const ready = nodes
    .filter((n) => (inDegree.get(n.id) ?? 0) === 0)
    .map((n) => n.id)
    .sort(compareNodes);

  const orderedIds: string[] = [];
  const visited = new Set<string>();

  while (ready.length > 0) {
    const current = ready.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    orderedIds.push(current);

    for (const nextId of outgoing.get(current) ?? []) {
      const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0 && !visited.has(nextId)) {
        ready.push(nextId);
        ready.sort(compareNodes);
      }
    }
  }

  // Append any disconnected or leftover nodes cleanly sorted by position
  const remaining = nodes
    .filter((n) => !visited.has(n.id))
    .map((n) => n.id)
    .sort(compareNodes);
  orderedIds.push(...remaining);

  return orderedIds.map((id) => {
    const node = nodeById.get(id)!;
    const data = (node.data || {}) as Record<string, unknown>;
    const manifestId =
      typeof data.manifestId === "string"
        ? data.manifestId
        : (data.manifest as { id?: string } | undefined)?.id || id;
    return {
      id,
      type: manifestId,
      label: manifestId.replace(/_/g, " "),
    };
  });
}

export function exportGraphEdges(edges: Edge[]): GraphEdge[] {
  return edges.map((e) => ({
    source_node: e.source,
    source_port: e.sourceHandle ?? "",
    target_node: e.target,
    target_port: e.targetHandle ?? "",
  }));
}

/**
 * Parse a persisted NODE_RUN inputs/outputs field into a plain object when valid.
 */
export function parseNodeRunOutputs(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Extract final answer text from stored NODE_RUN records (e.g. when LLM output came from cache).
 */
export function extractAnswerFromNodeRuns(nodeRuns: NodeRun[]): string | null {
  for (let i = nodeRuns.length - 1; i >= 0; i--) {
    const parsed = parseNodeRunOutputs(nodeRuns[i].outputs);
    if (parsed && typeof parsed.answer === "string" && parsed.answer.trim().length > 0) {
      return parsed.answer;
    }
  }
  return null;
}

export interface RunSummaryMetrics {
  totalDurationMs: number;
  cachedCount: number;
  executedCount: number;
  errorCount: number;
}

/**
 * Aggregate node-level execution counts and timing from NODE_RUN rows or live RunEvents.
 */
export function computeRunMetrics(
  nodeRuns: NodeRun[],
  events: RunEvent[]
): RunSummaryMetrics {
  if (nodeRuns.length > 0) {
    let totalDurationMs = 0;
    let cachedCount = 0;
    let executedCount = 0;
    let errorCount = 0;

    // Pair cache_hit metadata from finished events when available
    const cacheHitNodeIds = new Set<string>();
    for (const ev of events) {
      if (
        ev.type === "finished" &&
        ev.node_id &&
        ev.data &&
        typeof ev.data === "object" &&
        (ev.data as { cache_hit?: unknown }).cache_hit === true
      ) {
        cacheHitNodeIds.add(ev.node_id);
      }
    }

    for (const nr of nodeRuns) {
      const dur = typeof nr.duration_ms === "number" ? nr.duration_ms : 0;
      totalDurationMs += dur;
      const parsedOutputs = parseNodeRunOutputs(nr.outputs);
      const isSkipped = Boolean(parsedOutputs?.__skipped__);
      const isBypassed = Boolean(parsedOutputs?.__bypassed__);
      const isExplicitCacheHit =
        nr.cache_hit !== undefined && nr.cache_hit !== null
          ? Boolean(nr.cache_hit)
          : cacheHitNodeIds.has(nr.node_id);

      if (nr.error) {
        errorCount += 1;
      } else if (isSkipped || isBypassed) {
        // Skipped dormant branches and bypassed nodes must not count as cache reuse
      } else if (isExplicitCacheHit) {
        cachedCount += 1;
      } else {
        executedCount += 1;
      }
    }

    return { totalDurationMs, cachedCount, executedCount, errorCount };
  }

  let totalDurationMs = 0;
  let cachedCount = 0;
  let executedCount = 0;
  let errorCount = 0;

  for (const ev of events) {
    if (!ev.node_id) continue;
    if (ev.type === "error") {
      errorCount += 1;
    } else if (ev.type === "finished") {
      const data =
        ev.data && typeof ev.data === "object"
          ? (ev.data as { cache_hit?: unknown; duration_ms?: unknown })
          : null;
      if (data?.cache_hit === true) {
        cachedCount += 1;
      } else {
        executedCount += 1;
        if (typeof data?.duration_ms === "number") {
          totalDurationMs += data.duration_ms;
        }
      }
    }
  }

  return { totalDurationMs, cachedCount, executedCount, errorCount };
}

export function isEmbeddingMismatchMessage(text: string | null | undefined): boolean {
  if (!text) return false;
  const low = text.toLowerCase();
  return (
    low.includes("fingerprintmismatch") ||
    (low.includes("mismatch") && (low.includes("embed") || low.includes("dimension") || low.includes("model")))
  );
}
