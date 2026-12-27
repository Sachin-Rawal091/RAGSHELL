import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  findKnowledgeBaseForCollection,
  formatChunkingSummary,
  formatKnowledgeBaseOptionLabel,
  getKnowledgeBaseFieldWarning,
} from "../src/renderer/utils/knowledgeBaseUtils";
import type { KnowledgeBaseRecord } from "../src/renderer/types";

const baseKb: KnowledgeBaseRecord = {
  id: "standardiq_v1",
  display_name: "StandardIQ v1",
  description: "",
  backend: "lancedb",
  uri: "/tmp/lancedb",
  collection_name: "standardiq_v1",
  created_by_pipeline_id: "pipe_a",
  active_revision: 2,
  frozen: false,
  sync_status: "ok",
  last_sync_error: null,
  is_legacy: false,
  latest_manifest: {
    kb_id: "standardiq_v1",
    revision: 2,
    manifest_hash: "abc123def456",
    ingestion_pipeline_id: "pipe_b",
    embedding: { model: "nomic", dimension: 768, prefix_scheme: "nomic_search_v1" },
    chunking: { method: "recursive", chunk_size: 500, chunk_overlap: 50, length_unit: "characters" },
    documents: [],
    document_count: 3,
    chunk_count: 42,
    change_reason: "ingest",
    created_at: "2026-12-26T00:00:00Z",
  },
  created_at: "2026-12-26T00:00:00Z",
  updated_at: "2026-12-26T00:00:00Z",
};

describe("knowledgeBaseUtils", () => {
  it("formats option labels with revision, doc count, dim, and state tags", () => {
    assert.equal(
      formatKnowledgeBaseOptionLabel(baseKb),
      "StandardIQ v1 · rev 2 · 3 docs · 768d"
    );
    const frozenLegacy: KnowledgeBaseRecord = {
      ...baseKb,
      frozen: true,
      is_legacy: true,
      sync_status: "needs_reconcile",
    };
    assert.match(
      formatKnowledgeBaseOptionLabel(frozenLegacy),
      /\[Frozen, Legacy, Needs Reconcile\]$/
    );
  });

  it("warns on frozen/legacy sinks while keeping frozen query reads allowed", () => {
    const frozen: KnowledgeBaseRecord = { ...baseKb, frozen: true };
    const sinkWarn = getKnowledgeBaseFieldWarning(frozen, "lancedb_store");
    assert.equal(sinkWarn?.tone, "warning");
    assert.match(sinkWarn?.text ?? "", /frozen/i);

    const queryInfo = getKnowledgeBaseFieldWarning(frozen, "vector_retriever");
    assert.equal(queryInfo?.tone, "info");
    assert.match(queryInfo?.text ?? "", /read-only/i);

    const legacy: KnowledgeBaseRecord = { ...baseKb, is_legacy: true };
    const legacyWarn = getKnowledgeBaseFieldWarning(legacy, "lancedb_store");
    assert.equal(legacyWarn?.tone, "warning");
    assert.match(legacyWarn?.text ?? "", /Legacy/);

    const dirty: KnowledgeBaseRecord = { ...baseKb, sync_status: "needs_reconcile" };
    assert.equal(getKnowledgeBaseFieldWarning(dirty, "vector_retriever")?.tone, "warning");
  });

  it("finds KBs by explicit ID first, then collection_name, and formats chunking summary", () => {
    assert.equal(
      findKnowledgeBaseForCollection([baseKb], "other", "standardiq_v1")?.id,
      "standardiq_v1"
    );
    assert.equal(
      findKnowledgeBaseForCollection([baseKb], "standardiq_v1")?.id,
      "standardiq_v1"
    );
    assert.equal(
      formatChunkingSummary(baseKb),
      "recursive · size 500 / overlap 50 chr"
    );
    const legacy: KnowledgeBaseRecord = {
      ...baseKb,
      is_legacy: true,
      latest_manifest: {
        ...baseKb.latest_manifest!,
        chunking: { legacy: true, parameters_unknown: true, chunker_hash: "h123" },
      },
    };
    assert.equal(
      formatChunkingSummary(legacy),
      "Legacy (parameters unknown · hash h123)"
    );
    assert.equal(formatChunkingSummary(null), "No revision recorded");
  });

  it("disambiguates duplicate collection names and respects backend/uri scope", () => {
    const kbB: KnowledgeBaseRecord = {
      ...baseKb,
      id: "standardiq_v1_chroma",
      backend: "chroma",
      uri: "http://localhost:8000/cluster_b",
    };
    const labelA = formatKnowledgeBaseOptionLabel(baseKb, [baseKb, kbB]);
    const labelB = formatKnowledgeBaseOptionLabel(kbB, [baseKb, kbB]);
    assert.match(labelA, /lancedb\/lancedb/);
    assert.match(labelB, /chroma\/cluster_b/);
    assert.equal(
      findKnowledgeBaseForCollection([baseKb, kbB], "standardiq_v1", "", {
        backend: "chroma",
        uri: "http://localhost:8000/cluster_b",
      })?.id,
      "standardiq_v1_chroma"
    );
    assert.equal(
      findKnowledgeBaseForCollection([baseKb, kbB], "standardiq_v1", "", {
        backend: "qdrant",
        uri: "http://missing",
      }),
      null
    );
  });

  it("handles precedence, empty/token summaries, and forwards mode on POST /runs", () => {
    assert.equal(getKnowledgeBaseFieldWarning(null, "vector_retriever"), null);
    const both: KnowledgeBaseRecord = {
      ...baseKb,
      frozen: true,
      sync_status: "needs_reconcile",
    };
    assert.match(getKnowledgeBaseFieldWarning(both, "lancedb_store")?.text ?? "", /reconciliation/i);

    const tokenKb: KnowledgeBaseRecord = {
      ...baseKb,
      active_revision: 0,
      latest_manifest: {
        ...baseKb.latest_manifest!,
        document_count: 1,
        embedding: { model: "x" },
        chunking: { method: "token", chunk_size: 256, chunk_overlap: 32, length_unit: "tokens" },
      },
    };
    assert.equal(formatKnowledgeBaseOptionLabel(tokenKb), "StandardIQ v1 · 1 doc");
    assert.equal(formatChunkingSummary(tokenKb), "token · size 256 / overlap 32 tok");

    const root = process.cwd();
    const apiSrc = fs.readFileSync(path.join(root, "src/renderer/api.ts"), "utf8");
    const ctrlSrc = fs.readFileSync(path.join(root, "src/renderer/utils/runController.ts"), "utf8");
    const cfgSrc = fs.readFileSync(path.join(root, "src/renderer/components/ConfigPanel.tsx"), "utf8");
    assert.match(apiSrc, /mode:\s*options\.mode/);
    assert.match(ctrlSrc, /this\.api\.startRun\(graphDef,\s*inputs,\s*\{\s*workflowId,\s*runId,\s*mode,/);
    assert.match(cfgSrc, /if \(key === "knowledge_base_id" && hasKnowledgeBaseField\)/);
  });
});
