import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Connection, Edge, Node } from "@xyflow/react";
import { PORT_COLORS, type NodeManifest } from "../src/renderer/types";
import {
  DEFAULT_EDGE_STROKE_WIDTH,
  applyEdgeReconnect,
  applyUniqueTargetConnection,
  buildTypedEdge,
  canConnectToActive,
  decorateEdgesWithPortColors,
  resolveConnectionFromStart,
  validateConnection,
} from "../src/renderer/utils/edgeUtils";
import { createDefaultIngestionGraph } from "../src/renderer/utils/ingestionSource";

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
    query_transform: {
      id: "query_transform",
      category: "io",
      inputs: [{ name: "query", type: "Query" }],
      outputs: [{ name: "query", type: "Query" }],
      config_schema: {},
      capabilities: [],
    },
    folder_loader: {
      id: "folder_loader",
      category: "loader",
      inputs: [],
      outputs: [{ name: "documents", type: "Documents" }],
      config_schema: {},
      capabilities: [],
    },
    recursive_chunker: {
      id: "recursive_chunker",
      category: "chunker",
      inputs: [{ name: "documents", type: "Documents" }],
      outputs: [{ name: "chunks", type: "Chunks" }],
      config_schema: {},
      capabilities: [],
    },
    litellm_embedder: {
      id: "litellm_embedder",
      category: "embedder",
      inputs: [
        { name: "chunks", type: "Chunks" },
        { name: "query", type: "Query" },
      ],
      outputs: [{ name: "embeddings", type: "Embeddings" }],
      config_schema: {},
      capabilities: [],
    },
    lancedb_store: {
      id: "lancedb_store",
      category: "store",
      inputs: [
        { name: "chunks", type: "Chunks" },
        { name: "embeddings", type: "Embeddings" },
      ],
      outputs: [{ name: "context", type: "Context" }],
      config_schema: {},
      capabilities: [],
    },
    prompt_template: {
      id: "prompt_template",
      category: "prompt",
      inputs: [
        { name: "query", type: "Query" },
        { name: "context", type: "Context" },
      ],
      outputs: [{ name: "messages", type: "Messages" }],
      config_schema: {},
      capabilities: [],
    },
  };
}

function makeNodes(manifests: Record<string, NodeManifest>): Node[] {
  return [
    {
      id: "q1",
      type: "customNode",
      position: { x: 0, y: 0 },
      data: { manifestId: "query_input", manifest: manifests["query_input"], config: {} },
    },
    {
      id: "q2",
      type: "customNode",
      position: { x: 200, y: 0 },
      data: { manifestId: "query_transform", manifest: manifests["query_transform"], config: {} },
    },
    {
      id: "chunk",
      type: "customNode",
      position: { x: 200, y: 200 },
      data: { manifestId: "recursive_chunker", manifest: manifests["recursive_chunker"], config: {} },
    },
    {
      id: "emb",
      type: "customNode",
      position: { x: 400, y: 100 },
      data: { manifestId: "litellm_embedder", manifest: manifests["litellm_embedder"], config: {} },
    },
    {
      id: "store",
      type: "customNode",
      position: { x: 700, y: 100 },
      data: { manifestId: "lancedb_store", manifest: manifests["lancedb_store"], config: {} },
    },
  ];
}

test("validateConnection accepts matching port types and rejects mismatches, self-loops, and missing endpoints", () => {
  const manifests = makeManifests();
  const nodes = makeNodes(manifests);

  const valid = validateConnection(
    { source: "q1", sourceHandle: "query", target: "q2", targetHandle: "query" },
    nodes,
    manifests
  );
  assert.equal(valid.valid, true);
  assert.equal(valid.sourcePortType, "Query");
  assert.equal(valid.targetPortType, "Query");

  const mismatch = validateConnection(
    { source: "q1", sourceHandle: "query", target: "store", targetHandle: "embeddings" },
    nodes,
    manifests
  );
  assert.equal(mismatch.valid, false);
  assert.match(mismatch.reason ?? "", /Incompatible port types/);

  const selfLoop = validateConnection(
    { source: "q2", sourceHandle: "query", target: "q2", targetHandle: "query" },
    nodes,
    manifests
  );
  assert.equal(selfLoop.valid, false);
  assert.match(selfLoop.reason ?? "", /itself/);

  const missingHandle = validateConnection(
    { source: "q1", sourceHandle: null, target: "q2", targetHandle: "query" },
    nodes,
    manifests
  );
  assert.equal(missingHandle.valid, false);

  const missingNode = validateConnection(
    { source: "unknown", sourceHandle: "query", target: "q2", targetHandle: "query" },
    nodes,
    manifests
  );
  assert.equal(missingNode.valid, false);
});

test("canConnectToActive matches validateConnection bidirectionally across source-first and target-first flows", () => {
  const manifests = makeManifests();
  const nodes = makeNodes(manifests);

  // Source-first: q1.query (Query output)
  const fromSource = resolveConnectionFromStart(
    { nodeId: "q1", handleId: "query", handleType: "source" },
    nodes,
    manifests
  );
  assert.ok(fromSource);
  assert.equal(fromSource.portType, "Query");

  assert.equal(canConnectToActive(fromSource, "q2", "query", "target", nodes, manifests), true);
  assert.equal(canConnectToActive(fromSource, "emb", "query", "target", nodes, manifests), true);
  assert.equal(canConnectToActive(fromSource, "emb", "chunks", "target", nodes, manifests), false);
  assert.equal(canConnectToActive(fromSource, "q2", "query", "source", nodes, manifests), false);

  // Target-first: store.embeddings (Embeddings input)
  const fromTarget = resolveConnectionFromStart(
    { nodeId: "store", handleId: "embeddings", handleType: "target" },
    nodes,
    manifests
  );
  assert.ok(fromTarget);
  assert.equal(fromTarget.portType, "Embeddings");

  assert.equal(canConnectToActive(fromTarget, "emb", "embeddings", "source", nodes, manifests), true);
  assert.equal(canConnectToActive(fromTarget, "chunk", "chunks", "source", nodes, manifests), false);
  assert.equal(canConnectToActive(fromTarget, "q1", "query", "source", nodes, manifests), false);
  assert.equal(canConnectToActive(fromTarget, "emb", "query", "target", nodes, manifests), false);
});

test("applyUniqueTargetConnection supports multi-source fan-in while deduplicating identical wires and validating atomically", () => {
  const manifests = makeManifests();
  const nodes = makeNodes(manifests);

  const wire1: Connection = {
    source: "q1",
    sourceHandle: "query",
    target: "emb",
    targetHandle: "query",
  };
  let edges = applyUniqueTargetConnection(wire1, [], nodes, manifests);
  assert.equal(edges.length, 1);
  assert.equal(edges[0].animated, true);
  assert.equal(edges[0].style?.stroke, PORT_COLORS.Query);
  assert.equal(edges[0].style?.strokeWidth, DEFAULT_EDGE_STROKE_WIDTH);
  assert.deepEqual(edges[0].markerEnd, {
    type: "arrowclosed",
    color: PORT_COLORS.Query,
    width: 18,
    height: 18,
  });

  // Connect another input port on the same target node (emb.chunks) — both must coexist
  const wireChunks: Connection = {
    source: "chunk",
    sourceHandle: "chunks",
    target: "emb",
    targetHandle: "chunks",
  };
  edges = applyUniqueTargetConnection(wireChunks, edges, nodes, manifests);
  assert.equal(edges.length, 2);

  // Attempt invalid connection on emb.query — MUST NOT remove existing wires!
  const invalidReplacement: Connection = {
    source: "chunk",
    sourceHandle: "chunks",
    target: "emb",
    targetHandle: "query",
  };
  const afterInvalid = applyUniqueTargetConnection(invalidReplacement, edges, nodes, manifests);
  assert.equal(afterInvalid, edges);
  assert.equal(afterInvalid.filter((e) => e.target === "emb" && e.targetHandle === "query").length, 1);
  assert.equal(afterInvalid.find((e) => e.target === "emb" && e.targetHandle === "query")?.source, "q1");

  // Re-adding exact duplicate wire1 stays idempotent (no duplicate edges)
  const afterDup = applyUniqueTargetConnection(wire1, edges, nodes, manifests);
  assert.equal(afterDup.length, 2);

  // Distinct fan-in source (q2.query -> emb.query) coexists with q1.query -> emb.query for retry/merge graphs
  const fanInWire: Connection = {
    source: "q2",
    sourceHandle: "query",
    target: "emb",
    targetHandle: "query",
  };
  edges = applyUniqueTargetConnection(fanInWire, edges, nodes, manifests);
  assert.equal(edges.length, 3);
  assert.equal(edges.filter((e) => e.target === "emb" && e.targetHandle === "query").length, 2);
});

test("applyEdgeReconnect clears stale control-flow dash/label when reconnecting to regular ports", () => {
  const manifests = makeManifests();
  const nodes = makeNodes(manifests);

  const retryStyledEdge = buildTypedEdge(
    {
      id: "edge-cf",
      source: "q1",
      sourceHandle: "retry_query",
      target: "q2",
      targetHandle: "query",
      data: { label: "primary query" },
    } as Edge,
    nodes,
    manifests
  );
  assert.equal(retryStyledEdge.label, "retry");
  assert.equal(retryStyledEdge.style?.strokeDasharray, "6 4");

  const fanInOtherEdge = buildTypedEdge(
    {
      id: "edge-other-emb",
      source: "q2",
      sourceHandle: "query",
      target: "emb",
      targetHandle: "query",
    } as Edge,
    nodes,
    manifests
  );
  const edges = [retryStyledEdge, fanInOtherEdge];

  // Invalid reconnect preserves original edges unchanged
  const invalidReconnect = applyEdgeReconnect(
    retryStyledEdge,
    { source: "q1", sourceHandle: "query", target: "store", targetHandle: "embeddings" },
    edges,
    nodes,
    manifests
  );
  assert.equal(invalidReconnect, edges);

  // Valid reconnect from control-flow retry port to q1.query -> emb.query preserves id/data and clears stale label/dash
  const reconnected = applyEdgeReconnect(
    retryStyledEdge,
    { source: "q1", sourceHandle: "query", target: "emb", targetHandle: "query" },
    edges,
    nodes,
    manifests
  );
  assert.equal(reconnected.length, 2);
  const moved = reconnected.find((e) => e.id === "edge-cf");
  assert.ok(moved);
  assert.equal(moved.target, "emb");
  assert.equal(moved.label, undefined);
  assert.equal(moved.style?.strokeDasharray, undefined);
  assert.deepEqual(moved.data, { label: "primary query" });
});

test("interactive multi-fan-in supports wiring complete 11-edge agentic_rag loop template", () => {
  const agenticManifests: Record<string, NodeManifest> = {
    ...makeManifests(),
    vector_retriever: {
      id: "vector_retriever",
      category: "retriever",
      inputs: [{ name: "embeddings", type: "Embeddings" }],
      outputs: [{ name: "context", type: "Context" }],
      config_schema: {},
      capabilities: [],
    },
    loop_node: {
      id: "loop_node",
      category: "io",
      inputs: [
        { name: "query", type: "Query", required: true },
        { name: "context", type: "Context", required: true },
      ],
      outputs: [
        { name: "retry_query", type: "Query" },
        { name: "final_context", type: "Context" },
        { name: "final_query", type: "Query" },
      ],
      config_schema: {},
      capabilities: ["control-flow", "loop", "bounded"],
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
      outputs: [],
      config_schema: {},
      capabilities: [],
    },
  };
  const agenticNodes: Node[] = [
    { id: "q", type: "customNode", position: { x: 0, y: 0 }, data: { manifestId: "query_input", manifest: agenticManifests.query_input, config: {} } },
    { id: "emb", type: "customNode", position: { x: 100, y: 0 }, data: { manifestId: "litellm_embedder", manifest: agenticManifests.litellm_embedder, config: {} } },
    { id: "ret", type: "customNode", position: { x: 200, y: 0 }, data: { manifestId: "vector_retriever", manifest: agenticManifests.vector_retriever, config: {} } },
    { id: "loop", type: "customNode", position: { x: 300, y: 0 }, data: { manifestId: "loop_node", manifest: agenticManifests.loop_node, config: {} } },
    { id: "qt", type: "customNode", position: { x: 200, y: 120 }, data: { manifestId: "query_transform", manifest: agenticManifests.query_transform, config: {} } },
    { id: "prompt", type: "customNode", position: { x: 400, y: 0 }, data: { manifestId: "prompt_template", manifest: agenticManifests.prompt_template, config: {} } },
    { id: "llm", type: "customNode", position: { x: 500, y: 0 }, data: { manifestId: "litellm_llm", manifest: agenticManifests.litellm_llm, config: {} } },
    { id: "out", type: "customNode", position: { x: 600, y: 0 }, data: { manifestId: "output", manifest: agenticManifests.output, config: {} } },
  ];
  const connections: Connection[] = [
    { source: "q", sourceHandle: "query", target: "emb", targetHandle: "query" },
    { source: "q", sourceHandle: "query", target: "loop", targetHandle: "query" },
    { source: "emb", sourceHandle: "embeddings", target: "ret", targetHandle: "embeddings" },
    { source: "ret", sourceHandle: "context", target: "loop", targetHandle: "context" },
    { source: "loop", sourceHandle: "retry_query", target: "qt", targetHandle: "query" },
    { source: "qt", sourceHandle: "query", target: "emb", targetHandle: "query" },
    { source: "qt", sourceHandle: "query", target: "loop", targetHandle: "query" },
    { source: "loop", sourceHandle: "final_context", target: "prompt", targetHandle: "context" },
    { source: "loop", sourceHandle: "final_query", target: "prompt", targetHandle: "query" },
    { source: "prompt", sourceHandle: "messages", target: "llm", targetHandle: "messages" },
    { source: "llm", sourceHandle: "answer", target: "out", targetHandle: "answer" },
  ];
  let edges: Edge[] = [];
  for (const c of connections) {
    edges = applyUniqueTargetConnection(c, edges, agenticNodes, agenticManifests);
  }
  assert.equal(edges.length, 11);
});

test("decorateEdgesWithPortColors preserves edge IDs and metadata while styling pre-seeded and default ingestion edges", () => {
  const manifests = makeManifests();
  const nodes = makeNodes(manifests);

  const rawEdges: Edge[] = [
    {
      id: "custom-e1",
      source: "q1",
      sourceHandle: "query",
      target: "q2",
      targetHandle: "query",
      selected: true,
      data: { note: "keep-me" },
    },
    {
      id: "custom-e2",
      source: "emb",
      sourceHandle: "embeddings",
      target: "store",
      targetHandle: "embeddings",
    },
  ];

  const decorated = decorateEdgesWithPortColors(rawEdges, nodes, manifests);
  assert.equal(decorated[0].id, "custom-e1");
  assert.equal(decorated[0].selected, true);
  assert.deepEqual(decorated[0].data, { note: "keep-me" });
  assert.equal(decorated[0].animated, true);
  assert.equal(decorated[0].style?.stroke, PORT_COLORS.Query);
  assert.deepEqual(decorated[0].markerEnd, {
    type: "arrowclosed",
    color: PORT_COLORS.Query,
    width: 18,
    height: 18,
  });

  assert.equal(decorated[1].id, "custom-e2");
  assert.equal(decorated[1].style?.stroke, PORT_COLORS.Embeddings);

  const defaultIng = createDefaultIngestionGraph(manifests);
  assert.ok(defaultIng.edges.length > 0);
  for (const edge of defaultIng.edges) {
    assert.equal(edge.animated, true);
    assert.equal(edge.style?.strokeWidth, DEFAULT_EDGE_STROKE_WIDTH);
    assert.equal(
      (edge.markerEnd as { type?: string } | undefined)?.type,
      "arrowclosed"
    );
  }
});

test("decorateEdgesWithPortColors adds control-flow route labels and retry dash styling", () => {
  const manifests = makeManifests();
  const nodes = makeNodes(manifests);

  const decorated = decorateEdgesWithPortColors(
    [
      {
        id: "loop-retry",
        source: "q1",
        sourceHandle: "retry_query",
        target: "q2",
        targetHandle: "query",
      },
      {
        id: "loop-done",
        source: "q1",
        sourceHandle: "final_query",
        target: "emb",
        targetHandle: "query",
      },
    ],
    nodes,
    manifests
  );

  assert.equal(decorated[0].label, "retry");
  assert.equal(decorated[0].style?.stroke, "#f59e0b");
  assert.equal(decorated[0].style?.strokeDasharray, "6 4");
  assert.equal(decorated[1].label, "done");
});

test("Canvas registers DeletableEdge with cut/delete control and zero hardcoded hex colors", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const canvasSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/Canvas.tsx"),
    "utf8"
  );
  const edgeSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/DeletableEdge.tsx"),
    "utf8"
  );

  assert.match(canvasSrc, /edgeTypes=\{edgeTypes\}/);
  assert.match(canvasSrc, /default:\s*DeletableEdge/);
  assert.match(canvasSrc, /onEdgeMouseEnter=\{handleEdgeMouseEnter\}/);
  assert.match(edgeSrc, /deleteElements\(\{\s*edges:\s*\[\{\s*id\s*\}\]\s*\}\)/);
  assert.match(edgeSrc, /aria-label="Delete connection"/);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(edgeSrc), false);
});
