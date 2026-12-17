import type { Edge, Node } from "@xyflow/react";
import type {
  ActiveCompareGroup,
  ActiveRunRecord,
  ChatTurn,
  GraphDefinition,
  GraphMode,
  IngestionRunRecord,
  NodeExecutionState,
  NodeManifest,
  NodeRun,
  ReplayStatusEvent,
  RunDetailsResponse,
  RunEvent,
  RunExecutionStatus,
  RunFlowSnapshot,
  SourceRecord,
  TraceHydrationState,
} from "../types";
import {
  appendChatTurnTokens,
  completeChatTurn,
  failChatTurn,
  upsertChatTurnStart,
} from "./chatUtils";
import { decorateEdgesWithPortColors } from "./edgeUtils";
import {
  computeRunMetrics,
  computeSnapshotSignature,
  exportGraphEdges,
  extractAnswerFromNodeRuns,
  orderNodesForSnapshotFlow,
} from "./graphConversion";
import { extractSourcesFromNodeRuns } from "./ingestionSource";

export const MAX_LIVE_EVENTS = 500;
export const MAX_INGESTION_RUNS = 40;

export interface PendingLaunchState {
  runId: string;
  cancelRequested: boolean;
  kind: "primary" | "compare";
  startedAt: number;
}

export interface PendingRunBuffer {
  runId: string;
  tokens: string[];
  events: RunEvent[];
}

export interface ModeRunState {
  pendingLaunch: PendingLaunchState | null;
  activeRuns: Record<string, ActiveRunRecord>;
  activeCompareGroup: ActiveCompareGroup | null;
  activeRunNotice: string | null;
  clearedActiveRunIds: string[];
  latestRunId: string | null;
  traceHydration: TraceHydrationState;
  launchStatusNote: string | null;
  chatTurns: ChatTurn[];
  ingestionRuns: IngestionRunRecord[];
  streamingAnswer: string;
  sources: SourceRecord[];
  nodeRuns: NodeRun[];
  events: RunEvent[];
  nodeRunStates: Record<string, NodeExecutionState>;
  runSnapshot: RunFlowSnapshot | null;
  draftQuery: string;
  lastSeqByRunId: Record<string, number>;
}

export type ModeRunStates = Record<GraphMode, ModeRunState>;

export type RunStateAction =
  | { type: "request_launch"; runId: string; kind: "primary" | "compare"; startedAt: number }
  | { type: "launch_rejected"; runId: string; errorMessage: string; restoreDraft?: string }
  | {
      type: "launch_accepted";
      runId: string;
      snapshot: RunFlowSnapshot;
      submittedQuery: string;
      replaceRunId?: string;
      nodeCount: number;
      startedAt: number;
      initialEvents?: RunEvent[];
    }
  | { type: "ws_event"; runId: string; event: RunEvent }
  | { type: "ws_replay_status"; runId: string; status: ReplayStatusEvent }
  | {
      type: "ws_reconcile_running";
      runId: string;
      traceHydration: "loading" | "ready" | "running_unstreamed";
      note?: string | null;
    }
  | { type: "cancel_requested"; runId: string }
  | { type: "cancel_rejected"; runId: string; note?: string | null }
  | { type: "details_loaded"; runId: string; details: RunDetailsResponse }
  | { type: "details_not_found"; runId: string }
  | { type: "details_error"; runId: string; message: string }
  | {
      type: "compare_accepted";
      pendingLaunchId?: string;
      groupId: string;
      runAId: string;
      runBId: string;
    }
  | { type: "compare_cancel_requested"; groupId: string }
  | {
      type: "compare_updated";
      groupId: string;
      status: string;
      runAStatus?: string | null;
      runBStatus?: string | null;
    }
  | { type: "compare_finished"; groupId: string; status: string }
  | { type: "set_draft_query"; draftQuery: string }
  | { type: "clear_presentation" }
  | { type: "reset_for_loaded_workflow"; preserveIfBusy?: boolean }
  | { type: "hydrate_persisted"; patch: Partial<ModeRunState> }
  | { type: "set_launch_note"; note: string | null };

export function createEmptyModeRunState(): ModeRunState {
  return {
    pendingLaunch: null,
    activeRuns: {},
    activeCompareGroup: null,
    activeRunNotice: null,
    clearedActiveRunIds: [],
    latestRunId: null,
    traceHydration: "none",
    launchStatusNote: null,
    chatTurns: [],
    ingestionRuns: [],
    streamingAnswer: "",
    sources: [],
    nodeRuns: [],
    events: [],
    nodeRunStates: {},
    runSnapshot: null,
    draftQuery: "",
    lastSeqByRunId: {},
  };
}

export function createInitialModeRunStates(): ModeRunStates {
  return {
    query: createEmptyModeRunState(),
    ingestion: createEmptyModeRunState(),
  };
}

export function isModeBusy(state: ModeRunState): boolean {
  return state.pendingLaunch !== null || Object.keys(state.activeRuns).length > 0;
}

export function getPrimaryActiveRunId(state: ModeRunState): string | null {
  if (state.pendingLaunch && state.pendingLaunch.kind === "primary") {
    return state.pendingLaunch.runId;
  }
  for (const rec of Object.values(state.activeRuns)) {
    if (rec.role === "primary") {
      return rec.runId;
    }
  }
  return null;
}

export function getExecutionStatus(state: ModeRunState): RunExecutionStatus {
  if (state.pendingLaunch !== null) {
    return state.pendingLaunch.cancelRequested ? "cancelling" : "launching";
  }
  const active = Object.values(state.activeRuns);
  if (active.length > 0) {
    return active.some((rec) => rec.status === "cancelling") ? "cancelling" : "running";
  }
  if (state.latestRunId !== null) {
    return "terminal";
  }
  return "idle";
}

export class GraphSerializationError extends Error {
  nodeId?: string;

  constructor(message: string, nodeId?: string) {
    super(message);
    this.name = "GraphSerializationError";
    this.nodeId = nodeId;
  }
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function sanitizePlainJsonValue(
  value: unknown,
  nodeId: string,
  pathLabel: string,
  seen: Set<object>
): JsonValue {
  if (value === null) {
    return null;
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new GraphSerializationError(
        `Node '${nodeId}' config field '${pathLabel}' contains a non-finite number.`,
        nodeId
      );
    }
    return value;
  }
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    throw new GraphSerializationError(
      `Node '${nodeId}' config field '${pathLabel}' has non-JSON type '${typeof value}'.`,
      nodeId
    );
  }
  if (typeof value === "undefined") {
    throw new GraphSerializationError(
      `Node '${nodeId}' config field '${pathLabel}' cannot contain undefined.`,
      nodeId
    );
  }
  if (typeof value !== "object") {
    throw new GraphSerializationError(
      `Node '${nodeId}' config field '${pathLabel}' is not serializable.`,
      nodeId
    );
  }

  const objRef = value as object;
  if (seen.has(objRef)) {
    throw new GraphSerializationError(
      `Node '${nodeId}' config contains a circular reference at '${pathLabel}'.`,
      nodeId
    );
  }

  if (Array.isArray(value)) {
    seen.add(objRef);
    try {
      return value.map((item, idx) =>
        sanitizePlainJsonValue(item, nodeId, `${pathLabel}[${idx}]`, seen)
      );
    } finally {
      seen.delete(objRef);
    }
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new GraphSerializationError(
      `Node '${nodeId}' config field '${pathLabel}' contains unsupported object instance.`,
      nodeId
    );
  }

  seen.add(objRef);
  try {
    const out: { [key: string]: JsonValue } = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // SchemaPrimitives clears optional fields using `undefined`
      if (v === undefined) continue;
      out[k] = sanitizePlainJsonValue(v, nodeId, `${pathLabel}.${k}`, seen);
    }
    return out;
  } finally {
    seen.delete(objRef);
  }
}

export function buildGraphDefinition(params: {
  nodes: Node[];
  edges: Edge[];
  workflowId: string;
  workflowName: string;
}): GraphDefinition {
  const { nodes, edges, workflowId, workflowName } = params;
  const serializedNodes = nodes.map((n) => {
    const manifestId =
      typeof n.data?.manifestId === "string" && n.data.manifestId
        ? n.data.manifestId
        : "unknown";
    const rawConfig = n.data?.config === undefined ? {} : n.data.config;
    if (rawConfig !== null && (typeof rawConfig !== "object" || Array.isArray(rawConfig))) {
      throw new GraphSerializationError(
        `Node '${n.id}' config must be a plain object.`,
        n.id
      );
    }
    const cleanConfig = sanitizePlainJsonValue(
      rawConfig ?? {},
      n.id,
      "config",
      new Set<object>()
    ) as Record<string, unknown>;
    return {
      id: n.id,
      type: manifestId,
      config: cleanConfig,
      position: {
        x: Number.isFinite(n.position?.x) ? n.position.x : 0,
        y: Number.isFinite(n.position?.y) ? n.position.y : 0,
      },
    };
  });

  return {
    id: workflowId,
    name: workflowName,
    nodes: serializedNodes,
    edges: exportGraphEdges(edges),
  };
}

export function buildRunFlowSnapshot(params: {
  runId: string | null;
  mode: GraphMode;
  nodes: Node[];
  edges: Edge[];
  queryText: string;
  workflowId?: string | null;
  workflowName?: string;
}): RunFlowSnapshot {
  const { runId, mode, nodes, edges, queryText, workflowId, workflowName } = params;
  return {
    runId,
    signature: computeSnapshotSignature(nodes, edges),
    mode,
    nodes: orderNodesForSnapshotFlow(nodes, edges),
    edges: exportGraphEdges(edges),
    queryText,
    workflowId,
    workflowName,
  };
}

export function createDefaultQueryGraph(manifests: Record<string, NodeManifest>): {
  nodes: Node[];
  edges: Edge[];
} {
  const rawNodes: Node[] = [
    {
      id: "q",
      type: "customNode",
      position: { x: 50, y: 150 },
      data: { manifestId: "query_input", manifest: manifests["query_input"], config: {} },
    },
    {
      id: "emb",
      type: "customNode",
      position: { x: 300, y: 80 },
      data: {
        manifestId: "litellm_embedder",
        manifest: manifests["litellm_embedder"],
        config: { model: "ollama/nomic-embed-text", dimension: 768 },
      },
    },
    {
      id: "ret",
      type: "customNode",
      position: { x: 550, y: 80 },
      data: {
        manifestId: "vector_retriever",
        manifest: manifests["vector_retriever"],
        config: { uri: ".ragshell/lancedb", table_name: "knowledge", top_k: 3 },
      },
    },
    {
      id: "prompt",
      type: "customNode",
      position: { x: 800, y: 150 },
      data: {
        manifestId: "prompt_template",
        manifest: manifests["prompt_template"],
        config: {
          system_prompt:
            "You are a helpful assistant. Use the following context to answer:\n{context}",
          user_template: "{query}",
        },
      },
    },
    {
      id: "llm",
      type: "customNode",
      position: { x: 1050, y: 150 },
      data: {
        manifestId: "litellm_llm",
        manifest: manifests["litellm_llm"],
        config: { model: "ollama/llama3.1:8b", temperature: 0.2, streaming: true },
      },
    },
    {
      id: "out",
      type: "customNode",
      position: { x: 1300, y: 150 },
      data: { manifestId: "output", manifest: manifests["output"], config: {} },
    },
  ].filter((n) => n.data.manifest);

  const presentIds = new Set(rawNodes.map((n) => n.id));
  const rawEdges: Edge[] = [
    { id: "e1", source: "q", sourceHandle: "query", target: "emb", targetHandle: "query", animated: true },
    { id: "e2", source: "emb", sourceHandle: "embeddings", target: "ret", targetHandle: "embeddings", animated: true },
    { id: "e3", source: "q", sourceHandle: "query", target: "prompt", targetHandle: "query", animated: true },
    { id: "e4", source: "ret", sourceHandle: "context", target: "prompt", targetHandle: "context", animated: true },
    { id: "e5", source: "prompt", sourceHandle: "messages", target: "llm", targetHandle: "messages", animated: true },
    { id: "e6", source: "llm", sourceHandle: "answer", target: "out", targetHandle: "answer", animated: true },
  ].filter((e) => presentIds.has(e.source) && presentIds.has(e.target));

  return {
    nodes: rawNodes,
    edges: decorateEdgesWithPortColors(rawEdges, rawNodes, manifests),
  };
}

export function mapNodeRunsToStates(nodeRuns: NodeRun[]): Record<string, NodeExecutionState> {
  const nextStates: Record<string, NodeExecutionState> = {};
  for (const nr of nodeRuns) {
    const isSkipped =
      Boolean(nr.outputs && typeof nr.outputs === "object" && "__skipped__" in nr.outputs) ||
      (typeof nr.cache_key === "string" && nr.cache_key.startsWith("skipped:"));
    nextStates[nr.node_id] = {
      status: nr.error ? "error" : isSkipped ? "skipped" : nr.cache_hit ? "cached" : "success",
      durationMs: nr.duration_ms,
      error: nr.error,
    };
  }
  return nextStates;
}

export function extractTokenText(data: unknown): string | null {
  if (typeof data === "string") {
    return data;
  }
  if (data && typeof data === "object") {
    const tokenVal = (data as { token?: unknown }).token;
    if (typeof tokenVal === "string") {
      return tokenVal;
    }
  }
  return null;
}

export function extractRootErrorFromDetails(
  nodeRuns: NodeRun[],
  fallback = "Run failed"
): string {
  const failedNode = nodeRuns.find((nr) => Boolean(nr.error));
  if (failedNode?.error) {
    return failedNode.error;
  }
  return fallback;
}

function summarizeIngestionNodeRuns(nodeRuns: NodeRun[]): string | undefined {
  if (!Array.isArray(nodeRuns) || nodeRuns.length === 0) return undefined;
  for (let i = nodeRuns.length - 1; i >= 0; i -= 1) {
    const out = nodeRuns[i]?.outputs;
    if (out && typeof out === "object" && !Array.isArray(out)) {
      const obj = out as Record<string, unknown>;
      if (typeof obj.indexed_count === "number") {
        return `Indexed ${obj.indexed_count} chunk(s)`;
      }
      if (Array.isArray(obj.chunks)) {
        return `Processed ${obj.chunks.length} chunk(s)`;
      }
      if (Array.isArray(obj.documents)) {
        return `Loaded ${obj.documents.length} document(s)`;
      }
    }
  }
  return `${nodeRuns.length} node(s) completed`;
}

function pruneLastSeqMap(
  lastSeqByRunId: Record<string, number>,
  state: Pick<
    ModeRunState,
    "pendingLaunch" | "activeRuns" | "activeCompareGroup" | "latestRunId" | "chatTurns" | "ingestionRuns"
  >
): Record<string, number> {
  const keep = new Set<string>();
  if (state.pendingLaunch) keep.add(state.pendingLaunch.runId);
  for (const rid of Object.keys(state.activeRuns)) keep.add(rid);
  if (state.activeCompareGroup) {
    keep.add(state.activeCompareGroup.runAId);
    keep.add(state.activeCompareGroup.runBId);
  }
  if (state.latestRunId) keep.add(state.latestRunId);
  for (const turn of state.chatTurns) keep.add(turn.runId);
  for (const rec of state.ingestionRuns) keep.add(rec.runId);

  const next: Record<string, number> = {};
  for (const [rid, seq] of Object.entries(lastSeqByRunId)) {
    if (keep.has(rid)) next[rid] = seq;
  }
  return next;
}

function updateIngestionRecord(
  records: IngestionRunRecord[],
  runId: string,
  updater: (rec: IngestionRunRecord) => IngestionRunRecord
): IngestionRunRecord[] {
  const idx = records.findIndex((r) => r.runId === runId);
  if (idx === -1) return records;
  const next = [...records];
  next[idx] = updater(next[idx]);
  return next;
}

function applySingleWsEventToModeState(
  state: ModeRunState,
  targetMode: GraphMode,
  runId: string,
  event: RunEvent
): ModeRunState {
  if (!state.activeRuns[runId]) {
    return state;
  }
  if (typeof event.seq === "number") {
    const prevSeq = state.lastSeqByRunId[runId] ?? 0;
    if (event.seq <= prevSeq) {
      return state;
    }
  }

  const nextSeqMap =
    typeof event.seq === "number"
      ? { ...state.lastSeqByRunId, [runId]: event.seq }
      : state.lastSeqByRunId;

  const nextEvents = [...state.events, event].slice(-MAX_LIVE_EVENTS);
  const isClearedPresentation = state.clearedActiveRunIds.includes(runId);

  let nextNodeStates = state.nodeRunStates;
  let nextStreamingAnswer = state.streamingAnswer;
  let nextChatTurns = state.chatTurns;
  let nextIngestionRuns = state.ingestionRuns;
  let nextActiveRuns = state.activeRuns;
  let nextTraceHydration: TraceHydrationState =
    state.traceHydration === "running_unstreamed" || state.traceHydration === "loading"
      ? "ready"
      : state.traceHydration;
  let nextClearedIds = state.clearedActiveRunIds;

  if (event.node_id) {
    const nid = event.node_id;
    if (event.type === "started") {
      nextNodeStates = { ...state.nodeRunStates, [nid]: { status: "running" } };
    } else if (event.type === "finished") {
      const skipped = Boolean(event.data?.skipped);
      const cached = Boolean(event.data?.cache_hit);
      nextNodeStates = {
        ...state.nodeRunStates,
        [nid]: {
          status: skipped ? "skipped" : cached ? "cached" : "success",
          durationMs: event.data?.duration_ms,
        },
      };
    } else if (event.type === "error") {
      nextNodeStates = {
        ...state.nodeRunStates,
        [nid]: { status: "error", error: String(event.data ?? "Node failed") },
      };
    }
  }

  const tokenText = event.type === "token" ? extractTokenText(event.data) : null;
  if (tokenText !== null) {
    if (!isClearedPresentation && targetMode === "query") {
      nextStreamingAnswer = state.streamingAnswer + tokenText;
      nextChatTurns = appendChatTurnTokens(state.chatTurns, runId, tokenText);
    }
  } else if (event.type === "error" && !event.node_id) {
    const errMsg = String(event.data ?? "Execution failed");
    const isCancelledErr = errMsg.toLowerCase().includes("cancel");
    if (!isClearedPresentation && targetMode === "query") {
      nextChatTurns = failChatTurn(
        state.chatTurns,
        runId,
        errMsg,
        isCancelledErr
      );
    } else if (targetMode === "ingestion") {
      nextIngestionRuns = updateIngestionRecord(state.ingestionRuns, runId, (rec) => ({
        ...rec,
        status: isCancelledErr ? "cancelled" : "error",
        error: errMsg,
      }));
    }
  } else if (event.type === "finished" && !event.node_id) {
    const remaining = { ...state.activeRuns };
    delete remaining[runId];
    nextActiveRuns = remaining;
    nextClearedIds = state.clearedActiveRunIds.filter((id) => id !== runId);
    const termStatus = String(event.data?.status ?? "finished");
    nextTraceHydration = state.latestRunId === runId ? "loading" : state.traceHydration;

    if (!isClearedPresentation && targetMode === "query") {
      if (termStatus === "cancelled") {
        nextChatTurns = failChatTurn(state.chatTurns, runId, "Run cancelled", true);
      } else if (termStatus === "error") {
        nextChatTurns = failChatTurn(state.chatTurns, runId, "Run failed", false);
      } else {
        nextChatTurns = completeChatTurn(state.chatTurns, runId, { status: "done" });
      }
    } else if (targetMode === "ingestion") {
      nextIngestionRuns = updateIngestionRecord(state.ingestionRuns, runId, (rec) => ({
        ...rec,
        status:
          termStatus === "cancelled"
            ? "cancelled"
            : termStatus === "error"
            ? "error"
            : "done",
        finishedAt: Date.now(),
      }));
    }
  }

  return {
    ...state,
    activeRuns: nextActiveRuns,
    clearedActiveRunIds: nextClearedIds,
    traceHydration: nextTraceHydration,
    streamingAnswer: nextStreamingAnswer,
    chatTurns: nextChatTurns,
    ingestionRuns: nextIngestionRuns,
    events: nextEvents,
    nodeRunStates: nextNodeStates,
    lastSeqByRunId: nextSeqMap,
  };
}

function finalizeCompareIfSettled(
  state: ModeRunState,
  groupId: string,
  terminalStatus: string
): ModeRunState {
  if (!state.activeCompareGroup || state.activeCompareGroup.groupId !== groupId) {
    return state;
  }
  const { runAId, runBId } = state.activeCompareGroup;
  const remaining = { ...state.activeRuns };
  delete remaining[runAId];
  delete remaining[runBId];
  return {
    ...state,
    activeRuns: remaining,
    activeCompareGroup: null,
    launchStatusNote:
      terminalStatus === "error" ? state.launchStatusNote : null,
  };
}

function applySingleModeAction(
  state: ModeRunState,
  targetMode: GraphMode,
  action: RunStateAction
): ModeRunState {
  switch (action.type) {
    case "request_launch": {
      if (isModeBusy(state)) return state;
      return {
        ...state,
        pendingLaunch: {
          runId: action.runId,
          cancelRequested: false,
          kind: action.kind,
          startedAt: action.startedAt,
        },
        launchStatusNote: null,
      };
    }

    case "launch_rejected": {
      if (!state.pendingLaunch || state.pendingLaunch.runId !== action.runId) {
        return state;
      }
      const nextDraft =
        !state.draftQuery.trim() && action.restoreDraft
          ? action.restoreDraft
          : state.draftQuery;
      return {
        ...state,
        pendingLaunch: null,
        draftQuery: nextDraft,
        launchStatusNote: action.errorMessage,
      };
    }

    case "launch_accepted": {
      if (!state.pendingLaunch || state.pendingLaunch.runId !== action.runId) {
        return state;
      }
      const wasCancelRequested = state.pendingLaunch.cancelRequested;
      const runId = action.runId;
      const nextActiveRuns: Record<string, ActiveRunRecord> = {
        ...state.activeRuns,
        [runId]: {
          runId,
          role: "primary",
          status: wasCancelRequested ? "cancelling" : "running",
        },
      };

      let nextChatTurns = state.chatTurns;
      let nextIngestionRuns = state.ingestionRuns;
      let nextDraftQuery = state.draftQuery;

      if (targetMode === "query") {
        nextChatTurns = upsertChatTurnStart(
          state.chatTurns,
          runId,
          action.submittedQuery,
          action.startedAt,
          action.replaceRunId
        );
        nextDraftQuery = "";
      } else {
        const nextRec: IngestionRunRecord = {
          runId,
          startedAt: action.startedAt,
          status: wasCancelRequested ? "cancelling" : "running",
          workflowId: action.snapshot.workflowId,
          workflowName: action.snapshot.workflowName,
          nodeCount: action.nodeCount,
        };
        nextIngestionRuns = [...state.ingestionRuns, nextRec].slice(-MAX_INGESTION_RUNS);
      }

      const prelimState: ModeRunState = {
        ...state,
        pendingLaunch: null,
        activeRuns: nextActiveRuns,
        activeRunNotice: null,
        clearedActiveRunIds: state.clearedActiveRunIds.filter((id) => id !== runId),
        latestRunId: runId,
        traceHydration: "loading",
        launchStatusNote: null,
        chatTurns: nextChatTurns,
        ingestionRuns: nextIngestionRuns,
        streamingAnswer: "",
        sources: [],
        nodeRuns: [],
        events: [],
        nodeRunStates: {},
        runSnapshot: action.snapshot,
        draftQuery: nextDraftQuery,
        lastSeqByRunId: {
          ...pruneLastSeqMap(state.lastSeqByRunId, {
            pendingLaunch: null,
            activeRuns: nextActiveRuns,
            activeCompareGroup: state.activeCompareGroup,
            latestRunId: runId,
            chatTurns: nextChatTurns,
            ingestionRuns: nextIngestionRuns,
          }),
          [runId]: 0,
        },
      };

      if (!action.initialEvents || action.initialEvents.length === 0) {
        return prelimState;
      }

      const sorted = [...action.initialEvents].sort((a, b) => {
        const sa = typeof a.seq === "number" ? a.seq : Number.MAX_SAFE_INTEGER;
        const sb = typeof b.seq === "number" ? b.seq : Number.MAX_SAFE_INTEGER;
        return sa - sb;
      });
      let acc = prelimState;
      for (const ev of sorted) {
        acc = applySingleWsEventToModeState(acc, targetMode, runId, ev);
      }
      return acc;
    }

    case "ws_event":
      return applySingleWsEventToModeState(state, targetMode, action.runId, action.event);

    case "ws_replay_status": {
      const isKnown = Boolean(state.activeRuns[action.runId]) || state.latestRunId === action.runId;
      if (!isKnown) return state;
      if (action.status.replay_complete) {
        return state;
      }
      return {
        ...state,
        launchStatusNote:
          "Earlier stream events expired; remaining trace details will hydrate from the run record.",
      };
    }

    case "ws_reconcile_running": {
      if (!state.activeRuns[action.runId]) return state;
      return {
        ...state,
        traceHydration: action.traceHydration,
        launchStatusNote: action.note !== undefined ? action.note : state.launchStatusNote,
      };
    }

    case "cancel_requested": {
      if (state.pendingLaunch && state.pendingLaunch.runId === action.runId) {
        if (state.pendingLaunch.cancelRequested) return state;
        return {
          ...state,
          pendingLaunch: { ...state.pendingLaunch, cancelRequested: true },
        };
      }
      const active = state.activeRuns[action.runId];
      if (!active || active.status === "cancelling") return state;
      return {
        ...state,
        activeRuns: {
          ...state.activeRuns,
          [action.runId]: { ...active, status: "cancelling" },
        },
        ingestionRuns:
          targetMode === "ingestion"
            ? updateIngestionRecord(state.ingestionRuns, action.runId, (rec) => ({
                ...rec,
                status: "cancelling",
              }))
            : state.ingestionRuns,
      };
    }

    case "cancel_rejected": {
      const active = state.activeRuns[action.runId];
      if (!active || active.status !== "cancelling") return state;
      return {
        ...state,
        activeRuns: {
          ...state.activeRuns,
          [action.runId]: { ...active, status: "running" },
        },
        ingestionRuns:
          targetMode === "ingestion"
            ? updateIngestionRecord(state.ingestionRuns, action.runId, (rec) => ({
                ...rec,
                status: rec.status === "cancelling" ? "running" : rec.status,
              }))
            : state.ingestionRuns,
        launchStatusNote: action.note ?? state.launchStatusNote,
      };
    }

    case "details_loaded": {
      const runId = action.runId;
      const isPrimaryActive = state.activeRuns[runId]?.role === "primary";
      const isCompareActive =
        state.activeCompareGroup?.runAId === runId || state.activeCompareGroup?.runBId === runId;
      const isLatest = state.latestRunId === runId;
      if (!isPrimaryActive && !isLatest && !isCompareActive) {
        return state;
      }

      const rawStatus = String(action.details.run?.status ?? "finished").toLowerCase();
      const isTerminal =
        rawStatus === "finished" || rawStatus === "error" || rawStatus === "cancelled";

      if (isCompareActive && !isPrimaryActive && !isLatest) {
        if (!isTerminal) return state;
        const remaining = { ...state.activeRuns };
        delete remaining[runId];
        return { ...state, activeRuns: remaining };
      }

      const nodeRuns = Array.isArray(action.details.node_runs) ? action.details.node_runs : [];
      const hydratedNodeStates =
        nodeRuns.length > 0 ? mapNodeRunsToStates(nodeRuns) : state.nodeRunStates;
      const isCleared = state.clearedActiveRunIds.includes(runId);
      const nextSources =
        targetMode === "query" && !isCleared
          ? (extractSourcesFromNodeRuns(nodeRuns) as SourceRecord[])
          : state.sources;

      if (!isTerminal) {
        return {
          ...state,
          nodeRuns,
          nodeRunStates: hydratedNodeStates,
          sources: nextSources.length > 0 ? nextSources : state.sources,
          traceHydration:
            state.traceHydration === "running_unstreamed" ? "running_unstreamed" : "ready",
        };
      }

      const remaining = { ...state.activeRuns };
      delete remaining[runId];
      const nextClearedIds = state.clearedActiveRunIds.filter((id) => id !== runId);
      const metrics = computeRunMetrics(nodeRuns, state.events);
      const fallbackAnswer = extractAnswerFromNodeRuns(nodeRuns);
      const errMsg = extractRootErrorFromDetails(
        nodeRuns,
        rawStatus === "cancelled" ? "Run cancelled" : "Run failed"
      );

      let nextChatTurns = state.chatTurns;
      let nextIngestionRuns = state.ingestionRuns;
      let nextStreamingAnswer = state.streamingAnswer;

      if (targetMode === "query" && !isCleared) {
        if (rawStatus === "finished") {
          nextChatTurns = completeChatTurn(state.chatTurns, runId, {
            answer: fallbackAnswer || undefined,
            sourcesCount: nextSources.length,
            cachedCount: metrics.cachedCount,
            durationMs: metrics.totalDurationMs,
            status: "done",
          });
          if (!nextStreamingAnswer && fallbackAnswer) {
            nextStreamingAnswer = fallbackAnswer;
          }
        } else {
          nextChatTurns = failChatTurn(
            state.chatTurns,
            runId,
            errMsg,
            rawStatus === "cancelled"
          );
        }
      } else if (targetMode === "ingestion") {
        nextIngestionRuns = updateIngestionRecord(state.ingestionRuns, runId, (rec) => ({
          ...rec,
          status:
            rawStatus === "cancelled" ? "cancelled" : rawStatus === "error" ? "error" : "done",
          finishedAt: rec.finishedAt ?? Date.now(),
          durationMs: metrics.totalDurationMs || rec.durationMs,
          summary: rawStatus === "finished" ? summarizeIngestionNodeRuns(nodeRuns) : rec.summary,
          error: rawStatus === "finished" ? null : errMsg,
        }));
      }

      return {
        ...state,
        activeRuns: remaining,
        clearedActiveRunIds: nextClearedIds,
        traceHydration: "ready",
        launchStatusNote: null,
        nodeRuns,
        nodeRunStates: hydratedNodeStates,
        sources: nextSources,
        streamingAnswer: nextStreamingAnswer,
        chatTurns: nextChatTurns,
        ingestionRuns: nextIngestionRuns,
      };
    }

    case "details_not_found": {
      const runId = action.runId;
      const matchedPending = state.pendingLaunch?.runId === runId;
      const matchedActive = Boolean(state.activeRuns[runId]);
      const matchedLatest = state.latestRunId === runId;
      if (!matchedPending && !matchedActive && !matchedLatest) {
        return state;
      }

      const remaining = { ...state.activeRuns };
      delete remaining[runId];
      const note = "Run record is no longer available (404).";
      let nextChatTurns = state.chatTurns;
      let nextIngestionRuns = state.ingestionRuns;

      if (targetMode === "query" && !state.clearedActiveRunIds.includes(runId)) {
        nextChatTurns = state.chatTurns.map((t) =>
          t.runId === runId && t.status === "streaming"
            ? { ...t, status: "error", error: note }
            : t
        );
      } else if (targetMode === "ingestion") {
        nextIngestionRuns = updateIngestionRecord(state.ingestionRuns, runId, (rec) =>
          rec.status === "running" || rec.status === "cancelling"
            ? { ...rec, status: "error", error: note, finishedAt: Date.now() }
            : rec
        );
      }

      return {
        ...state,
        pendingLaunch: matchedPending ? null : state.pendingLaunch,
        activeRuns: remaining,
        clearedActiveRunIds: state.clearedActiveRunIds.filter((id) => id !== runId),
        traceHydration: matchedLatest ? "unavailable" : state.traceHydration,
        launchStatusNote: note,
        chatTurns: nextChatTurns,
        ingestionRuns: nextIngestionRuns,
      };
    }

    case "details_error": {
      const runId = action.runId;
      const matchedActive = Boolean(state.activeRuns[runId]);
      const matchedLatest = state.latestRunId === runId;
      if (!matchedActive && !matchedLatest) {
        return state;
      }
      // Never clear activeRuns on transient network/API errors
      return {
        ...state,
        traceHydration: matchedActive
          ? state.traceHydration === "ready"
            ? "ready"
            : "running_unstreamed"
          : state.traceHydration === "loading"
          ? "unavailable"
          : state.traceHydration,
        launchStatusNote: action.message,
      };
    }

    case "compare_accepted": {
      const nextPending =
        action.pendingLaunchId && state.pendingLaunch?.runId === action.pendingLaunchId
          ? null
          : state.pendingLaunch;
      return {
        ...state,
        pendingLaunch: nextPending,
        activeCompareGroup: {
          groupId: action.groupId,
          runAId: action.runAId,
          runBId: action.runBId,
          status: "running",
        },
        activeRuns: {
          ...state.activeRuns,
          [action.runAId]: { runId: action.runAId, role: "compare_a", status: "running" },
          [action.runBId]: { runId: action.runBId, role: "compare_b", status: "running" },
        },
        launchStatusNote: null,
      };
    }

    case "compare_cancel_requested": {
      if (!state.activeCompareGroup || state.activeCompareGroup.groupId !== action.groupId) {
        return state;
      }
      const { runAId, runBId } = state.activeCompareGroup;
      const nextActive = { ...state.activeRuns };
      if (nextActive[runAId]) {
        nextActive[runAId] = { ...nextActive[runAId], status: "cancelling" };
      }
      if (nextActive[runBId]) {
        nextActive[runBId] = { ...nextActive[runBId], status: "cancelling" };
      }
      return {
        ...state,
        activeCompareGroup: { ...state.activeCompareGroup, status: "cancelling" },
        activeRuns: nextActive,
      };
    }

    case "compare_updated": {
      if (!state.activeCompareGroup || state.activeCompareGroup.groupId !== action.groupId) {
        return state;
      }
      const nextActive = { ...state.activeRuns };
      const termStatuses = new Set(["finished", "error", "cancelled"]);
      if (action.runAStatus && termStatuses.has(action.runAStatus.toLowerCase())) {
        delete nextActive[state.activeCompareGroup.runAId];
      }
      if (action.runBStatus && termStatuses.has(action.runBStatus.toLowerCase())) {
        delete nextActive[state.activeCompareGroup.runBId];
      }
      if (termStatuses.has(action.status.toLowerCase())) {
        return finalizeCompareIfSettled({ ...state, activeRuns: nextActive }, action.groupId, action.status);
      }
      return {
        ...state,
        activeRuns: nextActive,
      };
    }

    case "compare_finished":
      return finalizeCompareIfSettled(state, action.groupId, action.status);

    case "set_draft_query":
      if (state.draftQuery === action.draftQuery) return state;
      return { ...state, draftQuery: action.draftQuery };

    case "clear_presentation": {
      const busy = isModeBusy(state);
      const activePrimaryIds = Object.values(state.activeRuns)
        .filter((r) => r.role === "primary")
        .map((r) => r.runId);
      const keptIngestionRuns =
        targetMode === "ingestion"
          ? state.ingestionRuns.filter((r) => r.status === "running" || r.status === "cancelling")
          : [];
      return {
        ...state,
        chatTurns: [],
        ingestionRuns: keptIngestionRuns,
        streamingAnswer: "",
        sources: [],
        events: busy ? state.events : [],
        activeRunNotice: busy
          ? targetMode === "query"
            ? "Query run continues in background; previous chat cleared."
            : "Ingestion run continues in background; completed history cleared."
          : null,
        clearedActiveRunIds:
          targetMode === "query" && busy
            ? Array.from(new Set([...state.clearedActiveRunIds, ...activePrimaryIds]))
            : state.clearedActiveRunIds,
        draftQuery: busy ? state.draftQuery : "",
      };
    }

    case "reset_for_loaded_workflow": {
      if (action.preserveIfBusy && isModeBusy(state)) {
        return {
          ...state,
          activeRunNotice:
            targetMode === "query"
              ? "Previous query run continues against its captured workflow."
              : "Previous ingestion run continues against its captured workflow.",
        };
      }
      if (isModeBusy(state)) {
        return state;
      }
      return {
        ...state,
        runSnapshot: null,
        latestRunId: null,
        traceHydration: "none",
        nodeRuns: [],
        nodeRunStates: {},
        events: [],
        sources: [],
        streamingAnswer: "",
        activeRunNotice: null,
        launchStatusNote: null,
      };
    }

    case "hydrate_persisted":
      return {
        ...state,
        ...action.patch,
      };

    case "set_launch_note":
      if (state.launchStatusNote === action.note) return state;
      return { ...state, launchStatusNote: action.note };
  }
}

export function clearModePresentationHistory(
  states: ModeRunStates,
  targetMode: GraphMode
): ModeRunStates {
  return routeRunUpdate(states, targetMode, { type: "clear_presentation" });
}

export function routeRunUpdate(
  states: ModeRunStates,
  targetMode: GraphMode,
  action: RunStateAction
): ModeRunStates {
  const prev = states[targetMode];
  const next = applySingleModeAction(prev, targetMode, action);
  if (next === prev) {
    return states;
  }
  return {
    ...states,
    [targetMode]: next,
  };
}
