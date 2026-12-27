import type { Edge, Node } from "@xyflow/react";
import { stableStringify } from "./graphConversion";

export const MAX_CANVAS_HISTORY = 50;

export interface CanvasHistorySnapshot {
  nodes: Node[];
  edges: Edge[];
}

export interface CanvasHistoryState {
  past: CanvasHistorySnapshot[];
  future: CanvasHistorySnapshot[];
}

export function cloneCanvasSnapshot(snapshot: CanvasHistorySnapshot): CanvasHistorySnapshot {
  const nodes = snapshot.nodes.map((n) => {
    const rawData =
      n.data && typeof n.data === "object" ? (n.data as Record<string, unknown>) : {};
    // Strip heavy manifest JSON schemas and transient UI callbacks/states from undo snapshots.
    const {
      manifest: _manifest,
      onDelete: _onDelete,
      indexStatus: _indexStatus,
      runState: _runState,
      activeConnection: _activeConnection,
      ...leanData
    } = rawData;
    return {
      ...n,
      selected: false,
      dragging: false,
      position: { x: Number(n.position?.x ?? 0), y: Number(n.position?.y ?? 0) },
      data: {
        ...leanData,
        config: structuredClone((rawData.config as Record<string, unknown>) ?? {}),
      },
    };
  });
  const edges = snapshot.edges.map((e) => ({
    ...e,
    selected: false,
  }));
  return { nodes, edges };
}

export function computeGraphDirtySignature(
  nodes: Node[],
  edges: Edge[],
  workflowName = ""
): string {
  const normNodes = [...nodes]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((n) => {
      const data =
        n.data && typeof n.data === "object" ? (n.data as Record<string, unknown>) : {};
      return {
        id: n.id,
        manifestId: String(data.manifestId ?? n.type ?? ""),
        position: {
          x: Math.round(Number(n.position?.x ?? 0) * 100) / 100,
          y: Math.round(Number(n.position?.y ?? 0) * 100) / 100,
        },
        config: data.config ?? {},
      };
    });

  const normEdges = [...edges]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((e) => ({
      id: e.id,
      source: e.source,
      sourceHandle: e.sourceHandle ?? "",
      target: e.target,
      targetHandle: e.targetHandle ?? "",
    }));

  return stableStringify({
    workflowName: workflowName.trim(),
    nodes: normNodes,
    edges: normEdges,
  });
}

export function pushHistorySnapshot(
  history: CanvasHistoryState,
  prevSnapshot: CanvasHistorySnapshot,
  nextSnapshot: CanvasHistorySnapshot,
  maxSteps = MAX_CANVAS_HISTORY
): CanvasHistoryState {
  const prevSig = computeGraphDirtySignature(prevSnapshot.nodes, prevSnapshot.edges);
  const nextSig = computeGraphDirtySignature(nextSnapshot.nodes, nextSnapshot.edges);
  if (prevSig === nextSig) {
    return history;
  }
  const clonedPrev = cloneCanvasSnapshot(prevSnapshot);
  const nextPast = [...history.past, clonedPrev];
  if (nextPast.length > maxSteps) {
    nextPast.splice(0, nextPast.length - maxSteps);
  }
  return {
    past: nextPast,
    future: [],
  };
}

function stepCanvasHistory(
  history: CanvasHistoryState,
  currentSnapshot: CanvasHistorySnapshot,
  direction: "undo" | "redo",
  maxSteps: number
): { history: CanvasHistoryState; snapshot: CanvasHistorySnapshot } | null {
  if (direction === "undo") {
    if (history.past.length === 0) return null;
    const previous = history.past[history.past.length - 1];
    const nextFuture = [cloneCanvasSnapshot(currentSnapshot), ...history.future];
    if (nextFuture.length > maxSteps) nextFuture.length = maxSteps;
    return {
      history: { past: history.past.slice(0, -1), future: nextFuture },
      snapshot: cloneCanvasSnapshot(previous),
    };
  }
  if (history.future.length === 0) return null;
  const next = history.future[0];
  const nextPast = [...history.past, cloneCanvasSnapshot(currentSnapshot)];
  if (nextPast.length > maxSteps) {
    nextPast.splice(0, nextPast.length - maxSteps);
  }
  return {
    history: { past: nextPast, future: history.future.slice(1) },
    snapshot: cloneCanvasSnapshot(next),
  };
}

export function applyUndo(
  history: CanvasHistoryState,
  currentSnapshot: CanvasHistorySnapshot,
  maxSteps = MAX_CANVAS_HISTORY
): { history: CanvasHistoryState; snapshot: CanvasHistorySnapshot } | null {
  return stepCanvasHistory(history, currentSnapshot, "undo", maxSteps);
}

export function applyRedo(
  history: CanvasHistoryState,
  currentSnapshot: CanvasHistorySnapshot,
  maxSteps = MAX_CANVAS_HISTORY
): { history: CanvasHistoryState; snapshot: CanvasHistorySnapshot } | null {
  return stepCanvasHistory(history, currentSnapshot, "redo", maxSteps);
}

export function shouldIgnoreUndoShortcutTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") {
    return false;
  }
  const el = target as { tagName?: string; isContentEditable?: boolean };
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return Boolean(el.isContentEditable);
}

export interface MultiModeDirtyInput {
  activeMode: "query" | "ingestion";
  activeSignature: string;
  inactiveSignature: string | null;
  savedSignatures: { query: string; ingestion: string };
}

export function computeMultiModeDirty(input: MultiModeDirtyInput): boolean {
  const { activeMode, activeSignature, inactiveSignature, savedSignatures } = input;
  const activeBaseline = savedSignatures[activeMode];
  if (activeBaseline && activeSignature !== activeBaseline) {
    return true;
  }
  const inactiveMode = activeMode === "query" ? "ingestion" : "query";
  const inactiveBaseline = savedSignatures[inactiveMode];
  if (
    inactiveBaseline &&
    inactiveSignature !== null &&
    inactiveSignature !== inactiveBaseline
  ) {
    return true;
  }
  return false;
}

export interface PerModeDirtyResult {
  queryDirty: boolean;
  ingestionDirty: boolean;
  anyDirty: boolean;
}

export function computePerModeDirty(
  input: MultiModeDirtyInput & { activeNameDirty?: boolean }
): PerModeDirtyResult {
  const { activeMode, activeSignature, inactiveSignature, savedSignatures, activeNameDirty } = input;
  const activeBaseline = savedSignatures[activeMode];
  const activeDirty =
    Boolean(activeNameDirty) || Boolean(activeBaseline && activeSignature !== activeBaseline);
  const inactiveMode = activeMode === "query" ? "ingestion" : "query";
  const inactiveBaseline = savedSignatures[inactiveMode];
  const inactiveDirty = Boolean(
    inactiveBaseline && inactiveSignature !== null && inactiveSignature !== inactiveBaseline
  );
  const queryDirty = activeMode === "query" ? activeDirty : inactiveDirty;
  const ingestionDirty = activeMode === "ingestion" ? activeDirty : inactiveDirty;
  return {
    queryDirty,
    ingestionDirty,
    anyDirty: queryDirty || ingestionDirty,
  };
}

export interface HistoryEditMeta {
  nodeId: string;
  timestamp: number;
  structuralKey: string;
}

export function shouldCoalesceHistoryEdit(
  prev: HistoryEditMeta | null,
  next: HistoryEditMeta,
  cooldownMs = 600
): boolean {
  if (!prev) return false;
  if (prev.nodeId !== next.nodeId) return false;
  if (prev.structuralKey !== next.structuralKey) return false;
  return next.timestamp - prev.timestamp >= 0 && next.timestamp - prev.timestamp <= cooldownMs;
}
