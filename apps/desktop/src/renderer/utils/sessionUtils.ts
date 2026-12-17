import type { Edge, Node } from "@xyflow/react";
import type {
  ChatTurn,
  GraphEdge,
  GraphMode,
  IngestionRunRecord,
  NodeManifest,
  RunFlowSnapshot,
} from "../types";
import { decorateEdgesWithPortColors } from "./edgeUtils";
import { createEmptyModeRunState, type ModeRunState, type ModeRunStates } from "./modeRunState";

export const UI_SESSION_STORAGE_KEY = "ragshell.uiSession.v1";
export const MAX_PERSISTED_CHAT_TURNS = 40;
export const MAX_PERSISTED_ANSWER_CHARS = 8_000;
export const MAX_PERSISTED_INGESTION_RUNS = 40;
export const MAX_PERSISTED_SUMMARY_CHARS = 2_000;

export interface SerializedCanvasNode {
  id: string;
  type?: string;
  position: { x: number; y: number };
  data: {
    manifestId: string;
    config: Record<string, unknown>;
  };
}

export interface SerializedCanvasEdge {
  id: string;
  source: string;
  sourceHandle?: string | null;
  target: string;
  targetHandle?: string | null;
  animated?: boolean;
}

export interface SerializedCanvasGraph {
  nodes: SerializedCanvasNode[];
  edges: SerializedCanvasEdge[];
}

export type OpenModalKind = "workflows" | "providers" | "wrap_repo" | null;
export type RunViewTab = "answer" | "sources" | "trace" | "compare";
export type LeftRailTab = "components" | "data";
export type WorkflowsModalTab = "templates" | "saved";

export interface CompareSessionSnapshot {
  selectedNodeId: string;
  overridesB: Record<string, Record<string, unknown>>;
  selectedVariantId: string;
  variantName: string;
  bypassCache: boolean;
  executionOrder: "ab" | "ba";
  activeGroupId: string | null;
  subTab: "answer" | "sources" | "trace";
}

export interface PersistedModeRunSlice {
  chatTurns: ChatTurn[];
  ingestionRuns: IngestionRunRecord[];
  runSnapshot: RunFlowSnapshot | null;
  latestRunId: string | null;
  draftQuery: string;
  lastSeqByRunId: Record<string, number>;
}

export interface PersistedUiSessionV1 {
  version: 1;
  workflowId: string;
  workflowName: string;
  savedWorkflowName: string;
  savedSignatures: { query: string; ingestion: string };
  graphMode: "query" | "ingestion";
  viewMode: "builder" | "run";
  selectedNodeId: string | null;
  activeCanvas: SerializedCanvasGraph;
  queryCanvas: SerializedCanvasGraph;
  ingestionCanvas: SerializedCanvasGraph;
  initializedModes?: { query: boolean; ingestion: boolean };
  leftRailTab: LeftRailTab;
  runViewTab: RunViewTab;
  openModal: OpenModalKind;
  workflowsModalTab: WorkflowsModalTab;
  selectedProviderProfileId: string;
  chatTurns: ChatTurn[];
  runSnapshot: RunFlowSnapshot | null;
  lastRunId: string | null;
  modeRunStates?: Record<GraphMode, PersistedModeRunSlice>;
  compareState: CompareSessionSnapshot | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Restricted storage context
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Strip full manifest schemas, transient run badges, and callback functions
 * before persisting React Flow canvas state.
 */
export function serializeCanvasGraph(nodes: Node[], edges: Edge[]): SerializedCanvasGraph {
  const cleanNodes: SerializedCanvasNode[] = nodes.map((n) => {
    const rawData = isPlainRecord(n.data) ? n.data : {};
    const manifestId = typeof rawData.manifestId === "string" ? rawData.manifestId : "";
    const config = isPlainRecord(rawData.config) ? { ...rawData.config } : {};
    const x =
      n.position && typeof n.position.x === "number" && Number.isFinite(n.position.x)
        ? n.position.x
        : 0;
    const y =
      n.position && typeof n.position.y === "number" && Number.isFinite(n.position.y)
        ? n.position.y
        : 0;
    return {
      id: n.id,
      type: typeof n.type === "string" ? n.type : "customNode",
      position: { x, y },
      data: {
        manifestId,
        config,
      },
    };
  });

  const cleanEdges: SerializedCanvasEdge[] = edges.map((e) => ({
    id: e.id,
    source: e.source,
    sourceHandle: e.sourceHandle ?? null,
    target: e.target,
    targetHandle: e.targetHandle ?? null,
    animated: e.animated ?? true,
  }));

  return { nodes: cleanNodes, edges: cleanEdges };
}

/**
 * Re-attach live node manifests and typed directional edge colors when restoring
 * a serialized canvas graph.
 */
export function rehydrateCanvasGraph(
  saved: SerializedCanvasGraph | null | undefined,
  manifests: Record<string, NodeManifest>
): { nodes: Node[]; edges: Edge[]; missingNodeTypes: string[] } {
  if (!saved || !Array.isArray(saved.nodes)) {
    return { nodes: [], edges: [], missingNodeTypes: [] };
  }

  const nodes: Node[] = [];
  const validNodeIds = new Set<string>();
  const missingNodeTypes: string[] = [];

  for (const rawNode of saved.nodes) {
    if (!rawNode || typeof rawNode.id !== "string" || !isPlainRecord(rawNode.data)) {
      continue;
    }
    const manifestId = typeof rawNode.data.manifestId === "string" ? rawNode.data.manifestId : "";
    const manifest = manifests[manifestId];
    if (!manifest) {
      if (manifestId && !missingNodeTypes.includes(manifestId)) {
        missingNodeTypes.push(manifestId);
      }
      continue;
    }

    const pos = rawNode.position;
    const x = pos && typeof pos.x === "number" && Number.isFinite(pos.x) ? pos.x : 80;
    const y = pos && typeof pos.y === "number" && Number.isFinite(pos.y) ? pos.y : 150;
    const config = isPlainRecord(rawNode.data.config) ? { ...rawNode.data.config } : {};

    validNodeIds.add(rawNode.id);
    nodes.push({
      id: rawNode.id,
      type: typeof rawNode.type === "string" ? rawNode.type : "customNode",
      position: { x, y },
      data: {
        manifestId,
        manifest,
        config,
      },
    });
  }

  const rawEdges: Edge[] = Array.isArray(saved.edges)
    ? saved.edges
        .filter(
          (e) =>
            e &&
            typeof e.id === "string" &&
            typeof e.source === "string" &&
            typeof e.target === "string" &&
            validNodeIds.has(e.source) &&
            validNodeIds.has(e.target)
        )
        .map((e) => ({
          id: e.id,
          source: e.source,
          sourceHandle: e.sourceHandle ?? undefined,
          target: e.target,
          targetHandle: e.targetHandle ?? undefined,
          animated: e.animated ?? true,
        }))
    : [];

  return {
    nodes,
    edges: decorateEdgesWithPortColors(rawEdges, nodes, manifests),
    missingNodeTypes,
  };
}

/**
 * Bound persisted chat history and convert interrupted streaming turns into
 * cancelled turns so a reloaded session never gets stuck in a spinner.
 */
function truncateBoundedText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return value.slice(0, maxChars);
}

export function sanitizePersistedChatTurns(
  turns: unknown,
  options: { preserveStreamingForRunId?: string | null } = {}
): ChatTurn[] {
  if (!Array.isArray(turns)) return [];
  const clean: ChatTurn[] = [];
  for (const item of turns) {
    if (!isPlainRecord(item) || typeof item.runId !== "string" || typeof item.query !== "string") {
      continue;
    }
    const rawStatus = item.status;
    const wasStreaming = rawStatus === "streaming";
    const preserveStreaming =
      wasStreaming &&
      Boolean(options.preserveStreamingForRunId) &&
      options.preserveStreamingForRunId === item.runId;
    const status: ChatTurn["status"] = preserveStreaming
      ? "streaming"
      : rawStatus === "done" || rawStatus === "error" || rawStatus === "cancelled"
      ? rawStatus
      : "cancelled";
    const rawAnswer = typeof item.answer === "string" ? item.answer : "";
    clean.push({
      runId: item.runId,
      query: truncateBoundedText(item.query, MAX_PERSISTED_ANSWER_CHARS),
      answer: truncateBoundedText(rawAnswer, MAX_PERSISTED_ANSWER_CHARS),
      status,
      error:
        wasStreaming && !preserveStreaming
          ? "Run interrupted by reload."
          : typeof item.error === "string"
          ? truncateBoundedText(item.error, MAX_PERSISTED_SUMMARY_CHARS)
          : undefined,
      sourcesCount: typeof item.sourcesCount === "number" ? item.sourcesCount : undefined,
      cachedCount: typeof item.cachedCount === "number" ? item.cachedCount : undefined,
      durationMs: typeof item.durationMs === "number" ? item.durationMs : undefined,
      createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
    });
  }
  return clean.slice(-MAX_PERSISTED_CHAT_TURNS);
}

export function sanitizePersistedIngestionRuns(
  runs: unknown,
  options: { preserveRunningForRunId?: string | null } = {}
): IngestionRunRecord[] {
  if (!Array.isArray(runs)) return [];
  const clean: IngestionRunRecord[] = [];
  for (const item of runs) {
    if (!isPlainRecord(item) || typeof item.runId !== "string") {
      continue;
    }
    const rawStatus = item.status;
    const wasActive = rawStatus === "running" || rawStatus === "cancelling";
    const preserveRunning =
      wasActive &&
      Boolean(options.preserveRunningForRunId) &&
      options.preserveRunningForRunId === item.runId;
    const status: IngestionRunRecord["status"] = preserveRunning
      ? "running"
      : rawStatus === "done" || rawStatus === "error" || rawStatus === "cancelled"
      ? rawStatus
      : "cancelled";
    clean.push({
      runId: item.runId,
      startedAt: typeof item.startedAt === "number" ? item.startedAt : Date.now(),
      finishedAt: typeof item.finishedAt === "number" ? item.finishedAt : undefined,
      status,
      workflowId: typeof item.workflowId === "string" ? item.workflowId : null,
      workflowName: typeof item.workflowName === "string" ? item.workflowName : undefined,
      nodeCount: typeof item.nodeCount === "number" ? item.nodeCount : 0,
      summary:
        typeof item.summary === "string"
          ? truncateBoundedText(item.summary, MAX_PERSISTED_SUMMARY_CHARS)
          : undefined,
      error:
        wasActive && !preserveRunning
          ? "Run interrupted by reload."
          : typeof item.error === "string"
          ? truncateBoundedText(item.error, MAX_PERSISTED_SUMMARY_CHARS)
          : undefined,
      durationMs: typeof item.durationMs === "number" ? item.durationMs : undefined,
    });
  }
  return clean.slice(-MAX_PERSISTED_INGESTION_RUNS);
}

function normalizeCanvasGraph(raw: unknown): SerializedCanvasGraph {
  if (!isPlainRecord(raw)) {
    return { nodes: [], edges: [] };
  }
  const nodes: SerializedCanvasNode[] = Array.isArray(raw.nodes)
    ? raw.nodes.filter(
        (n): n is SerializedCanvasNode =>
          isPlainRecord(n) &&
          typeof n.id === "string" &&
          isPlainRecord(n.data) &&
          typeof n.data.manifestId === "string"
      )
    : [];
  const edges: SerializedCanvasEdge[] = Array.isArray(raw.edges)
    ? raw.edges.filter(
        (e): e is SerializedCanvasEdge =>
          isPlainRecord(e) &&
          typeof e.id === "string" &&
          typeof e.source === "string" &&
          typeof e.target === "string"
      )
    : [];
  return { nodes, edges };
}

function normalizeRunSnapshot(
  raw: unknown,
  expectedMode?: GraphMode
): RunFlowSnapshot | null {
  if (!isPlainRecord(raw)) return null;
  if (
    (raw.runId !== null && typeof raw.runId !== "string") ||
    typeof raw.signature !== "string" ||
    (raw.mode !== "query" && raw.mode !== "ingestion") ||
    typeof raw.queryText !== "string" ||
    !Array.isArray(raw.nodes) ||
    !Array.isArray(raw.edges)
  ) {
    return null;
  }
  if (expectedMode && raw.mode !== expectedMode) {
    return null;
  }
  return {
    runId: raw.runId as string | null,
    signature: raw.signature,
    mode: raw.mode,
    nodes: raw.nodes as RunFlowSnapshot["nodes"],
    edges: raw.edges as GraphEdge[],
    queryText: truncateBoundedText(raw.queryText, MAX_PERSISTED_ANSWER_CHARS),
    workflowId: typeof raw.workflowId === "string" ? raw.workflowId : null,
    workflowName: typeof raw.workflowName === "string" ? raw.workflowName : undefined,
  };
}

function normalizeLastSeqMap(raw: unknown, allowedIds?: Set<string>): Record<string, number> {
  if (!isPlainRecord(raw)) return {};
  const next: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (allowedIds && !allowedIds.has(k)) continue;
    if (typeof k === "string" && k && typeof v === "number" && Number.isFinite(v) && v >= 0) {
      next[k] = Math.floor(v);
    }
  }
  return next;
}

function normalizePersistedModeSlice(
  raw: unknown,
  mode: GraphMode
): PersistedModeRunSlice {
  if (!isPlainRecord(raw)) {
    return {
      chatTurns: [],
      ingestionRuns: [],
      runSnapshot: null,
      latestRunId: null,
      draftQuery: "",
      lastSeqByRunId: {},
    };
  }
  const latestRunId =
    typeof raw.latestRunId === "string" && raw.latestRunId ? raw.latestRunId : null;
  const chatTurns =
    mode === "query"
      ? sanitizePersistedChatTurns(raw.chatTurns, { preserveStreamingForRunId: latestRunId })
      : [];
  const ingestionRuns =
    mode === "ingestion"
      ? sanitizePersistedIngestionRuns(raw.ingestionRuns, {
          preserveRunningForRunId: latestRunId,
        })
      : [];
  const keepIds = new Set<string>();
  if (latestRunId) keepIds.add(latestRunId);
  for (const t of chatTurns) keepIds.add(t.runId);
  for (const r of ingestionRuns) keepIds.add(r.runId);
  return {
    chatTurns,
    ingestionRuns,
    runSnapshot: normalizeRunSnapshot(raw.runSnapshot, mode),
    latestRunId,
    draftQuery:
      mode === "query" && typeof raw.draftQuery === "string"
        ? truncateBoundedText(raw.draftQuery, MAX_PERSISTED_ANSWER_CHARS)
        : "",
    lastSeqByRunId: normalizeLastSeqMap(raw.lastSeqByRunId, keepIds),
  };
}

function normalizeCompareState(raw: unknown): CompareSessionSnapshot | null {
  if (!isPlainRecord(raw)) return null;
  const subTab = raw.subTab === "sources" || raw.subTab === "trace" ? raw.subTab : "answer";
  const executionOrder = raw.executionOrder === "ba" ? "ba" : "ab";
  const overridesB: Record<string, Record<string, unknown>> = {};
  if (isPlainRecord(raw.overridesB)) {
    for (const [nodeId, patch] of Object.entries(raw.overridesB)) {
      if (isPlainRecord(patch)) {
        overridesB[nodeId] = { ...patch };
      }
    }
  }
  return {
    selectedNodeId: typeof raw.selectedNodeId === "string" ? raw.selectedNodeId : "",
    overridesB,
    selectedVariantId: typeof raw.selectedVariantId === "string" ? raw.selectedVariantId : "",
    variantName: typeof raw.variantName === "string" ? raw.variantName : "Variant B",
    bypassCache: Boolean(raw.bypassCache),
    executionOrder,
    activeGroupId: typeof raw.activeGroupId === "string" ? raw.activeGroupId : null,
    subTab,
  };
}

/**
 * Parse and validate a previously stored UI session safely.
 * Returns null if missing, malformed, or unsupported version.
 */
export function parseStoredUiSession(rawJson: string | null): PersistedUiSessionV1 | null {
  if (!rawJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1) {
    return null;
  }

  const graphMode = parsed.graphMode === "ingestion" ? "ingestion" : "query";
  const viewMode = parsed.viewMode === "run" ? "run" : "builder";
  const leftRailTab: LeftRailTab = parsed.leftRailTab === "data" ? "data" : "components";
  const runViewTab: RunViewTab =
    parsed.runViewTab === "sources" ||
    parsed.runViewTab === "trace" ||
    parsed.runViewTab === "compare"
      ? parsed.runViewTab
      : "answer";
  const openModal: OpenModalKind =
    parsed.openModal === "workflows" ||
    parsed.openModal === "providers" ||
    parsed.openModal === "wrap_repo"
      ? parsed.openModal
      : null;
  const workflowsModalTab: WorkflowsModalTab =
    parsed.workflowsModalTab === "saved" ? "saved" : "templates";

  const rawSavedSigs = isPlainRecord(parsed.savedSignatures) ? parsed.savedSignatures : {};
  const queryCanvas = normalizeCanvasGraph(parsed.queryCanvas);
  const ingestionCanvas = normalizeCanvasGraph(parsed.ingestionCanvas);
  const activeCanvas = normalizeCanvasGraph(parsed.activeCanvas);

  const rawInitModes = isPlainRecord(parsed.initializedModes) ? parsed.initializedModes : null;
  const initializedModes = rawInitModes
    ? {
        query: Boolean(rawInitModes.query),
        ingestion: Boolean(rawInitModes.ingestion),
      }
    : {
        query:
          queryCanvas.nodes.length > 0 ||
          (graphMode === "query" && activeCanvas.nodes.length > 0),
        ingestion:
          ingestionCanvas.nodes.length > 0 ||
          (graphMode === "ingestion" && activeCanvas.nodes.length > 0),
      };

  const rawModeStates = isPlainRecord(parsed.modeRunStates) ? parsed.modeRunStates : null;
  const modeRunStates = rawModeStates
    ? {
        query: normalizePersistedModeSlice(rawModeStates.query, "query"),
        ingestion: normalizePersistedModeSlice(rawModeStates.ingestion, "ingestion"),
      }
    : undefined;

  return {
    version: 1,
    workflowId:
      typeof parsed.workflowId === "string" && parsed.workflowId ? parsed.workflowId : "wf-default",
    workflowName:
      typeof parsed.workflowName === "string" && parsed.workflowName
        ? parsed.workflowName
        : "My RAG Flow",
    savedWorkflowName:
      typeof parsed.savedWorkflowName === "string" ? parsed.savedWorkflowName : "My RAG Flow",
    savedSignatures: {
      query: typeof rawSavedSigs.query === "string" ? rawSavedSigs.query : "",
      ingestion: typeof rawSavedSigs.ingestion === "string" ? rawSavedSigs.ingestion : "",
    },
    graphMode,
    viewMode,
    selectedNodeId: typeof parsed.selectedNodeId === "string" ? parsed.selectedNodeId : null,
    activeCanvas,
    queryCanvas,
    ingestionCanvas,
    initializedModes,
    leftRailTab,
    runViewTab,
    openModal,
    workflowsModalTab,
    selectedProviderProfileId:
      typeof parsed.selectedProviderProfileId === "string" && parsed.selectedProviderProfileId
        ? parsed.selectedProviderProfileId
        : "ollama_local",
    chatTurns: sanitizePersistedChatTurns(parsed.chatTurns),
    runSnapshot: normalizeRunSnapshot(parsed.runSnapshot),
    lastRunId: typeof parsed.lastRunId === "string" && parsed.lastRunId ? parsed.lastRunId : null,
    modeRunStates,
    compareState: normalizeCompareState(parsed.compareState),
  };
}

function hydrateModeStateFromSlice(slice: PersistedModeRunSlice): ModeRunState {
  const base = createEmptyModeRunState();
  return {
    ...base,
    chatTurns: slice.chatTurns,
    ingestionRuns: slice.ingestionRuns,
    runSnapshot: slice.runSnapshot,
    latestRunId: slice.latestRunId,
    draftQuery: slice.draftQuery,
    lastSeqByRunId: slice.lastSeqByRunId,
    traceHydration: slice.latestRunId ? "idle" : "none",
  };
}

export function resolveRestoredModeRunStates(
  session: PersistedUiSessionV1 | null
): ModeRunStates {
  if (!session) {
    return {
      query: createEmptyModeRunState(),
      ingestion: createEmptyModeRunState(),
    };
  }
  if (session.modeRunStates) {
    return {
      query: hydrateModeStateFromSlice(session.modeRunStates.query),
      ingestion: hydrateModeStateFromSlice(session.modeRunStates.ingestion),
    };
  }
  const legacyQuery = createEmptyModeRunState();
  const legacyIng = createEmptyModeRunState();
  if (session.runSnapshot?.mode === "ingestion") {
    legacyIng.runSnapshot = session.runSnapshot;
    legacyIng.latestRunId = session.lastRunId;
    legacyIng.traceHydration = session.lastRunId ? "idle" : "none";
  } else {
    legacyQuery.chatTurns = session.chatTurns;
    legacyQuery.runSnapshot = session.runSnapshot?.mode === "query" ? session.runSnapshot : null;
    legacyQuery.latestRunId = session.lastRunId;
    legacyQuery.traceHydration = session.lastRunId ? "idle" : "none";
  }
  return {
    query: legacyQuery,
    ingestion: legacyIng,
  };
}

export function serializeModeRunStates(states: ModeRunStates): Record<GraphMode, PersistedModeRunSlice> {
  const buildSlice = (mode: GraphMode): PersistedModeRunSlice => {
    const st = states[mode];
    const chatTurns =
      mode === "query"
        ? sanitizePersistedChatTurns(st.chatTurns, { preserveStreamingForRunId: st.latestRunId })
        : [];
    const ingestionRuns =
      mode === "ingestion"
        ? sanitizePersistedIngestionRuns(st.ingestionRuns, {
            preserveRunningForRunId: st.latestRunId,
          })
        : [];
    const keepIds = new Set<string>();
    if (st.latestRunId) keepIds.add(st.latestRunId);
    for (const rid of Object.keys(st.activeRuns)) keepIds.add(rid);
    for (const t of chatTurns) keepIds.add(t.runId);
    for (const r of ingestionRuns) keepIds.add(r.runId);
    return {
      chatTurns,
      ingestionRuns,
      runSnapshot: st.runSnapshot?.mode === mode ? st.runSnapshot : null,
      latestRunId: st.latestRunId,
      draftQuery:
        mode === "query" ? truncateBoundedText(st.draftQuery, MAX_PERSISTED_ANSWER_CHARS) : "",
      lastSeqByRunId: normalizeLastSeqMap(st.lastSeqByRunId, keepIds),
    };
  };
  return {
    query: buildSlice("query"),
    ingestion: buildSlice("ingestion"),
  };
}

export function loadStoredUiSession(
  storage: StorageLike | null = getDefaultStorage()
): PersistedUiSessionV1 | null {
  if (!storage) return null;
  try {
    return parseStoredUiSession(storage.getItem(UI_SESSION_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function saveStoredUiSession(
  session: PersistedUiSessionV1,
  storage: StorageLike | null = getDefaultStorage()
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(UI_SESSION_STORAGE_KEY, JSON.stringify(session));
    return true;
  } catch {
    return false;
  }
}

export function clearStoredUiSession(storage: StorageLike | null = getDefaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(UI_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors
  }
}
