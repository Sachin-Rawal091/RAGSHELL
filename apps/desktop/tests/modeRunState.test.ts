import assert from "node:assert/strict";
import test from "node:test";
import type { Edge, Node } from "@xyflow/react";

import type { NodeManifest, RunFlowSnapshot } from "../src/renderer/types";
import {
  GraphSerializationError,
  buildGraphDefinition,
  clearModePresentationHistory,
  createDefaultQueryGraph,
  createInitialModeRunStates,
  getExecutionStatus,
  isModeBusy,
  mapNodeRunsToStates,
  routeRunUpdate,
} from "../src/renderer/utils/modeRunState";

const sampleNodes: Node[] = [
  {
    id: "q",
    type: "customNode",
    position: { x: 0, y: 0 },
    data: {
      manifestId: "query_input",
      manifest: { id: "query_input" },
      indexStatus: "fresh",
      runState: { status: "running" },
      onDelete: () => {},
      config: { opt: undefined, valid: "ok", arr: [1, "a", true, null] },
    },
  },
];

const sampleEdges: Edge[] = [];

function makeSnapshot(runId: string, mode: "query" | "ingestion", queryText = ""): RunFlowSnapshot {
  return {
    runId,
    signature: `sig-${mode}`,
    mode,
    nodes: [{ id: "n1", label: "n1", type: "query_input" }],
    edges: [],
    queryText,
    workflowId: "wf-1",
    workflowName: "Test Flow",
  };
}

test("routeRunUpdate isolates ingestion and query slices and preserves untouched referential identity", () => {
  let states = createInitialModeRunStates();
  const initialQueryRef = states.query;

  states = routeRunUpdate(states, "ingestion", {
    type: "request_launch",
    runId: "ing-1",
    kind: "primary",
    startedAt: 100,
  });
  assert.equal(states.query, initialQueryRef);
  assert.equal(isModeBusy(states.ingestion), true);
  assert.equal(isModeBusy(states.query), false);
  assert.equal(getExecutionStatus(states.ingestion), "launching");
  assert.equal(states.ingestion.traceHydration, "none");

  states = routeRunUpdate(states, "ingestion", {
    type: "launch_accepted",
    runId: "ing-1",
    snapshot: makeSnapshot("ing-1", "ingestion"),
    submittedQuery: "",
    nodeCount: 4,
    startedAt: 105,
  });
  assert.equal(states.query, initialQueryRef);
  assert.equal(states.query.runSnapshot, null);
  assert.equal(states.query.chatTurns.length, 0);
  assert.equal(states.ingestion.ingestionRuns.length, 1);
  assert.equal(states.ingestion.ingestionRuns[0].status, "running");
  assert.equal(getExecutionStatus(states.ingestion), "running");

  states = routeRunUpdate(states, "ingestion", {
    type: "details_loaded",
    runId: "ing-1",
    details: {
      run: { id: "ing-1", status: "finished" },
      node_runs: [
        {
          id: "nr1",
          run_id: "ing-1",
          node_id: "st_ing",
          outputs: { indexed_count: 12 },
          duration_ms: 42,
        },
      ],
    },
  });
  assert.equal(states.query, initialQueryRef);
  assert.equal(isModeBusy(states.ingestion), false);
  assert.equal(states.ingestion.ingestionRuns[0].status, "done");
  assert.equal(states.ingestion.ingestionRuns[0].summary, "Indexed 12 chunk(s)");
  assert.equal(states.ingestion.traceHydration, "ready");
});

test("routeRunUpdate rejects stale events and delayed cancel rejections after newer or finished runs", () => {
  let states = createInitialModeRunStates();
  states = routeRunUpdate(states, "query", {
    type: "request_launch",
    runId: "run-a",
    kind: "primary",
    startedAt: 100,
  });
  states = routeRunUpdate(states, "query", {
    type: "launch_accepted",
    runId: "run-a",
    snapshot: makeSnapshot("run-a", "query", "first"),
    submittedQuery: "first",
    nodeCount: 1,
    startedAt: 101,
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "run-a",
    event: {
      type: "finished",
      data: { run_id: "run-a" },
      seq: 2,
      timestamp: "2026-01-01T00:00:00Z",
    },
  });
  assert.equal(isModeBusy(states.query), false);

  // Delayed cancel rejection for run-a must not mutate terminal run-a
  const beforeDelayedCancel = states;
  states = routeRunUpdate(states, "query", {
    type: "cancel_rejected",
    runId: "run-a",
    note: "Too late",
  });
  assert.equal(states, beforeDelayedCancel);

  // Start run-b; stale events/details from run-a cannot pollute run-b
  states = routeRunUpdate(states, "query", {
    type: "request_launch",
    runId: "run-b",
    kind: "primary",
    startedAt: 200,
  });
  states = routeRunUpdate(states, "query", {
    type: "launch_accepted",
    runId: "run-b",
    snapshot: makeSnapshot("run-b", "query", "second"),
    submittedQuery: "second",
    nodeCount: 1,
    startedAt: 201,
  });
  const beforeStaleA = states;
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "run-a",
    event: {
      type: "token",
      data: "STALE_A",
      seq: 99,
      timestamp: "2026-01-01T00:00:01Z",
    },
  });
  assert.equal(states, beforeStaleA);
  states = routeRunUpdate(states, "query", {
    type: "details_loaded",
    runId: "run-a",
    details: { run: { id: "run-a", status: "finished" }, node_runs: [] },
  });
  assert.equal(states, beforeStaleA);
});

test("buildGraphDefinition strips transient React Flow metadata and rejects invalid non-JSON values", () => {
  const valid = buildGraphDefinition({
    nodes: sampleNodes,
    edges: sampleEdges,
    workflowId: "wf-clean",
    workflowName: "Clean",
  });
  assert.deepEqual(valid.nodes[0].config, { valid: "ok", arr: [1, "a", true, null] });
  assert.equal("onDelete" in valid.nodes[0], false);

  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  assert.throws(
    () =>
      buildGraphDefinition({
        nodes: [
          {
            id: "bad_circ",
            type: "customNode",
            position: { x: 0, y: 0 },
            data: { manifestId: "litellm_llm", config: circular },
          },
        ],
        edges: [],
        workflowId: "wf",
        workflowName: "wf",
      }),
    (err: unknown) => err instanceof GraphSerializationError && err.nodeId === "bad_circ"
  );

  for (const [label, badConfig] of [
    ["NaN", { temp: Number.NaN }],
    ["function", { handler: () => "hi" }],
    ["Date", { ts: new Date() }],
  ] as const) {
    assert.throws(
      () =>
        buildGraphDefinition({
          nodes: [
            {
              id: `bad_${label}`,
              type: "customNode",
              position: { x: 0, y: 0 },
              data: { manifestId: "litellm_llm", config: badConfig as Record<string, unknown> },
            },
          ],
          edges: [],
          workflowId: "wf",
          workflowName: "wf",
        }),
      GraphSerializationError
    );
  }
});

test("clearModePresentationHistory preserves background runs and stops deleted turn resurrection", () => {
  let states = createInitialModeRunStates();
  states = routeRunUpdate(states, "query", {
    type: "request_launch",
    runId: "q-live",
    kind: "primary",
    startedAt: 100,
  });
  states = routeRunUpdate(states, "query", {
    type: "launch_accepted",
    runId: "q-live",
    snapshot: makeSnapshot("q-live", "query", "live q"),
    submittedQuery: "live q",
    nodeCount: 1,
    startedAt: 101,
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "q-live",
    event: { type: "token", data: "Hello ", seq: 1, timestamp: "2026-01-01T00:00:00Z" },
  });

  states = clearModePresentationHistory(states, "query");
  assert.equal(states.query.chatTurns.length, 0);
  assert.equal(states.query.streamingAnswer, "");
  assert.equal(isModeBusy(states.query), true);
  assert.ok(states.query.activeRunNotice?.includes("background"));

  // Subsequent tokens for cleared live run update trace seqs but do not resurrect cleared chat bubble
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "q-live",
    event: { type: "token", data: "world!", seq: 2, timestamp: "2026-01-01T00:00:01Z" },
  });
  assert.equal(states.query.chatTurns.length, 0);
  assert.equal(states.query.lastSeqByRunId["q-live"], 2);
});

test("active primary run keeps mode busy and reset_for_loaded_workflow respects busy runs", () => {
  let states = createInitialModeRunStates();
  states = routeRunUpdate(states, "query", {
    type: "request_launch",
    runId: "primary-1",
    kind: "primary",
    startedAt: 1,
  });
  states = routeRunUpdate(states, "query", {
    type: "launch_accepted",
    runId: "primary-1",
    snapshot: {
      runId: "primary-1",
      signature: "sig-1",
      mode: "query",
      nodes: [],
      edges: [],
      queryText: "hello",
    },
    submittedQuery: "hello",
    nodeCount: 2,
    startedAt: 2,
  });
  assert.equal(isModeBusy(states.query), true);

  // Loading another workflow while busy preserves running lock and sets notice
  states = routeRunUpdate(states, "query", {
    type: "reset_for_loaded_workflow",
    preserveIfBusy: true,
  });
  assert.equal(isModeBusy(states.query), true);
  assert.ok(states.query.activeRunNotice);

  // Run finishes -> unlocks cleanly
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "primary-1",
    event: { type: "finished", data: { status: "finished" }, seq: 1, timestamp: "t" },
  });
  assert.equal(isModeBusy(states.query), false);
});

test("createDefaultQueryGraph creates connected default query pipeline", () => {
  const m: Record<string, NodeManifest> = {
    query_input: { id: "query_input", category: "io", inputs: [], outputs: [{ name: "query", type: "Query" }], config_schema: {}, capabilities: [] },
    litellm_embedder: { id: "litellm_embedder", category: "embedder", inputs: [{ name: "query", type: "Query" }], outputs: [{ name: "embeddings", type: "Embeddings" }], config_schema: {}, capabilities: [] },
    vector_retriever: { id: "vector_retriever", category: "retriever", inputs: [{ name: "embeddings", type: "Embeddings" }], outputs: [{ name: "context", type: "Context" }], config_schema: {}, capabilities: [] },
    prompt_template: { id: "prompt_template", category: "prompt", inputs: [{ name: "query", type: "Query" }, { name: "context", type: "Context" }], outputs: [{ name: "messages", type: "Messages" }], config_schema: {}, capabilities: [] },
    litellm_llm: { id: "litellm_llm", category: "llm", inputs: [{ name: "messages", type: "Messages" }], outputs: [{ name: "answer", type: "Answer" }], config_schema: {}, capabilities: [] },
    output: { id: "output", category: "io", inputs: [{ name: "answer", type: "Answer" }], outputs: [{ name: "answer", type: "Answer" }], config_schema: {}, capabilities: [] },
  };
  const g = createDefaultQueryGraph(m);
  assert.equal(g.nodes.length, 6);
  assert.equal(g.edges.length, 6);
});

test("launch_accepted with recordChatTurn: false keeps chatTurns and draftQuery untouched while updating trace", () => {
  let states = createInitialModeRunStates();
  // First turn explicitly submitted from Chat
  states = routeRunUpdate(states, "query", {
    type: "request_launch",
    runId: "chat-run-1",
    kind: "primary",
    startedAt: 100,
  });
  states = routeRunUpdate(states, "query", {
    type: "launch_accepted",
    runId: "chat-run-1",
    snapshot: makeSnapshot("chat-run-1", "query", "what is standard iq ?"),
    submittedQuery: "what is standard iq ?",
    nodeCount: 1,
    startedAt: 101,
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "chat-run-1",
    event: { type: "token", data: "StandardIQ answer", seq: 1, timestamp: "t1" },
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "chat-run-1",
    event: { type: "finished", data: { status: "finished" }, seq: 2, timestamp: "t2" },
  });
  states = routeRunUpdate(states, "query", {
    type: "set_draft_query",
    draftQuery: "unsent follow-up",
  });
  assert.equal(states.query.chatTurns.length, 1);

  // Canvas Run executes with recordChatTurn: false
  states = routeRunUpdate(states, "query", {
    type: "request_launch",
    runId: "canvas-run-2",
    kind: "primary",
    startedAt: 200,
  });
  states = routeRunUpdate(states, "query", {
    type: "launch_accepted",
    runId: "canvas-run-2",
    snapshot: makeSnapshot("canvas-run-2", "query", "what is standard iq ?"),
    submittedQuery: "what is standard iq ?",
    recordChatTurn: false,
    nodeCount: 1,
    startedAt: 201,
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "canvas-run-2",
    event: { type: "started", node_id: "q", seq: 1, timestamp: "t3" },
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "canvas-run-2",
    event: { type: "token", data: "canvas stream", seq: 2, timestamp: "t4" },
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "canvas-run-2",
    event: { type: "finished", data: { status: "finished" }, seq: 3, timestamp: "t5" },
  });

  // Chat history & unsent draft are completely untouched
  assert.equal(states.query.chatTurns.length, 1);
  assert.equal(states.query.chatTurns[0].runId, "chat-run-1");
  assert.equal(states.query.chatTurns[0].answer, "StandardIQ answer");
  assert.equal(states.query.draftQuery, "unsent follow-up");
  // While live trace & canvas run state updated normally
  assert.equal(states.query.latestRunId, "canvas-run-2");
  assert.equal(states.query.events.length, 3);
  assert.equal(states.query.streamingAnswer, "canvas stream");
});

test("mapNodeRunsToStates and live ws_event do not downgrade executed nodes to skipped on loop exit", () => {
  const mapped = mapNodeRunsToStates([
    { id: "nr1", run_id: "r1", node_id: "qt", iteration: 1, duration_ms: 1055, outputs: { query: "q1" } },
    { id: "nr2", run_id: "r1", node_id: "qt", iteration: 2, duration_ms: 1315, outputs: { query: "q2" } },
    { id: "nr3", run_id: "r1", node_id: "qt", iteration: 3, duration_ms: 0, cache_key: "skipped:qt:3", outputs: { __skipped__: true } },
    { id: "nr4", run_id: "r1", node_id: "never", iteration: 1, duration_ms: 0, cache_key: "skipped:never:1", outputs: { __skipped__: true } },
  ]);
  assert.equal(mapped.qt.status, "success");
  assert.equal(mapped.qt.durationMs, 1315);
  assert.equal(mapped.never.status, "skipped");

  let states = createInitialModeRunStates();
  states = routeRunUpdate(states, "query", { type: "request_launch", runId: "r-loop", kind: "primary", startedAt: 1 });
  states = routeRunUpdate(states, "query", {
    type: "launch_accepted",
    runId: "r-loop",
    snapshot: makeSnapshot("r-loop", "query", "test"),
    submittedQuery: "test",
    nodeCount: 2,
    startedAt: 2,
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "r-loop",
    event: { seq: 1, type: "finished", node_id: "qt", data: { duration_ms: 900, iteration: 1 }, timestamp: "t1" },
  });
  states = routeRunUpdate(states, "query", {
    type: "ws_event",
    runId: "r-loop",
    event: { seq: 2, type: "finished", node_id: "qt", data: { skipped: true, duration_ms: 0, iteration: 2 }, timestamp: "t2" },
  });
  assert.equal(states.query.nodeRunStates.qt.status, "success");
  assert.equal(states.query.nodeRunStates.qt.durationMs, 900);
});
