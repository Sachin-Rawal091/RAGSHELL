import assert from "node:assert/strict";
import test from "node:test";
import type { Edge, Node } from "@xyflow/react";

import {
  applyRedo,
  applyUndo,
  computeGraphDirtySignature,
  MAX_CANVAS_HISTORY,
  pushHistorySnapshot,
  shouldIgnoreUndoShortcutTarget,
} from "../src/renderer/utils/historyUtils";
import {
  filterWorkflowSummaries,
  filterWorkflowTemplates,
  formatWorkflowUpdatedTime,
  normalizeWorkflowName,
} from "../src/renderer/utils/workflowUtils";

function makeNode(id: string, x = 0, label = "n"): Node {
  return {
    id,
    type: "customNode",
    position: { x, y: 0 },
    data: { manifestId: "stub_llm", config: { prefix: label }, selected: false },
  };
}

function makeEdge(id: string, source: string, target: string): Edge {
  return { id, source, target, sourceHandle: "out", targetHandle: "in" };
}

test("historyUtils ignores selection-only changes, bounds stack to 50, and supports undo/redo", () => {
  assert.equal(MAX_CANVAS_HISTORY, 50);

  const n1 = makeNode("n1", 10, "A");
  const n1Selected = { ...n1, selected: true, data: { ...n1.data, runState: { status: "running" } } };
  const s1 = computeGraphDirtySignature([n1], [], "Flow A");
  const s1Sel = computeGraphDirtySignature([n1Selected], [], "Flow A");
  assert.equal(s1, s1Sel);

  let history = { past: [], future: [] } as ReturnType<typeof pushHistorySnapshot>;
  // Pushing identical structure is a no-op
  history = pushHistorySnapshot(history, { nodes: [n1], edges: [] }, { nodes: [n1Selected], edges: [] });
  assert.equal(history.past.length, 0);

  // Push 55 sequential edits -> bounded at MAX_CANVAS_HISTORY (50)
  let prevNodes = [makeNode("n0", 0)];
  let prevEdges: Edge[] = [];
  for (let i = 1; i <= 55; i += 1) {
    const nextNodes = [...prevNodes, makeNode(`n${i}`, i * 20)];
    const nextEdges = [...prevEdges, makeEdge(`e${i}`, `n${i - 1}`, `n${i}`)];
    history = pushHistorySnapshot(
      history,
      { nodes: prevNodes, edges: prevEdges },
      { nodes: nextNodes, edges: nextEdges }
    );
    prevNodes = nextNodes;
    prevEdges = nextEdges;
  }
  assert.equal(history.past.length, 50);
  assert.equal(history.future.length, 0);

  // Undo moves step to future cleanly and restores prior node count
  const undone = applyUndo(history, { nodes: prevNodes, edges: prevEdges });
  assert.ok(undone);
  assert.equal(undone.snapshot.nodes.length, 55);
  assert.equal(undone.history.past.length, 49);
  assert.equal(undone.history.future.length, 1);

  // Redo restores step back
  const redone = applyRedo(undone.history, undone.snapshot);
  assert.ok(redone);
  assert.equal(redone.snapshot.nodes.length, 56);
  assert.equal(redone.history.past.length, 50);
  assert.equal(redone.history.future.length, 0);

  // New edit clears redo future branch cleanly
  const branched = pushHistorySnapshot(
    undone.history,
    undone.snapshot,
    { nodes: [...undone.snapshot.nodes, makeNode("branch")], edges: undone.snapshot.edges }
  );
  assert.equal(branched.future.length, 0);
});

test("shouldIgnoreUndoShortcutTarget protects form fields and contentEditable elements", () => {
  assert.equal(shouldIgnoreUndoShortcutTarget({ tagName: "INPUT" } as unknown as EventTarget), true);
  assert.equal(shouldIgnoreUndoShortcutTarget({ tagName: "TEXTAREA" } as unknown as EventTarget), true);
  assert.equal(shouldIgnoreUndoShortcutTarget({ tagName: "SELECT" } as unknown as EventTarget), true);
  assert.equal(
    shouldIgnoreUndoShortcutTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget),
    true
  );
  assert.equal(
    shouldIgnoreUndoShortcutTarget({ tagName: "DIV", isContentEditable: false } as unknown as EventTarget),
    false
  );
  assert.equal(shouldIgnoreUndoShortcutTarget(null), false);
});

test("workflowUtils normalizes names, formats relative timestamps, and filters workflows cleanly", () => {
  assert.equal(normalizeWorkflowName("   Hybrid   Legal   RAG  "), "Hybrid Legal RAG");
  assert.equal(normalizeWorkflowName("   ", "Untitled RAG Flow"), "Untitled RAG Flow");
  assert.equal(normalizeWorkflowName("a".repeat(150)).length, 120);

  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  assert.equal(formatWorkflowUpdatedTime(new Date(now - 20_000).toISOString(), now), "Updated just now");
  assert.equal(formatWorkflowUpdatedTime(new Date(now - 5 * 60_000).toISOString(), now), "Updated 5m ago");
  assert.equal(formatWorkflowUpdatedTime(new Date(now - 3 * 3_600_000).toISOString(), now), "Updated 3h ago");

  const items = [
    { id: "wf-1", name: "Enterprise Legal RAG", mode: "query" as const, updated_at: new Date(now).toISOString() },
    { id: "wf-2", name: "Markdown Ingestion", mode: "ingestion" as const, updated_at: new Date(now).toISOString() },
  ];
  assert.deepEqual(
    filterWorkflowSummaries(items, "legal").map((x) => x.id),
    ["wf-1"]
  );
  assert.deepEqual(
    filterWorkflowSummaries(items, "INGESTION").map((x) => x.id),
    ["wf-2"]
  );

  const templates = [
    { id: "t1", name: "Basic RAG", category: "query", description: "Vector search flow" },
    { id: "t2", name: "Folder Docs", category: "ingestion", description: "Chunk local PDFs" },
  ];
  assert.deepEqual(
    filterWorkflowTemplates(templates, "pdf").map((x) => x.id),
    ["t2"]
  );
});