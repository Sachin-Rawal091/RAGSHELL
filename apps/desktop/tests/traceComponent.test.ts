import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  buildTraceModel,
  formatTraceDuration,
  getDefaultExpandedNodeIds,
} from "../src/renderer/utils/traceEventModel";
import type { NodeRun, RunEvent } from "../src/renderer/types";

const GRAPH_NODES = ["query", "embed", "dense", "bm25", "hybrid", "llm", "out"];

test("buildTraceModel handles normal live streaming run with cached node and waiting counter", () => {
  const events: RunEvent[] = [
    { seq: 1, type: "started", node_id: "query", timestamp: "2026-12-21T10:00:00.000Z", data: { inputs: { query: "refund?" } } },
    { seq: 2, type: "finished", node_id: "query", timestamp: "2026-12-21T10:00:00.002Z", data: { duration_ms: 2 } },
    { seq: 3, type: "started", node_id: "embed", timestamp: "2026-12-21T10:00:00.003Z" },
    { seq: 4, type: "finished", node_id: "embed", timestamp: "2026-12-21T10:00:00.003Z", data: { duration_ms: 0, cache_hit: true, original_duration_ms: 40 } },
    { seq: 5, type: "started", node_id: "dense", timestamp: "2026-12-21T10:00:00.004Z" },
    { seq: 6, type: "started", node_id: "bm25", timestamp: "2026-12-21T10:00:00.004Z" },
    { seq: 7, type: "finished", node_id: "dense", timestamp: "2026-12-21T10:00:00.035Z", data: { duration_ms: 31 } },
    { seq: 8, type: "finished", node_id: "bm25", timestamp: "2026-12-21T10:00:00.028Z", data: { duration_ms: 24 } },
    { seq: 9, type: "started", node_id: "hybrid", timestamp: "2026-12-21T10:00:00.036Z" },
    { seq: 10, type: "finished", node_id: "hybrid", timestamp: "2026-12-21T10:00:00.047Z", data: { duration_ms: 11 } },
    { seq: 11, type: "started", node_id: "llm", timestamp: "2026-12-21T10:00:00.048Z", data: { inputs: { messages: 2 } } },
    { seq: 12, type: "token", node_id: "llm", timestamp: "2026-12-21T10:00:00.200Z", data: "Based on " },
    { seq: 13, type: "token", node_id: "llm", timestamp: "2026-12-21T10:00:00.400Z", data: { token: "the sources." } },
  ];

  const model = buildTraceModel(events, { expectedNodeIds: GRAPH_NODES });
  assert.equal(model.runStatus, "running");
  assert.equal(model.completedCount, 5);
  assert.equal(model.cachedCount, 1);
  assert.equal(model.runningCount, 1);
  assert.equal(model.waitingCount, 1);
  assert.equal(model.totalNodes, 7);
  assert.equal(model.headline, "Running 6 of 7");
  assert.equal(model.totalDoneDurationMs, 68);

  const embedRow = model.rows.find((r) => r.nodeId === "embed");
  assert.equal(embedRow?.status, "cached");
  assert.equal(embedRow?.originalDurationMs, 40);

  const llmRow = model.rows.find((r) => r.nodeId === "llm");
  assert.equal(llmRow?.status, "running");
  assert.equal(llmRow?.streamText, "Based on the sources.");
  assert.equal(llmRow?.tokenCount, 2);
  assert.equal(llmRow?.durationMs, 352);

  const outRow = model.rows.find((r) => r.nodeId === "out");
  assert.equal(outRow?.status, "waiting");

  const defaultExpanded = getDefaultExpandedNodeIds(model);
  assert.equal(defaultExpanded.has("llm"), true);
});

test("buildTraceModel handles failed run, marks unstarted downstream nodes skipped, and auto-expands failed node", () => {
  const events: RunEvent[] = [
    { seq: 1, type: "started", node_id: "query", timestamp: "2026-12-21T10:00:00Z" },
    { seq: 2, type: "finished", node_id: "query", timestamp: "2026-12-21T10:00:01Z", data: { duration_ms: 2 } },
    { seq: 3, type: "started", node_id: "llm", timestamp: "2026-12-21T10:00:02Z" },
    { seq: 4, type: "error", node_id: "llm", timestamp: "2026-12-21T10:00:32Z", data: "Error: timeout after 30s" },
    // Late non-error finished event must NEVER overwrite error state
    { seq: 5, type: "finished", node_id: "llm", timestamp: "2026-12-21T10:00:33Z", data: { duration_ms: 30000 } },
    { seq: 6, type: "finished", timestamp: "2026-12-21T10:00:33Z" },
  ];

  const model = buildTraceModel(events, { expectedNodeIds: ["query", "llm", "out"] });
  assert.equal(model.runStatus, "error");
  assert.equal(model.failedNodeId, "llm");
  assert.equal(model.headline, "Failed at llm");
  assert.equal(model.rows.find((r) => r.nodeId === "llm")?.status, "error");
  assert.equal(model.rows.find((r) => r.nodeId === "llm")?.error, "Error: timeout after 30s");
  assert.equal(model.rows.find((r) => r.nodeId === "llm")?.durationMs, 30000);
  assert.equal(model.rows.find((r) => r.nodeId === "out")?.status, "skipped");
  assert.equal(model.skippedCount, 1);

  const defaultExpanded = getDefaultExpandedNodeIds(model);
  assert.equal(defaultExpanded.has("llm"), true);
});

test("buildTraceModel handles cancelled runs cleanly", () => {
  const events: RunEvent[] = [
    { seq: 1, type: "started", node_id: "query", timestamp: "2026-12-21T10:00:00Z" },
    { seq: 2, type: "finished", node_id: "query", timestamp: "2026-12-21T10:00:01Z", data: { duration_ms: 3 } },
    { seq: 3, type: "started", node_id: "llm", timestamp: "2026-12-21T10:00:02Z" },
    { seq: 4, type: "error", timestamp: "2026-12-21T10:00:05Z", data: "Run cancelled by user" },
  ];

  const model = buildTraceModel(events, { expectedNodeIds: ["query", "llm", "out"] });
  assert.equal(model.runStatus, "cancelled");
  assert.equal(model.headline, "Cancelled (1 of 3 done)");
  assert.equal(model.rows.find((r) => r.nodeId === "query")?.status, "success");
  assert.equal(model.rows.find((r) => r.nodeId === "llm")?.status, "skipped");
  assert.equal(model.rows.find((r) => r.nodeId === "out")?.status, "skipped");
  assert.equal(model.runningCount, 0);
});

test("buildTraceModel sorts out-of-order events by seq and deduplicates duplicate seq", () => {
  const outOfOrder: RunEvent[] = [
    { seq: 5, type: "finished", node_id: "embed", timestamp: "2026-12-21T10:00:04Z", data: { duration_ms: 40 } },
    { seq: 2, type: "finished", node_id: "query", timestamp: "2026-12-21T10:00:01Z", data: { duration_ms: 2 } },
    { seq: 3, type: "token", node_id: "llm", timestamp: "2026-12-21T10:00:02Z", data: "world" },
    // Duplicate seq=3 should be ignored (must not double count)
    { seq: 3, type: "token", node_id: "llm", timestamp: "2026-12-21T10:00:02Z", data: "world" },
    { seq: 1, type: "started", node_id: "query", timestamp: "2026-12-21T10:00:00Z" },
    { seq: 4, type: "started", node_id: "embed", timestamp: "2026-12-21T10:00:03Z" },
    { seq: 6, type: "token", node_id: "llm", timestamp: "2026-12-21T10:00:05Z", data: "!" },
  ];

  const model = buildTraceModel(outOfOrder);
  assert.deepEqual(
    model.rows.map((r) => r.nodeId),
    ["query", "llm", "embed"]
  );
  assert.equal(model.rows.find((r) => r.nodeId === "query")?.status, "success");
  assert.equal(model.rows.find((r) => r.nodeId === "embed")?.status, "success");
  assert.equal(model.rows.find((r) => r.nodeId === "llm")?.streamText, "world!");
  assert.equal(model.rows.find((r) => r.nodeId === "llm")?.tokenCount, 2);
  assert.equal(model.dedupedEventCount, 6);
});

test("buildTraceModel hydrates from NodeRun records and formats durations cleanly", () => {
  const nodeRuns: NodeRun[] = [
    { id: "nr1", run_id: "r1", node_id: "query", duration_ms: 2.1, inputs: { query: "hi" }, outputs: { query: "hi" } },
    { id: "nr2", run_id: "r1", node_id: "embed", duration_ms: 0, cache_hit: true, original_duration_ms: 38.4 },
    { id: "nr3", run_id: "r1", node_id: "out", duration_ms: 0, cache_key: "skipped:branch" },
  ];

  const model = buildTraceModel([], { nodeRuns });
  assert.equal(model.runStatus, "done");
  assert.equal(model.completedCount, 2);
  assert.equal(model.cachedCount, 1);
  assert.equal(model.skippedCount, 1);
  assert.equal(formatTraceDuration(2.1), "2ms");
  assert.equal(formatTraceDuration(1840), "1.8s");
  assert.equal(formatTraceDuration(undefined), "—");
});

test("buildTraceModel does not downgrade a completed loop node to skipped on late loop-exit skip", () => {
  const events: RunEvent[] = [
    { seq: 1, type: "started", node_id: "qt", timestamp: "2026-12-24T04:00:00.000Z" },
    { seq: 2, type: "finished", node_id: "qt", timestamp: "2026-12-24T04:00:01.000Z", data: { duration_ms: 1055, iteration: 1 } },
    { seq: 3, type: "started", node_id: "qt", timestamp: "2026-12-24T04:00:02.000Z", data: { iteration: 2 } },
    { seq: 4, type: "finished", node_id: "qt", timestamp: "2026-12-24T04:00:03.300Z", data: { duration_ms: 1315, iteration: 2 } },
    { seq: 5, type: "finished", node_id: "qt", timestamp: "2026-12-24T04:00:04.000Z", data: { skipped: true, duration_ms: 0, iteration: 3 } },
  ];

  const model = buildTraceModel(events, { expectedNodeIds: ["qt"] });
  const qtRow = model.rows.find((r) => r.nodeId === "qt");
  assert.equal(qtRow?.status, "success");
  assert.equal(qtRow?.durationMs, 1315);
  assert.equal(model.skippedCount, 0);
});

test("Trace component uses CSS variables exclusively with zero hardcoded hex values", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const tracePath = path.join(desktopRoot, "src/renderer/components/Trace.tsx");
  const modelPath = path.join(desktopRoot, "src/renderer/utils/traceEventModel.ts");
  const traceSrc = fs.readFileSync(tracePath, "utf8");
  const modelSrc = fs.readFileSync(modelPath, "utf8");

  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  assert.equal(hexPattern.test(traceSrc), false, "Trace.tsx must not contain hardcoded hex colors");
  assert.equal(hexPattern.test(modelSrc), false, "traceEventModel.ts must not contain hardcoded hex colors");
  assert.match(traceSrc, /export const Trace:/);
  assert.match(traceSrc, /Retry node/);
  assert.match(traceSrc, /Open config/);
});
