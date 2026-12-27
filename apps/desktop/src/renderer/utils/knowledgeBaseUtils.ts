import type { KnowledgeBaseRecord } from "../types";

function shortUriTail(uri: string): string {
  const cleaned = String(uri || "").replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

export function formatKnowledgeBaseOptionLabel(
  kb: KnowledgeBaseRecord,
  allKbs?: KnowledgeBaseRecord[]
): string {
  const manifest = kb.latest_manifest;
  const docs = manifest ? manifest.document_count : 0;
  const dim = manifest?.embedding?.dimension;
  const hasDuplicateName = Boolean(
    allKbs && allKbs.filter((other) => other.collection_name === kb.collection_name).length > 1
  );
  const parts: string[] = [kb.display_name];
  if (hasDuplicateName) {
    const tail = shortUriTail(kb.uri);
    parts.push(tail ? `${kb.backend}/${tail}` : kb.backend);
  }
  if (kb.active_revision > 0) parts.push(`rev ${kb.active_revision}`);
  parts.push(`${docs} doc${docs === 1 ? "" : "s"}`);
  if (typeof dim === "number" && dim > 0) parts.push(`${dim}d`);
  const tags: string[] = [];
  if (kb.frozen) tags.push("Frozen");
  if (kb.is_legacy) tags.push("Legacy");
  if (kb.sync_status === "needs_reconcile") tags.push("Needs Reconcile");
  return tags.length > 0 ? `${parts.join(" · ")} [${tags.join(", ")}]` : parts.join(" · ");
}

export function getKnowledgeBaseFieldWarning(
  kb: KnowledgeBaseRecord | null,
  nodeType: string
): { tone: "warning" | "info"; text: string } | null {
  if (!kb) return null;
  if (kb.sync_status === "needs_reconcile") {
    return {
      tone: "warning",
      text: `Knowledge Base '${kb.display_name}' needs reconciliation before trusting results.`,
    };
  }
  if (nodeType === "lancedb_store" && kb.frozen) {
    return {
      tone: "warning",
      text: `Knowledge Base '${kb.display_name}' is frozen (rev ${kb.active_revision}). Unfreeze it or target a new KB name before ingesting.`,
    };
  }
  if (nodeType === "lancedb_store" && kb.is_legacy) {
    return {
      tone: "warning",
      text: `Knowledge Base '${kb.display_name}' is a Legacy index with unknown historical parameters. Create a new KB (e.g. ${kb.collection_name}_v2) for new ingestion runs.`,
    };
  }
  if (kb.frozen) {
    return {
      tone: "info",
      text: `Frozen snapshot (rev ${kb.active_revision}) — read-only queries are allowed.`,
    };
  }
  return null;
}

export function findKnowledgeBaseForCollection(
  kbs: KnowledgeBaseRecord[],
  collectionName: string,
  kbId?: string,
  options?: { backend?: string; uri?: string }
): KnowledgeBaseRecord | null {
  const cleanId = String(kbId || "").trim();
  if (cleanId) {
    const byId = kbs.find((kb) => kb.id === cleanId);
    if (byId) return byId;
  }
  const cleanName = String(collectionName || "").trim();
  if (!cleanName) return null;
  const reqBackend = options?.backend ? options.backend.trim().toLowerCase() : "";
  const reqUri = options?.uri ? options.uri.trim() : "";
  if (reqBackend || reqUri) {
    const exact = kbs.find((kb) => {
      if (kb.collection_name !== cleanName) return false;
      if (reqBackend && kb.backend.toLowerCase() !== reqBackend) return false;
      if (reqUri && kb.uri !== reqUri) return false;
      return true;
    });
    return exact ?? null;
  }
  return kbs.find((kb) => kb.collection_name === cleanName) ?? null;
}

export function formatChunkingSummary(kb: KnowledgeBaseRecord | null): string {
  const ch = kb?.latest_manifest?.chunking;
  if (!ch) return "No revision recorded";
  if (ch.legacy || ch.parameters_unknown) {
    return ch.chunker_hash
      ? `Legacy (parameters unknown · hash ${ch.chunker_hash})`
      : "Legacy (parameters unknown)";
  }
  const method = ch.method || "unknown";
  const size = ch.chunk_size ?? "?";
  const overlap = ch.chunk_overlap ?? "?";
  const unit = ch.length_unit === "tokens" ? "tok" : "chr";
  return `${method} · size ${size} / overlap ${overlap} ${unit}`;
}
