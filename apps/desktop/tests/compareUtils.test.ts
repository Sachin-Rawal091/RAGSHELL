import test from "node:test";
import assert from "node:assert/strict";
import {
  buildVariantBOverridePatch,
  formatDeltaMs,
  getSortedVariantChunks,
  isNodeBypassCompatible,
  summarizeCompareHeadline,
} from "../src/renderer/utils/compareUtils.js";
import { resolvePropertySchema } from "../src/renderer/utils/ingestionSource.js";
import type { CompareDiff, NodeManifest } from "../src/renderer/types.js";

test("isNodeBypassCompatible detects shape-preserving pass-through manifests", () => {
  const rerankerManifest: NodeManifest = {
    id: "reranker",
    category: "retriever",
    inputs: [
      { name: "query", type: "Query", required: true },
      { name: "context", type: "Context", required: true },
    ],
    outputs: [{ name: "context", type: "Context" }],
    capabilities: ["cpu"],
    config_schema: {},
  };
  const mmrManifest: NodeManifest = {
    id: "mmr_retriever",
    category: "retriever",
    inputs: [
      { name: "candidates", type: "Context", required: true },
      { name: "query", type: "Query", required: false },
    ],
    outputs: [{ name: "context", type: "Context" }],
    capabilities: ["cpu"],
    config_schema: {},
  };
  const bm25Manifest: NodeManifest = {
    id: "bm25_retriever",
    category: "retriever",
    inputs: [
      { name: "query", type: "Query", required: true },
      { name: "candidates", type: "Context", required: false },
    ],
    outputs: [{ name: "context", type: "Context" }],
    capabilities: ["cpu"],
    config_schema: {},
  };
  const hybridManifest: NodeManifest = {
    id: "hybrid_retriever",
    category: "retriever",
    inputs: [
      { name: "dense_context", type: "Context", required: true },
      { name: "sparse_context", type: "Context", required: true },
    ],
    outputs: [{ name: "context", type: "Context" }],
    capabilities: ["cpu"],
    config_schema: {},
  };
  const outputManifest: NodeManifest = {
    id: "output",
    category: "io",
    inputs: [{ name: "answer", type: "Answer", required: true }],
    outputs: [{ name: "answer", type: "Answer" }],
    capabilities: ["cpu"],
    config_schema: {},
  };
  const llmManifest: NodeManifest = {
    id: "litellm_llm",
    category: "llm",
    inputs: [{ name: "messages", type: "Messages", required: true }],
    outputs: [{ name: "answer", type: "Answer" }],
    capabilities: ["cpu"],
    config_schema: {},
  };

  const loopManifest: NodeManifest = {
    id: "loop_node",
    category: "retriever",
    inputs: [
      { name: "query", type: "Query", required: true },
      { name: "context", type: "Context", required: true },
    ],
    outputs: [
      { name: "retry_query", type: "Query" },
      { name: "final_context", type: "Context" },
    ],
    capabilities: ["cpu", "control-flow", "bounded"],
    config_schema: {},
  };
  const routerManifest: NodeManifest = {
    id: "router_node",
    category: "retriever",
    inputs: [{ name: "context", type: "Context", required: true }],
    outputs: [
      { name: "primary_context", type: "Context" },
      { name: "fallback_context", type: "Context" },
    ],
    capabilities: ["cpu", "control-flow"],
    config_schema: {},
  };

  assert.equal(isNodeBypassCompatible(rerankerManifest), true);
  assert.equal(isNodeBypassCompatible(mmrManifest), true);
  assert.equal(isNodeBypassCompatible(bm25Manifest), false);
  assert.equal(isNodeBypassCompatible(hybridManifest), false);
  assert.equal(isNodeBypassCompatible(outputManifest), false);
  assert.equal(isNodeBypassCompatible(llmManifest), false);
  assert.equal(isNodeBypassCompatible(loopManifest), false);
  assert.equal(isNodeBypassCompatible(routerManifest), false);
  assert.equal(isNodeBypassCompatible(undefined), false);
});

test("buildVariantBOverridePatch prunes reverted defaults and clears false bypass", () => {
  const baseNodes = [
    { id: "ret", type: "vector_retriever", config: { top_k: 5 } },
    { id: "rerank", type: "reranker", config: { top_n: 3 } },
  ];

  let overrides = buildVariantBOverridePatch(baseNodes, "ret", { top_k: 10 }, {});
  assert.deepEqual(overrides, { ret: { top_k: 10 } });

  overrides = buildVariantBOverridePatch(baseNodes, "ret", { top_k: 5 }, overrides);
  assert.deepEqual(overrides, {});

  overrides = buildVariantBOverridePatch(baseNodes, "rerank", { __bypass__: true }, {});
  assert.deepEqual(overrides, { rerank: { __bypass__: true } });

  overrides = buildVariantBOverridePatch(baseNodes, "rerank", { __bypass__: false }, overrides);
  assert.deepEqual(overrides, {});
});

test("summarizeCompareHeadline formats deltas and chunk overlap counts", () => {
  const diff: CompareDiff = {
    answer_a: "A",
    answer_b: "B",
    answers_identical: false,
    shared_chunks: [],
    only_a_chunks: [],
    only_b_chunks: [],
    timing_a: { wall_ms: 40, effective_ms: 40, cached_nodes: 0, bypassed_nodes: 0, node_count: 2, per_node: [] },
    timing_b: { wall_ms: 10, effective_ms: 35, cached_nodes: 1, bypassed_nodes: 1, node_count: 2, per_node: [] },
    summary: {
      shared_count: 3,
      only_a_count: 1,
      only_b_count: 2,
      wall_delta_ms: -30,
      effective_delta_ms: -5,
      run_a_status: "finished",
      run_b_status: "finished",
    },
  };
  assert.equal(formatDeltaMs(-5.24), "-5.2 ms");
  assert.equal(
    summarizeCompareHeadline(diff),
    "3 shared · 1 only in A · 2 only in B · compute Δ -5.0 ms",
  );
});

test("getSortedVariantChunks merges shared and exclusive chunks in rank order with scores", () => {
  const diff: CompareDiff = {
    answer_a: "A",
    answer_b: "B",
    answers_identical: false,
    shared_chunks: [
      {
        key: "c2",
        text_preview: "second in A, first in B",
        rank_a: 2,
        rank_b: 1,
        rank_delta: 1,
        score_a: 0.72,
        score_b: 0.91,
      },
    ],
    only_a_chunks: [
      { key: "c1", text_preview: "first in A", rank_a: 1, score_a: 0.85 },
    ],
    only_b_chunks: [
      { key: "c3", text_preview: "second in B", rank_b: 2, score_b: 0.64 },
    ],
    timing_a: { wall_ms: 10, effective_ms: 10, cached_nodes: 0, bypassed_nodes: 0, node_count: 1, per_node: [] },
    timing_b: { wall_ms: 10, effective_ms: 10, cached_nodes: 0, bypassed_nodes: 0, node_count: 1, per_node: [] },
    summary: {
      shared_count: 1,
      only_a_count: 1,
      only_b_count: 1,
      wall_delta_ms: 0,
      effective_delta_ms: 0,
    },
  };

  const aChunks = getSortedVariantChunks(diff, false);
  assert.deepEqual(aChunks.map((c) => `${c.rank}:${c.key}:${c.score}`), [
    "1:c1:0.85",
    "2:c2:0.72",
  ]);
  const bChunks = getSortedVariantChunks(diff, true);
  assert.deepEqual(bChunks.map((c) => `${c.rank}:${c.key}:${c.score}`), [
    "1:c2:0.91",
    "2:c3:0.64",
  ]);
});

test("resolvePropertySchema unwraps $defs refs and nullable anyOf unions", () => {
  const rootSchema = {
    $defs: {
      RouteMode: { type: "string", enum: ["fast", "accurate"] },
    },
  };
  const resolved = resolvePropertySchema(
    { anyOf: [{ $ref: "#/$defs/RouteMode" }, { type: "null" }], default: "fast" },
    rootSchema,
  );
  assert.equal(resolved.type, "string");
  assert.equal(resolved.nullable, true);
  assert.deepEqual(resolved.enum, ["fast", "accurate"]);
  assert.equal(resolved.default, "fast");
});
