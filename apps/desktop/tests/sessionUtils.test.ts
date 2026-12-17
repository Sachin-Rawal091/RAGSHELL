import test from "node:test";
import assert from "node:assert/strict";
import type { Edge, Node } from "@xyflow/react";
import type { NodeManifest } from "../src/renderer/types";
import {
  MAX_PERSISTED_ANSWER_CHARS,
  MAX_PERSISTED_CHAT_TURNS,
  MAX_PERSISTED_INGESTION_RUNS,
  MAX_PERSISTED_SUMMARY_CHARS,
  UI_SESSION_STORAGE_KEY,
  clearStoredUiSession,
  loadStoredUiSession,
  parseStoredUiSession,
  rehydrateCanvasGraph,
  resolveRestoredModeRunStates,
  sanitizePersistedChatTurns,
  sanitizePersistedIngestionRuns,
  saveStoredUiSession,
  serializeCanvasGraph,
  serializeModeRunStates,
  type PersistedUiSessionV1,
  type StorageLike,
} from "../src/renderer/utils/sessionUtils";
import { createInitialModeRunStates, routeRunUpdate } from "../src/renderer/utils/modeRunState";

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

const sampleManifests: Record<string, NodeManifest> = {
  query_input: {
    id: "query_input",
    category: "io",
    inputs: [],
    outputs: [{ name: "query", type: "Query" }],
    config_schema: { type: "object", properties: {} },
    capabilities: [],
  },
  litellm_llm: {
    id: "litellm_llm",
    category: "llm",
    inputs: [{ name: "messages", type: "Messages" }],
    outputs: [{ name: "answer", type: "Answer" }],
    config_schema: { type: "object", properties: {} },
    capabilities: [],
  },
};

test("serializeCanvasGraph strips heavy manifest objects and transient callbacks while rehydrateCanvasGraph restores them cleanly", () => {
  const rawNodes: Node[] = [
    {
      id: "q",
      type: "customNode",
      position: { x: 40, y: 120 },
      data: {
        manifestId: "query_input",
        manifest: sampleManifests.query_input,
        config: {},
        indexStatus: "fresh",
        onDelete: () => {},
      },
    },
    {
      id: "llm",
      type: "customNode",
      position: { x: 320, y: 120 },
      data: {
        manifestId: "litellm_llm",
        manifest: sampleManifests.litellm_llm,
        config: { model: "gemini/gemini-2.5-flash" },
        runState: { status: "success", durationMs: 42 },
      },
    },
    {
      id: "removed_worker",
      type: "customNode",
      position: { x: 500, y: 200 },
      data: {
        manifestId: "custom_deleted_worker",
        config: {},
      },
    },
  ];
  const rawEdges: Edge[] = [
    {
      id: "e1",
      source: "q",
      sourceHandle: "query",
      target: "llm",
      targetHandle: "messages",
    },
    {
      id: "e_dangling",
      source: "llm",
      sourceHandle: "answer",
      target: "removed_worker",
      targetHandle: "in",
    },
  ];

  const serialized = serializeCanvasGraph(rawNodes, rawEdges);
  assert.equal("manifest" in serialized.nodes[0].data, false);
  assert.equal("onDelete" in serialized.nodes[0].data, false);
  assert.equal("runState" in serialized.nodes[1].data, false);
  assert.equal(serialized.nodes[1].data.config.model, "gemini/gemini-2.5-flash");

  const rehydrated = rehydrateCanvasGraph(serialized, sampleManifests);
  assert.deepEqual(rehydrated.missingNodeTypes, ["custom_deleted_worker"]);
  assert.equal(rehydrated.nodes.length, 2);
  assert.equal(rehydrated.nodes[1].data.manifest, sampleManifests.litellm_llm);
  assert.equal(rehydrated.edges.length, 1);
  assert.equal(rehydrated.edges[0].id, "e1");
  assert.ok(rehydrated.edges[0].markerEnd);
});

test("saveStoredUiSession and loadStoredUiSession roundtrip active workflow, page, tabs, modal, and compare state cleanly", () => {
  const storage = makeMemoryStorage();
  const session: PersistedUiSessionV1 = {
    version: 1,
    workflowId: "wf-custom-42",
    workflowName: "Hybrid Legal RAG",
    savedWorkflowName: "Hybrid Legal RAG",
    savedSignatures: { query: "sig-q", ingestion: "sig-i" },
    graphMode: "ingestion",
    viewMode: "run",
    selectedNodeId: "llm",
    activeCanvas: {
      nodes: [{ id: "q", type: "customNode", position: { x: 10, y: 20 }, data: { manifestId: "query_input", config: {} } }],
      edges: [],
    },
    queryCanvas: {
      nodes: [{ id: "q", type: "customNode", position: { x: 10, y: 20 }, data: { manifestId: "query_input", config: {} } }],
      edges: [],
    },
    ingestionCanvas: { nodes: [], edges: [] },
    leftRailTab: "data",
    runViewTab: "compare",
    openModal: "providers",
    workflowsModalTab: "saved",
    selectedProviderProfileId: "gemini_cloud",
    chatTurns: [
      { runId: "r1", query: "hello", answer: "world", status: "done", createdAt: 1000 },
      { runId: "r2", query: "streaming?", answer: "partial", status: "streaming", createdAt: 2000 },
    ],
    runSnapshot: null,
    lastRunId: "r1",
    compareState: {
      selectedNodeId: "rerank",
      overridesB: { rerank: { top_n: 5 } },
      selectedVariantId: "var-1",
      variantName: "Top 5 Variant",
      bypassCache: true,
      executionOrder: "ba",
      activeGroupId: "cmp-group-9",
      subTab: "sources",
    },
  };

  assert.equal(saveStoredUiSession(session, storage), true);
  assert.ok(storage.getItem(UI_SESSION_STORAGE_KEY));

  const restored = loadStoredUiSession(storage);
  assert.ok(restored);
  assert.equal(restored.workflowId, "wf-custom-42");
  assert.equal(restored.graphMode, "ingestion");
  assert.equal(restored.viewMode, "run");
  assert.equal(restored.leftRailTab, "data");
  assert.equal(restored.runViewTab, "compare");
  assert.equal(restored.openModal, "providers");
  assert.equal(restored.workflowsModalTab, "saved");
  assert.equal(restored.selectedProviderProfileId, "gemini_cloud");
  assert.equal(restored.selectedNodeId, "llm");
  assert.equal(restored.lastRunId, "r1");
  assert.equal(restored.compareState?.activeGroupId, "cmp-group-9");
  assert.equal(restored.compareState?.subTab, "sources");
  assert.equal(restored.compareState?.executionOrder, "ba");
  assert.equal(restored.chatTurns.length, 2);
  assert.equal(restored.chatTurns[0].status, "done");
  assert.equal(restored.chatTurns[1].status, "cancelled");
  assert.equal(restored.chatTurns[1].error, "Run interrupted by reload.");

  clearStoredUiSession(storage);
  assert.equal(loadStoredUiSession(storage), null);
});

test("parseStoredUiSession and storage helpers degrade safely on malformed payloads, wrong versions, and storage errors", () => {
  assert.equal(parseStoredUiSession(null), null);
  assert.equal(parseStoredUiSession("{bad json"), null);
  assert.equal(parseStoredUiSession(JSON.stringify({ version: 99 })), null);

  const manyTurns = Array.from({ length: MAX_PERSISTED_CHAT_TURNS + 15 }, (_, i) => ({
    runId: `r-${i}`,
    query: `q-${i}`,
    answer: `a-${i}`,
    status: "done",
  }));
  const bounded = sanitizePersistedChatTurns(manyTurns);
  assert.equal(bounded.length, MAX_PERSISTED_CHAT_TURNS);
  assert.equal(bounded[0].runId, "r-15");

  const brokenStorage: StorageLike = {
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => {
      throw new Error("SecurityError");
    },
  };
  assert.equal(loadStoredUiSession(brokenStorage), null);
  assert.doesNotThrow(() => clearStoredUiSession(brokenStorage));
});

test("modeRunStates persistence bounds payload sizes, preserves live streaming for reload reconciliation, and isolates modes", () => {
  const storage = makeMemoryStorage();
  const hugeAnswer = "x".repeat(MAX_PERSISTED_ANSWER_CHARS + 500);
  const hugeSummary = "y".repeat(MAX_PERSISTED_SUMMARY_CHARS + 300);

  let states = createInitialModeRunStates();
  states = routeRunUpdate(states, "query", {
    type: "request_launch",
    runId: "q-live-reload",
    kind: "primary",
    startedAt: 10,
  });
  states = routeRunUpdate(states, "query", {
    type: "launch_accepted",
    runId: "q-live-reload",
    snapshot: {
      runId: "q-live-reload",
      signature: "sig-q",
      mode: "query",
      nodes: [],
      edges: [],
      queryText: "active question",
    },
    submittedQuery: "active question",
    nodeCount: 2,
    startedAt: 11,
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "q-live-reload",
    event: { type: "token", data: hugeAnswer, seq: 9, timestamp: "t" },
  });
  states.query.draftQuery = "draft q";

  states.ingestion.ingestionRuns = Array.from(
    { length: MAX_PERSISTED_INGESTION_RUNS + 10 },
    (_, i) => ({
      runId: `ing-${i}`,
      startedAt: i,
      status: "done" as const,
      nodeCount: 4,
      summary: hugeSummary,
    })
  );
  states.ingestion.latestRunId = "ing-last";

  const persisted: PersistedUiSessionV1 = {
    version: 1,
    workflowId: "wf-1",
    workflowName: "WF",
    savedWorkflowName: "WF",
    savedSignatures: { query: "", ingestion: "" },
    graphMode: "query",
    viewMode: "run",
    selectedNodeId: null,
    activeCanvas: { nodes: [], edges: [] },
    queryCanvas: { nodes: [], edges: [] },
    ingestionCanvas: { nodes: [], edges: [] },
    initializedModes: { query: true, ingestion: false },
    leftRailTab: "components",
    runViewTab: "answer",
    openModal: null,
    workflowsModalTab: "templates",
    selectedProviderProfileId: "ollama_local",
    chatTurns: [{ runId: "legacy", query: "old", answer: "ignored", status: "done", createdAt: 1 }],
    runSnapshot: {
      runId: "bad-cross-mode",
      signature: "s",
      mode: "ingestion",
      nodes: [],
      edges: [],
      queryText: "",
    },
    lastRunId: "legacy",
    modeRunStates: serializeModeRunStates(states),
    compareState: null,
  };

  assert.equal(saveStoredUiSession(persisted, storage), true);
  const loaded = loadStoredUiSession(storage);
  assert.ok(loaded);
  assert.deepEqual(loaded.initializedModes, { query: true, ingestion: false });

  const restoredStates = resolveRestoredModeRunStates(loaded);
  assert.equal(restoredStates.query.chatTurns.length, 1);
  assert.equal(restoredStates.query.chatTurns[0].status, "streaming");
  assert.equal(restoredStates.query.chatTurns[0].answer.length, MAX_PERSISTED_ANSWER_CHARS);
  assert.equal(restoredStates.query.lastSeqByRunId["q-live-reload"], 9);
  assert.equal(restoredStates.query.draftQuery, "draft q");
  assert.equal(restoredStates.query.traceHydration, "idle");

  assert.equal(restoredStates.ingestion.ingestionRuns.length, MAX_PERSISTED_INGESTION_RUNS);
  assert.equal(
    restoredStates.ingestion.ingestionRuns[0].summary?.length,
    MAX_PERSISTED_SUMMARY_CHARS
  );
  assert.equal(sanitizePersistedIngestionRuns(null).length, 0);
});
