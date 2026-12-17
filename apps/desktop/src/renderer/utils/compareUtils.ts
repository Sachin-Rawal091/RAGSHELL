import type { CompareDiff, GraphNode, NodeManifest } from "../types";

const NON_BYPASSABLE_CONTROL_IDS = new Set(["output", "router_node", "loop_node"]);

export function isNodeBypassCompatible(manifest?: NodeManifest): boolean {
  if (
    !manifest ||
    NON_BYPASSABLE_CONTROL_IDS.has(manifest.id) ||
    manifest.capabilities?.includes("control-flow") ||
    !manifest.outputs ||
    manifest.outputs.length === 0
  ) {
    return false;
  }
  return manifest.outputs.every((outPort) => {
    const requiredMatches = (manifest.inputs || []).filter(
      (inPort) => inPort.type === outPort.type && inPort.required !== false,
    );
    return requiredMatches.length === 1;
  });
}

export function buildVariantBOverridePatch(
  baseNodes: GraphNode[],
  targetNodeId: string,
  patch: Record<string, unknown>,
  currentOverrides: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const next: Record<string, Record<string, unknown>> = { ...currentOverrides };
  const baseNode = baseNodes.find((n) => n.id === targetNodeId);
  const baseConfig = baseNode?.config ?? {};
  const mergedNodeOverride: Record<string, unknown> = {
    ...(next[targetNodeId] ?? {}),
    ...patch,
  };

  for (const [key, val] of Object.entries(mergedNodeOverride)) {
    if (key === "__bypass__" && !val) {
      delete mergedNodeOverride[key];
      continue;
    }
    if (val === undefined || val === "") {
      delete mergedNodeOverride[key];
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(baseConfig, key) && baseConfig[key] === val) {
      delete mergedNodeOverride[key];
    }
  }

  if (Object.keys(mergedNodeOverride).length === 0) {
    delete next[targetNodeId];
  } else {
    next[targetNodeId] = mergedNodeOverride;
  }
  return next;
}

export function formatDeltaMs(deltaMs: number): string {
  if (Math.abs(deltaMs) < 0.05) return "0.0 ms";
  const sign = deltaMs > 0 ? "+" : "-";
  return `${sign}${Math.abs(deltaMs).toFixed(1)} ms`;
}

export function summarizeCompareHeadline(diff: CompareDiff): string {
  const { shared_count, only_a_count, only_b_count, effective_delta_ms } = diff.summary;
  return `${shared_count} shared · ${only_a_count} only in A · ${only_b_count} only in B · compute Δ ${formatDeltaMs(effective_delta_ms)}`;
}

export interface RankedCompareChunk {
  key: string;
  asset_id?: string;
  text_preview: string;
  rank: number;
  score: number | null;
  membership: "shared" | "only_a" | "only_b";
  rank_delta?: number;
}

export function getSortedVariantChunks(diff: CompareDiff, isVariantB: boolean): RankedCompareChunk[] {
  const combined: RankedCompareChunk[] = [];
  for (const c of diff.shared_chunks) {
    const rank = isVariantB ? (c.rank_b ?? 9999) : (c.rank_a ?? 9999);
    const score = isVariantB ? (c.score_b ?? null) : (c.score_a ?? null);
    combined.push({
      key: c.key,
      asset_id: c.asset_id,
      text_preview: c.text_preview,
      rank,
      score,
      membership: "shared",
      rank_delta: c.rank_delta,
    });
  }
  const exclusive = isVariantB ? diff.only_b_chunks : diff.only_a_chunks;
  for (const c of exclusive) {
    const rank = isVariantB ? (c.rank_b ?? 9999) : (c.rank_a ?? 9999);
    const score = isVariantB ? (c.score_b ?? null) : (c.score_a ?? null);
    combined.push({
      key: c.key,
      asset_id: c.asset_id,
      text_preview: c.text_preview,
      rank,
      score,
      membership: isVariantB ? "only_b" : "only_a",
    });
  }
  return combined.sort((a, b) => a.rank - b.rank || a.key.localeCompare(b.key));
}
