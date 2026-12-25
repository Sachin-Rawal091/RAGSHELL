import type { Edge, Node } from "@xyflow/react";

export interface AutoLayoutOptions {
  startX?: number;
  startY?: number;
  horizontalGap?: number;
  verticalGap?: number;
  defaultNodeWidth?: number;
  defaultNodeHeight?: number;
}

const DEFAULT_START_X = 60;
const DEFAULT_START_Y = 80;
const DEFAULT_HORIZONTAL_GAP = 90;
const DEFAULT_VERTICAL_GAP = 56;
const DEFAULT_NODE_WIDTH = 240;
const DEFAULT_NODE_HEIGHT = 150;

function getNodeSize(
  node: Node,
  fallbackW: number,
  fallbackH: number
): { width: number; height: number } {
  const rawW =
    node.measured?.width ??
    (typeof node.width === "number" ? node.width : undefined);
  const rawH =
    node.measured?.height ??
    (typeof node.height === "number" ? node.height : undefined);
  const width =
    typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0
      ? rawW
      : fallbackW;
  const height =
    typeof rawH === "number" && Number.isFinite(rawH) && rawH > 0
      ? rawH
      : fallbackH;
  return { width, height };
}

/**
 * Filter out feedback/retry edges and any remaining back-edges via DFS so
 * cyclic graphs (e.g. Agentic RAG loops) lay out deterministically left-to-right.
 */
function collectAcyclicEdges(nodes: Node[], edges: Edge[]): Edge[] {
  const nodeIds = new Set(nodes.map((n) => n.id));
  const candidates = edges.filter(
    (e) =>
      nodeIds.has(e.source) &&
      nodeIds.has(e.target) &&
      e.source !== e.target &&
      e.sourceHandle !== "retry_query"
  );

  const adj = new Map<string, Edge[]>();
  for (const e of candidates) {
    const list = adj.get(e.source);
    if (list) list.push(e);
    else adj.set(e.source, [e]);
  }

  // 0 = unvisited, 1 = on stack, 2 = done
  const state = new Map<string, number>();
  const kept: Edge[] = [];
  const inDegree = new Map<string, number>();
  for (const n of nodes) inDegree.set(n.id, 0);
  for (const e of candidates) {
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
  }

  const orderedStarts = [...nodes].sort(
    (a, b) =>
      (inDegree.get(a.id) ?? 0) - (inDegree.get(b.id) ?? 0) ||
      a.position.x - b.position.x ||
      a.position.y - b.position.y ||
      a.id.localeCompare(b.id)
  );

  const visit = (nid: string) => {
    state.set(nid, 1);
    const outgoing = adj.get(nid) ?? [];
    for (const edge of outgoing) {
      const targetState = state.get(edge.target) ?? 0;
      if (targetState === 1) {
        // Skip back-edge to break cycle cleanly
        continue;
      }
      kept.push(edge);
      if (targetState === 0) {
        visit(edge.target);
      }
    }
    state.set(nid, 2);
  };

  for (const n of orderedStarts) {
    if ((state.get(n.id) ?? 0) === 0) {
      visit(n.id);
    }
  }

  return kept;
}

/**
 * Pure, cycle-safe left-to-right layered auto-layout for React Flow workflow graphs.
 * Uses longest-path layering, barycenter crossing reduction, real node dimensions,
 * and centered columns so connected nodes align cleanly without overlaps.
 */
export function autoLayoutNodes(
  nodes: Node[],
  edges: Edge[],
  options: AutoLayoutOptions = {}
): Node[] {
  if (nodes.length === 0) return nodes;

  const startX = options.startX ?? DEFAULT_START_X;
  const startY = options.startY ?? DEFAULT_START_Y;
  const hGap = options.horizontalGap ?? DEFAULT_HORIZONTAL_GAP;
  const vGap = options.verticalGap ?? DEFAULT_VERTICAL_GAP;
  const fallbackW = options.defaultNodeWidth ?? DEFAULT_NODE_WIDTH;
  const fallbackH = options.defaultNodeHeight ?? DEFAULT_NODE_HEIGHT;

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const sizes = new Map(
    nodes.map((n) => [n.id, getNodeSize(n, fallbackW, fallbackH)])
  );

  // Separate truly isolated nodes (no edges at all) so they sit cleanly in a bottom row
  const connectedIds = new Set<string>();
  for (const e of edges) {
    if (nodeById.has(e.source) && nodeById.has(e.target)) {
      connectedIds.add(e.source);
      connectedIds.add(e.target);
    }
  }

  const connectedNodes =
    connectedIds.size > 0
      ? nodes.filter((n) => connectedIds.has(n.id))
      : nodes;
  const isolatedNodes =
    connectedIds.size > 0
      ? nodes.filter((n) => !connectedIds.has(n.id))
      : [];

  const dagEdges = collectAcyclicEdges(connectedNodes, edges);

  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const n of connectedNodes) {
    parents.set(n.id, []);
    children.set(n.id, []);
    inDegree.set(n.id, 0);
  }
  for (const e of dagEdges) {
    parents.get(e.target)!.push(e.source);
    children.get(e.source)!.push(e.target);
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
  }

  // Longest-path topological layering (keeps flow moving cleanly left -> right)
  const layer = new Map<string, number>();
  const queue: string[] = [];
  for (const n of connectedNodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      layer.set(n.id, 0);
      queue.push(n.id);
    }
  }

  const remaining = new Map(inDegree);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curLayer = layer.get(cur) ?? 0;
    for (const nxt of children.get(cur) ?? []) {
      const candidate = curLayer + 1;
      if (candidate > (layer.get(nxt) ?? 0)) {
        layer.set(nxt, candidate);
      }
      const nextDeg = (remaining.get(nxt) ?? 1) - 1;
      remaining.set(nxt, nextDeg);
      if (nextDeg === 0) {
        queue.push(nxt);
      }
    }
  }

  // Group into columns
  const columnsMap = new Map<number, string[]>();
  let maxLayer = 0;
  for (const n of connectedNodes) {
    const col = layer.get(n.id) ?? 0;
    if (col > maxLayer) maxLayer = col;
    const list = columnsMap.get(col);
    if (list) list.push(n.id);
    else columnsMap.set(col, [n.id]);
  }

  const columns: string[][] = [];
  for (let c = 0; c <= maxLayer; c++) {
    const list = columnsMap.get(c);
    if (!list || list.length === 0) continue;
    list.sort(
      (a, b) =>
        nodeById.get(a)!.position.y - nodeById.get(b)!.position.y ||
        a.localeCompare(b)
    );
    columns.push(list);
  }

  // Lightweight barycenter passes (forward + backward) to reduce wire crossings
  const orderIndex = new Map<string, number>();
  const refreshOrderIndex = () => {
    orderIndex.clear();
    for (const col of columns) {
      col.forEach((id, idx) => orderIndex.set(id, idx));
    }
  };
  const sortByNeighbors = (col: string[], getNeighbors: (id: string) => string[]) => {
    col.sort((a, b) => {
      const na = getNeighbors(a).filter((id) => orderIndex.has(id));
      const nb = getNeighbors(b).filter((id) => orderIndex.has(id));
      const ba =
        na.length > 0
          ? na.reduce((acc, id) => acc + orderIndex.get(id)!, 0) / na.length
          : orderIndex.get(a) ?? 0;
      const bb =
        nb.length > 0
          ? nb.reduce((acc, id) => acc + orderIndex.get(id)!, 0) / nb.length
          : orderIndex.get(b) ?? 0;
      if (Math.abs(ba - bb) > 1e-4) return ba - bb;
      return (
        nodeById.get(a)!.position.y - nodeById.get(b)!.position.y ||
        a.localeCompare(b)
      );
    });
  };

  refreshOrderIndex();
  for (let pass = 0; pass < 2; pass++) {
    for (let c = 1; c < columns.length; c++) {
      sortByNeighbors(columns[c], (id) => parents.get(id) ?? []);
      refreshOrderIndex();
    }
    for (let c = columns.length - 2; c >= 0; c--) {
      sortByNeighbors(columns[c], (id) => children.get(id) ?? []);
      refreshOrderIndex();
    }
  }

  // Compute column widths and total heights so every column is vertically centered
  const colWidths = columns.map((col) =>
    Math.max(...col.map((id) => sizes.get(id)!.width))
  );
  const colHeights = columns.map(
    (col) =>
      col.reduce((sum, id) => sum + sizes.get(id)!.height, 0) +
      Math.max(0, col.length - 1) * vGap
  );
  const maxColHeight = colHeights.length > 0 ? Math.max(...colHeights) : 0;

  const positions = new Map<string, { x: number; y: number }>();
  let cursorX = startX;
  for (let c = 0; c < columns.length; c++) {
    const col = columns[c];
    const colWidth = colWidths[c];
    let cursorY = startY + (maxColHeight - colHeights[c]) / 2;
    for (const id of col) {
      const { width, height } = sizes.get(id)!;
      positions.set(id, {
        x: Math.round(cursorX + (colWidth - width) / 2),
        y: Math.round(cursorY),
      });
      cursorY += height + vGap;
    }
    cursorX += colWidth + hGap;
  }

  // Place isolated un-wired nodes neatly in a bottom row beneath the main graph
  if (isolatedNodes.length > 0) {
    let isoX = startX;
    const isoY = Math.round(
      startY + maxColHeight + (columns.length > 0 ? vGap * 1.5 : 0)
    );
    const sortedIso = [...isolatedNodes].sort(
      (a, b) => a.position.x - b.position.x || a.id.localeCompare(b.id)
    );
    for (const n of sortedIso) {
      const { width } = sizes.get(n.id)!;
      positions.set(n.id, { x: Math.round(isoX), y: isoY });
      isoX += width + hGap;
    }
  }

  return nodes.map((n) => {
    const nextPos = positions.get(n.id);
    if (!nextPos) return n;
    return {
      ...n,
      position: nextPos,
    };
  });
}
