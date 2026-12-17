import test from "node:test";
import assert from "node:assert/strict";
import type { Edge, Node } from "@xyflow/react";

import {
  PORT_COLORS,
  type GraphDefinition,
  type NodeManifest,
  type NodeRun,
  type RunEvent,
} from "../src/renderer/types";
import {
  computeRunMetrics,
  computeSnapshotSignature,
  convertGraphDefinitionToFlow,
  extractAnswerFromNodeRuns,
  isEmbeddingMismatchMessage,
  orderNodesForSnapshotFlow,
} from "../src/renderer/utils/graphConversion";

function makeManifests(): Record<string, NodeManifest> {
  return {
    query_input: {
      id: "query_input",
      category: "io",
      inputs: [],
      outputs: [{ name: "query", type: "Query" }],
      config_schema: {},
      capabilities: [],
    },
    prompt_template: {
      id: "prompt_template",
      category: "prompt",
      inputs: [{ name: "query", type: "Query" }],
      outputs: [{ name: "messages", type: "Messages" }],
      config_schema: {},
      capabilities: [],
    },
    litellm_llm: {
      id: "litellm_llm",
      category: "llm",
      inputs: [{ name: "messages", type: "Messages" }],
      outputs: [{ name: "answer", type: "Answer" }],
      config_schema: {},
      capabilities: [],
    },
    output: {
      id: "output",
      category: "io",
      inputs: [{ name: "answer", type: "Answer" }],
      outputs: [{ name: "answer", type: "Answer" }],
      config_schema: {},
      capabilities: [],
    },
  };
}

test("convertGraphDefinitionToFlow builds decorated ReactFlow graphs and handles missing manifests or positions", () => {
  const manifests = makeManifests();
  const def: GraphDefinition = {
    id: "tpl-1",
    name: "Sample Template",
    nodes: [
      { id: "q", type: "query_input", config: {}, position: { x: 10, y: 20 } },
      { id: "p", type: "prompt_template", config: { user_template: "{query}" } },
      { id: "ghost", type: "missing_custom_type", config: {} },
    ],
    edges: [
      { source_node: "q", source_port: "query", target_node: "p", target_port: "query" },
      { source_node: "p", source_port: "messages", target_node: "ghost", target_port: "in" },
    ],
  };

  const converted = convertGraphDefinitionToFlow(def, manifests);
  assert.equal(converted.nodes.length, 2);
  assert.deepEqual(converted.missingNodeTypes, ["missing_custom_type"]);
  assert.deepEqual(converted.nodes[0].position, { x: 10, y: 20 });
  // Fallback auto-layout when position omitted
  assert.equal(converted.nodes[1].position.x, 340);
  assert.equal(converted.edges.length, 1);
  assert.equal(converted.edges[0].style?.stroke, PORT_COLORS.Query);
  assert.equal((converted.edges[0].markerEnd as { type?: string })?.type, "arrowclosed");
});

test("computeSnapshotSignature ignores selection/runState noise and detects structural or config edits", () => {
  const manifests = makeManifests();
  const baseNodes: Node[] = [
    {
      id: "q",
      type: "customNode",
      position: { x: 0, y: 0 },
      selected: false,
      data: { manifestId: "query_input", manifest: manifests["query_input"], config: {} },
    },
    {
      id: "llm",
      type: "customNode",
      position: { x: 300, y: 0 },
      data: {
        manifestId: "litellm_llm",
        manifest: manifests["litellm_llm"],
        config: { temperature: 0.2, model: "gpt-5.4-mini" },
      },
    },
  ];
  const baseEdges: Edge[] = [
    { id: "e1", source: "q", sourceHandle: "query", target: "llm", targetHandle: "messages" },
  ];

  const sigInitial = computeSnapshotSignature(baseNodes, baseEdges);

  // Moving or selecting nodes, or updating ephemeral runState, must NOT mark snapshot stale
  const movedOrSelected: Node[] = baseNodes.map((n) => ({
    ...n,
    position: { x: n.position.x + 120, y: n.position.y + 40 },
    selected: true,
    data: { ...n.data, runState: { status: "success", durationMs: 50 } },
  }));
  assert.equal(computeSnapshotSignature(movedOrSelected, baseEdges), sigInitial);

  // Editing config keys DOES mark snapshot stale
  const editedConfig: Node[] = [
    baseNodes[0],
    {
      ...baseNodes[1],
      data: {
        ...baseNodes[1].data,
        config: { model: "gpt-5.4-mini", temperature: 0.7 },
      },
    },
  ];
  assert.notEqual(computeSnapshotSignature(editedConfig, baseEdges), sigInitial);

  // Removing an edge DOES mark snapshot stale
  assert.notEqual(computeSnapshotSignature(baseNodes, []), sigInitial);
});

test("orderNodesForSnapshotFlow sorts DAG topologically and ties by x position", () => {
  const manifests = makeManifests();
  const nodes: Node[] = [
    {
      id: "out",
      type: "customNode",
      position: { x: 900, y: 0 },
      data: { manifestId: "output", manifest: manifests["output"], config: {} },
    },
    {
      id: "q",
      type: "customNode",
      position: { x: 50, y: 0 },
      data: { manifestId: "query_input", manifest: manifests["query_input"], config: {} },
    },
    {
      id: "llm",
      type: "customNode",
      position: { x: 600, y: 0 },
      data: { manifestId: "litellm_llm", manifest: manifests["litellm_llm"], config: {} },
    },
    {
      id: "prompt",
      type: "customNode",
      position: { x: 300, y: 0 },
      data: { manifestId: "prompt_template", manifest: manifests["prompt_template"], config: {} },
    },
  ];
  const edges: Edge[] = [
    { id: "e1", source: "q", sourceHandle: "query", target: "prompt", targetHandle: "query" },
    { id: "e2", source: "prompt", sourceHandle: "messages", target: "llm", targetHandle: "messages" },
    { id: "e3", source: "llm", sourceHandle: "answer", target: "out", targetHandle: "answer" },
  ];

  const ordered = orderNodesForSnapshotFlow(nodes, edges);
  assert.deepEqual(
    ordered.map((n) => n.id),
    ["q", "prompt", "llm", "out"]
  );
});

test("extractAnswerFromNodeRuns, computeRunMetrics, and isEmbeddingMismatchMessage work cleanly", () => {
  const nodeRuns: NodeRun[] = [
    {
      id: "nr1",
      run_id: "r1",
      node_id: "q",
      inputs: "{}",
      outputs: JSON.stringify({ query: "hi" }),
      duration_ms: 0.0,
    },
    {
      id: "nr2",
      run_id: "r1",
      node_id: "llm",
      inputs: "{}",
      outputs: JSON.stringify({ answer: "Cached answer text" }),
      duration_ms: 120.5,
    },
  ];

  assert.equal(extractAnswerFromNodeRuns(nodeRuns), "Cached answer text");

  const events: RunEvent[] = [
    {
      type: "finished",
      node_id: "q",
      data: { cache_hit: true, duration_ms: 0 },
      timestamp: "2026-12-15T00:00:00Z",
    },
    {
      type: "finished",
      node_id: "llm",
      data: { cache_hit: false, duration_ms: 120.5 },
      timestamp: "2026-12-15T00:00:01Z",
    },
  ];
  const metrics = computeRunMetrics(nodeRuns, events);
  assert.equal(metrics.cachedCount, 1);
  assert.equal(metrics.executedCount, 1);
  assert.equal(metrics.errorCount, 0);
  assert.equal(metrics.totalDurationMs, 120.5);

  assert.equal(
    isEmbeddingMismatchMessage("FingerprintMismatchError: Embedding model mismatch"),
    true
  );
  assert.equal(isEmbeddingMismatchMessage("Timed out connecting to server"), false);
});

test("computeRunMetrics ignores skipped or bypassed zero-ms nodes for cache reuse", () => {
  const nodeRuns: NodeRun[] = [
    {
      id: "s1",
      run_id: "r2",
      node_id: "fallback",
      outputs: JSON.stringify({ __skipped__: true }),
      duration_ms: 0.0,
      cache_hit: 0,
    },
    {
      id: "b1",
      run_id: "r2",
      node_id: "reranker",
      outputs: JSON.stringify({ __bypassed__: true, context: [] }),
      duration_ms: 0.0,
      cache_hit: 0,
    },
    {
      id: "c1",
      run_id: "r2",
      node_id: "emb",
      outputs: JSON.stringify({ embeddings: [0.1] }),
      duration_ms: 0.0,
      cache_hit: 1,
    },
    {
      id: "x1",
      run_id: "r2",
      node_id: "llm",
      outputs: JSON.stringify({ answer: "done" }),
      duration_ms: 25.0,
      cache_hit: 0,
    },
  ];
  const metrics = computeRunMetrics(nodeRuns, []);
  assert.equal(metrics.cachedCount, 1);
  assert.equal(metrics.executedCount, 1);
  assert.equal(metrics.errorCount, 0);
  assert.equal(metrics.totalDurationMs, 25.0);
});
