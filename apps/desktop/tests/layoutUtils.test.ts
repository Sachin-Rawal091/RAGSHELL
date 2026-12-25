import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Edge, Node } from "@xyflow/react";
import { autoLayoutNodes } from "../src/renderer/utils/layoutUtils";

function makeNode(
  id: string,
  x = 0,
  y = 0,
  width = 220,
  height = 140
): Node {
  return {
    id,
    type: "customNode",
    position: { x, y },
    measured: { width, height },
    data: {},
  };
}

function nodesOverlap(a: Node, b: Node): boolean {
  const aw = a.measured?.width ?? 220;
  const ah = a.measured?.height ?? 140;
  const bw = b.measured?.width ?? 220;
  const bh = b.measured?.height ?? 140;
  return !(
    a.position.x + aw <= b.position.x ||
    b.position.x + bw <= a.position.x ||
    a.position.y + ah <= b.position.y ||
    b.position.y + bh <= a.position.y
  );
}

test("autoLayoutNodes orders a messy linear + cyclic agentic graph left-to-right with zero overlaps", () => {
  const nodes: Node[] = [
    makeNode("out", 50, 40),
    makeNode("loop", 900, 300),
    makeNode("qt", 120, 600),
    makeNode("q", 700, 500),
    makeNode("emb", 400, 20),
    makeNode("ret", 200, 180),
    makeNode("prompt", 300, 500),
    makeNode("llm", 10, 350),
  ];
  const edges: Edge[] = [
    { id: "e1", source: "q", sourceHandle: "query", target: "qt", targetHandle: "query" },
    { id: "e2", source: "qt", sourceHandle: "query", target: "emb", targetHandle: "query" },
    { id: "e3", source: "qt", sourceHandle: "query", target: "loop", targetHandle: "query" },
    { id: "e4", source: "emb", sourceHandle: "embeddings", target: "ret", targetHandle: "embeddings" },
    { id: "e5", source: "ret", sourceHandle: "context", target: "loop", targetHandle: "context" },
    { id: "e6", source: "loop", sourceHandle: "retry_query", target: "qt", targetHandle: "query" },
    { id: "e7", source: "loop", sourceHandle: "final_context", target: "prompt", targetHandle: "context" },
    { id: "e8", source: "q", sourceHandle: "query", target: "prompt", targetHandle: "query" },
    { id: "e9", source: "prompt", sourceHandle: "messages", target: "llm", targetHandle: "messages" },
    { id: "e10", source: "llm", sourceHandle: "answer", target: "out", targetHandle: "answer" },
  ];

  const laidOut = autoLayoutNodes(nodes, edges);
  const byId = new Map(laidOut.map((n) => [n.id, n]));

  // Strict left-to-right flow ignoring the retry_query cycle edge
  assert.ok(byId.get("q")!.position.x < byId.get("qt")!.position.x);
  assert.ok(byId.get("qt")!.position.x < byId.get("emb")!.position.x);
  assert.ok(byId.get("emb")!.position.x < byId.get("ret")!.position.x);
  assert.ok(byId.get("ret")!.position.x < byId.get("loop")!.position.x);
  assert.ok(byId.get("loop")!.position.x < byId.get("prompt")!.position.x);
  assert.ok(byId.get("prompt")!.position.x < byId.get("llm")!.position.x);
  assert.ok(byId.get("llm")!.position.x < byId.get("out")!.position.x);

  // Zero bounding-box overlaps
  for (let i = 0; i < laidOut.length; i++) {
    for (let j = i + 1; j < laidOut.length; j++) {
      assert.equal(
        nodesOverlap(laidOut[i], laidOut[j]),
        false,
        `Nodes ${laidOut[i].id} and ${laidOut[j].id} overlap`
      );
    }
  }
});

test("autoLayoutNodes handles parallel branches and isolated nodes cleanly", () => {
  const nodes: Node[] = [
    makeNode("q", 0, 0),
    makeNode("dense", 0, 10),
    makeNode("bm25", 0, 20),
    makeNode("hybrid", 0, 30),
    makeNode("orphan", 10, 10),
  ];
  const edges: Edge[] = [
    { id: "e1", source: "q", target: "dense" },
    { id: "e2", source: "q", target: "bm25" },
    { id: "e3", source: "dense", target: "hybrid" },
    { id: "e4", source: "bm25", target: "hybrid" },
  ];

  const laidOut = autoLayoutNodes(nodes, edges);
  const byId = new Map(laidOut.map((n) => [n.id, n]));

  assert.equal(byId.get("dense")!.position.x, byId.get("bm25")!.position.x);
  assert.ok(byId.get("orphan")!.position.y > byId.get("bm25")!.position.y);
  for (let i = 0; i < laidOut.length; i++) {
    for (let j = i + 1; j < laidOut.length; j++) {
      assert.equal(nodesOverlap(laidOut[i], laidOut[j]), false);
    }
  }
});

test("Canvas exposes auto-arrange ControlButton wired to autoLayoutNodes", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const canvasSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/Canvas.tsx"),
    "utf8"
  );
  assert.match(canvasSrc, /autoLayoutNodes/);
  assert.match(canvasSrc, /aria-label="Auto-arrange nodes"/);
  assert.match(canvasSrc, /<ControlButton[\s\S]*handleAutoLayout/);
});
