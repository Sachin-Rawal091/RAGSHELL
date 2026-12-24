import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { buildTraceModel } from "../src/renderer/utils/traceEventModel";
import {
  deriveNodeRunStatesFromTrace,
  getNodeStatusMeta,
  resolveNodeContainerClassName,
} from "../src/renderer/utils/nodeVisualUtils";
import type { RunEvent } from "../src/renderer/types";

const GRAPH_NODES = ["query", "embed", "dense", "bm25", "hybrid", "llm", "out"];

test("deriveNodeRunStatesFromTrace maps live, cached, success, and waiting states consistently with Trace", () => {
  const events: RunEvent[] = [
    { seq: 1, type: "started", node_id: "query", timestamp: "2026-12-21T10:00:00.000Z" },
    { seq: 2, type: "finished", node_id: "query", timestamp: "2026-12-21T10:00:00.002Z", data: { duration_ms: 2 } },
    { seq: 3, type: "started", node_id: "embed", timestamp: "2026-12-21T10:00:00.003Z" },
    { seq: 4, type: "finished", node_id: "embed", timestamp: "2026-12-21T10:00:00.004Z", data: { duration_ms: 0, cache_hit: true, original_duration_ms: 40 } },
    { seq: 5, type: "started", node_id: "llm", timestamp: "2026-12-21T10:00:00.050Z" },
    { seq: 6, type: "token", node_id: "llm", timestamp: "2026-12-21T10:00:01.850Z", data: "Hello" },
  ];

  const model = buildTraceModel(events, { expectedNodeIds: GRAPH_NODES });
  const states = deriveNodeRunStatesFromTrace(model);

  assert.equal(states.query.status, "success");
  assert.equal(states.query.durationMs, 2);

  assert.equal(states.embed.status, "cached");
  assert.equal(states.embed.durationMs, 0);
  assert.equal(states.embed.originalDurationMs, 40);

  assert.equal(states.llm.status, "running");
  assert.equal(states.llm.durationMs, 1800);

  // Unstarted waiting nodes map cleanly to "idle" (no invented "queued" status)
  assert.equal(states.out.status, "idle");
  assert.equal(states.dense.status, "idle");
});

test("deriveNodeRunStatesFromTrace protects error status against late finished and marks downstream skipped", () => {
  const events: RunEvent[] = [
    { seq: 3, type: "started", node_id: "llm", timestamp: "2026-12-21T10:00:00.000Z" },
    { seq: 5, type: "finished", node_id: "llm", timestamp: "2026-12-21T10:00:31.000Z", data: { duration_ms: 31000 } },
    { seq: 4, type: "error", node_id: "llm", timestamp: "2026-12-21T10:00:30.100Z", data: { error: "timeout after 30s" } },
    { seq: 1, type: "started", node_id: "query", timestamp: "2026-12-21T10:00:00.000Z" },
    { seq: 2, type: "finished", node_id: "query", timestamp: "2026-12-21T10:00:00.002Z", data: { duration_ms: 2 } },
  ];

  const model = buildTraceModel(events, { expectedNodeIds: ["query", "llm", "out"] });
  const states = deriveNodeRunStatesFromTrace(model);

  assert.equal(states.query.status, "success");
  assert.equal(states.llm.status, "error");
  assert.equal(states.llm.error, "timeout after 30s");
  assert.equal(states.llm.durationMs, 30100);
  assert.equal(states.out.status, "skipped");
});

test("deriveNodeRunStatesFromTrace marks running and unstarted nodes skipped on cancelled runs", () => {
  const events: RunEvent[] = [
    { seq: 1, type: "started", node_id: "query", timestamp: "2026-12-21T10:00:00Z" },
    { seq: 2, type: "finished", node_id: "query", timestamp: "2026-12-21T10:00:01Z", data: { duration_ms: 3 } },
    { seq: 3, type: "started", node_id: "llm", timestamp: "2026-12-21T10:00:02Z" },
    { seq: 4, type: "error", timestamp: "2026-12-21T10:00:05Z", data: "Run cancelled by user" },
  ];

  const model = buildTraceModel(events, { expectedNodeIds: ["query", "llm", "out"] });
  const states = deriveNodeRunStatesFromTrace(model);

  assert.equal(states.query.status, "success");
  assert.equal(states.llm.status, "skipped");
  assert.equal(states.out.status, "skipped");
});

test("getNodeStatusMeta pairs every non-idle runtime state with a label and class, orthogonal to selection", () => {
  assert.equal(getNodeStatusMeta(undefined), null);
  assert.equal(getNodeStatusMeta({ status: "idle" }), null);

  assert.deepEqual(getNodeStatusMeta({ status: "running" }), {
    status: "running",
    label: "Running",
    statusClass: "is-running",
  });
  assert.deepEqual(getNodeStatusMeta({ status: "success" }), {
    status: "success",
    label: "Done",
    statusClass: "is-success",
  });
  assert.deepEqual(getNodeStatusMeta({ status: "cached" }), {
    status: "cached",
    label: "Cached",
    statusClass: "is-cached",
  });
  assert.deepEqual(getNodeStatusMeta({ status: "error" }), {
    status: "error",
    label: "Error",
    statusClass: "is-error",
  });
  assert.deepEqual(getNodeStatusMeta({ status: "skipped" }), {
    status: "skipped",
    label: "Skipped",
    statusClass: "is-skipped",
  });

  // Selection ring must remain orthogonal to runtime status class
  const cls = resolveNodeContainerClassName({ status: "error" }, true);
  assert.match(cls, /\brs-node\b/);
  assert.match(cls, /\bis-error\b/);
  assert.match(cls, /\bis-selected\b/);
  assert.match(resolveNodeContainerClassName({ status: "running" }, false), /\bragshell-node-running\b/);
});

test("CustomNode.tsx and nodeVisualUtils.ts use CSS variables exclusively with zero hardcoded hex values", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const nodePath = path.join(desktopRoot, "src/renderer/components/CustomNode.tsx");
  const helperPath = path.join(desktopRoot, "src/renderer/utils/nodeVisualUtils.ts");
  const nodeSrc = fs.readFileSync(nodePath, "utf8");
  const helperSrc = fs.readFileSync(helperPath, "utf8");

  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  assert.equal(hexPattern.test(nodeSrc), false, "CustomNode.tsx must not contain hardcoded hex colors");
  assert.equal(hexPattern.test(helperSrc), false, "nodeVisualUtils.ts must not contain hardcoded hex colors");
  assert.match(nodeSrc, /resolveNodeContainerClassName/);
  assert.match(nodeSrc, /getNodeStatusMeta/);
});
