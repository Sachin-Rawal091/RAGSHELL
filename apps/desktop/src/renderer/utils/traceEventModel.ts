import type { NodeRun, RunEvent } from "../types";

export type TraceRowStatus =
  | "waiting"
  | "running"
  | "success"
  | "cached"
  | "error"
  | "skipped";

export type TraceRunStatus = "idle" | "running" | "done" | "error" | "cancelled";

export interface TraceNodeRow {
  nodeId: string;
  label: string;
  status: TraceRowStatus;
  durationMs?: number;
  originalDurationMs?: number | null;
  error?: string;
  inputs?: unknown;
  outputs?: unknown;
  streamText: string;
  tokenCount: number;
  progressText?: string;
  iteration: number;
  cacheHit: boolean;
  startedAtMs?: number;
  finishedAtMs?: number;
  autoExpanded: boolean;
}

import { MAX_STREAM_TEXT_CHARS } from "./chatUtils";

const CLIENT_SECRET_RE =
  /(?:authorization["']?\s*:\s*["']?(?:bearer|basic)\s+|bearer\s+|x-api-key["']?\s*:\s*["']?|x-goog-api-key["']?\s*:\s*["']?|x-ragshell-main-secret["']?\s*:\s*["']?|["']?(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|ws[_-]?ticket|password|credential)["']?\s*[=:]\s*["']?)([^\s"',;}{&]+)|\b(?:sk-[a-zA-Z0-9_-]{8,}|gsk_[a-zA-Z0-9_-]{8,}|AIza[a-zA-Z0-9_-]{8,})\b/gi;

export function redactClientText(input: string): string {
  if (!input) return input;
  return input.replace(CLIENT_SECRET_RE, (full, val?: string) => {
    if (val) {
      return `${full.slice(0, full.length - val.length)}[REDACTED]`;
    }
    return "[REDACTED]";
  });
}

export interface TraceModel {
  runStatus: TraceRunStatus;
  headline: string;
  failedNodeId: string | null;
  rows: TraceNodeRow[];
  totalNodes: number;
  completedCount: number;
  cachedCount: number;
  runningCount: number;
  failedCount: number;
  skippedCount: number;
  waitingCount: number;
  totalDoneDurationMs: number;
  elapsedMs: number | undefined;
  progressPercent: number;
  orderedEvents: RunEvent[];
  dedupedEventCount: number;
}

export interface BuildTraceModelOptions {
  nodeRuns?: NodeRun[];
  expectedNodeIds?: string[];
  nodeLabels?: Record<string, string>;
  isRunningOverride?: boolean;
  isCancelling?: boolean;
}

function parseTimestampMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function extractTokenText(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (typeof obj.token === "string") return obj.token;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.delta === "string") return obj.delta;
  }
  return null;
}

function extractErrorMessage(data: unknown): string {
  if (typeof data === "string") return data;
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (typeof obj.error === "string") return obj.error;
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.detail === "string") return obj.detail;
  }
  return data ? String(data) : "Node execution failed";
}

function isCancelledMessage(msg: string): boolean {
  return /\bcancel(l?ed|lation)?\b/i.test(msg);
}

function isSkippedOutputs(outputs: unknown, cacheKey?: string): boolean {
  if (typeof cacheKey === "string" && cacheKey.startsWith("skipped:")) {
    return true;
  }
  if (outputs && typeof outputs === "object" && "__skipped__" in (outputs as Record<string, unknown>)) {
    return true;
  }
  return false;
}

/**
 * Stably sort RunEvents by numeric seq ascending (falling back to timestamp and original index)
 * and deduplicate identical numeric seq values so out-of-order / replayed streams converge cleanly.
 */
export function normalizeAndDedupeEvents(events: RunEvent[]): RunEvent[] {
  if (events.length === 0) return [];
  const indexed = events.map((event, idx) => ({
    event,
    idx,
    hasSeq: typeof event.seq === "number" && Number.isFinite(event.seq),
    seq: typeof event.seq === "number" && Number.isFinite(event.seq) ? event.seq : Number.POSITIVE_INFINITY,
    ts: parseTimestampMs(event.timestamp) ?? Number.POSITIVE_INFINITY,
  }));

  indexed.sort((a, b) => {
    if (a.hasSeq && b.hasSeq && a.seq !== b.seq) return a.seq - b.seq;
    if (a.hasSeq !== b.hasSeq) return a.hasSeq ? -1 : 1;
    if (a.ts !== b.ts) return a.ts - b.ts;
    return a.idx - b.idx;
  });

  const seenSeq = new Set<number>();
  const out: RunEvent[] = [];
  for (const item of indexed) {
    if (item.hasSeq) {
      if (seenSeq.has(item.seq)) continue;
      seenSeq.add(item.seq);
    }
    out.push(item.event);
  }
  return out;
}

/**
 * Pure event-driven state reducer transforming RunEvents + optional persisted NodeRun records
 * into a unified TraceModel shared between Builder Trace (Step 5c) and Chat Inspector (Step 6).
 */
export function buildTraceModel(
  events: RunEvent[],
  options: BuildTraceModelOptions = {}
): TraceModel {
  const orderedEvents = normalizeAndDedupeEvents(events);
  const nodeRuns = options.nodeRuns ?? [];
  const expectedNodeIds = options.expectedNodeIds ?? [];
  const nodeLabels = options.nodeLabels ?? {};

  const rowMap = new Map<string, TraceNodeRow>();
  const ensureRow = (nodeId: string): TraceNodeRow => {
    let row = rowMap.get(nodeId);
    if (!row) {
      row = {
        nodeId,
        label: nodeLabels[nodeId] || nodeId,
        status: "waiting",
        streamText: "",
        tokenCount: 0,
        iteration: 1,
        cacheHit: false,
        autoExpanded: false,
      };
      rowMap.set(nodeId, row);
    }
    return row;
  };

  let graphFinished = false;
  let graphCancelled = false;
  let graphError = false;
  let failedNodeId: string | null = null;
  let minTs: number | undefined;
  let maxTs: number | undefined;

  const trackTs = (ts: number | undefined) => {
    if (ts === undefined) return;
    if (minTs === undefined || ts < minTs) minTs = ts;
    if (maxTs === undefined || ts > maxTs) maxTs = ts;
  };

  // 1. Reduce normalized live events in deterministic order
  for (const ev of orderedEvents) {
    const ts = parseTimestampMs(ev.timestamp);
    trackTs(ts);

    const nid = typeof ev.node_id === "string" && ev.node_id.trim() ? ev.node_id.trim() : null;
    if (!nid) {
      if (ev.type === "error") {
        const msg = extractErrorMessage(ev.data);
        if (isCancelledMessage(msg)) {
          graphCancelled = true;
        } else {
          graphError = true;
        }
        graphFinished = true;
      } else if (ev.type === "finished") {
        const dataObj =
          ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : null;
        if (dataObj?.cancelled === true || dataObj?.status === "cancelled") {
          graphCancelled = true;
        } else if (dataObj?.status === "error") {
          graphError = true;
        }
        graphFinished = true;
      }
      continue;
    }

    const row = ensureRow(nid);
    const dataObj =
      ev.data && typeof ev.data === "object" && !Array.isArray(ev.data)
        ? (ev.data as Record<string, unknown>)
        : null;

    if (typeof dataObj?.iteration === "number" && dataObj.iteration >= 1) {
      row.iteration = dataObj.iteration;
    }

    if (ev.type === "started") {
      if (row.status !== "error") {
        row.status = "running";
        row.startedAtMs = row.startedAtMs ?? ts;
        if (dataObj && "inputs" in dataObj && dataObj.inputs !== undefined) {
          row.inputs = dataObj.inputs;
        }
      }
    } else if (ev.type === "progress") {
      if (row.status === "waiting") {
        row.status = "running";
      }
      row.progressText =
        typeof ev.data === "string"
          ? ev.data
          : typeof dataObj?.message === "string"
          ? dataObj.message
          : undefined;
    } else if (ev.type === "token") {
      const piece = extractTokenText(ev.data);
      if (piece) {
        if (row.streamText.length < MAX_STREAM_TEXT_CHARS) {
          const remaining = MAX_STREAM_TEXT_CHARS - row.streamText.length;
          row.streamText += piece.length > remaining ? piece.slice(0, remaining) : piece;
        }
        row.tokenCount += 1;
      }
      if (row.status === "waiting") {
        row.status = "running";
        row.startedAtMs = row.startedAtMs ?? ts;
      }
      row.autoExpanded = true;
    } else if (ev.type === "output") {
      row.outputs = dataObj && "outputs" in dataObj ? dataObj.outputs : ev.data;
    } else if (ev.type === "error") {
      const errMsg = extractErrorMessage(ev.data);
      if (isCancelledMessage(errMsg)) {
        row.status = "skipped";
        graphCancelled = true;
      } else {
        row.status = "error";
        row.error = errMsg;
        row.autoExpanded = true;
        row.finishedAtMs = ts ?? row.finishedAtMs;
        if (
          row.durationMs === undefined &&
          row.startedAtMs !== undefined &&
          row.finishedAtMs !== undefined
        ) {
          row.durationMs = Math.max(0, row.finishedAtMs - row.startedAtMs);
        }
        if (!failedNodeId) failedNodeId = nid;
        graphError = true;
      }
    } else if (ev.type === "finished") {
      // Never let a late non-error finished event overwrite an error state.
      if (row.status === "error") {
        continue;
      }
      row.finishedAtMs = ts ?? row.finishedAtMs;
      const isSkipped = Boolean(dataObj?.skipped);
      const isCached = Boolean(dataObj?.cache_hit);
      if (isSkipped) {
        // Never downgrade a node that already ran successfully in an earlier loop iteration.
        if (row.status === "success" || row.status === "cached") {
          continue;
        }
        row.status = "skipped";
      } else if (isCached) {
        row.status = "cached";
        row.cacheHit = true;
      } else {
        row.status = "success";
      }
      if (typeof dataObj?.duration_ms === "number" && Number.isFinite(dataObj.duration_ms)) {
        row.durationMs = dataObj.duration_ms;
      } else if (row.startedAtMs !== undefined && row.finishedAtMs !== undefined) {
        row.durationMs = Math.max(0, row.finishedAtMs - row.startedAtMs);
      }
      if (
        typeof dataObj?.original_duration_ms === "number" &&
        Number.isFinite(dataObj.original_duration_ms)
      ) {
        row.originalDurationMs = dataObj.original_duration_ms;
      }
      if (dataObj && "inputs" in dataObj && dataObj.inputs !== undefined) {
        row.inputs = dataObj.inputs;
      }
      if (dataObj && "outputs" in dataObj && dataObj.outputs !== undefined) {
        row.outputs = dataObj.outputs;
      }
    }
  }

  // 2. Hydrate missing/richer details from persisted NodeRun rows (reload / historical runs)
  for (const nr of nodeRuns) {
    const row = ensureRow(nr.node_id);
    if (nr.inputs !== undefined && row.inputs === undefined) {
      row.inputs = nr.inputs;
    }
    if (nr.outputs !== undefined && row.outputs === undefined) {
      row.outputs = nr.outputs;
    }
    if (typeof nr.iteration === "number" && nr.iteration > row.iteration) {
      row.iteration = nr.iteration;
    }
    if (typeof nr.original_duration_ms === "number") {
      row.originalDurationMs = nr.original_duration_ms;
    }
    if (typeof nr.duration_ms === "number" && row.durationMs === undefined) {
      row.durationMs = nr.duration_ms;
    }
    if (nr.error) {
      if (isCancelledMessage(nr.error)) {
        if (row.status === "waiting" || row.status === "running") {
          row.status = "skipped";
        }
        graphCancelled = true;
      } else {
        row.status = "error";
        row.error = nr.error;
        row.autoExpanded = true;
        if (!failedNodeId) failedNodeId = nr.node_id;
        graphError = true;
      }
    } else if (row.status === "waiting") {
      if (isSkippedOutputs(nr.outputs, nr.cache_key)) {
        row.status = "skipped";
      } else if (nr.cache_hit) {
        row.status = "cached";
        row.cacheHit = true;
      } else {
        row.status = "success";
      }
    }
  }

  // 3. Append any expected graph nodes that never emitted events
  for (const expectedId of expectedNodeIds) {
    if (!rowMap.has(expectedId)) {
      ensureRow(expectedId);
    }
  }

  // 4. Resolve terminal run status and update waiting/running rows accordingly
  const initialRows = Array.from(rowMap.values());
  let runStatus: TraceRunStatus = "idle";
  if (graphCancelled) {
    runStatus = "cancelled";
  } else if (graphError || failedNodeId) {
    runStatus = "error";
  } else if (options.isRunningOverride || options.isCancelling) {
    runStatus = "running";
  } else if (initialRows.some((r) => r.status === "running")) {
    runStatus = graphFinished ? "done" : "running";
  } else if (initialRows.some((r) => r.status !== "waiting")) {
    runStatus = "done";
  }

  if (runStatus === "error" || runStatus === "cancelled") {
    for (const row of initialRows) {
      if (row.status === "waiting" || row.status === "running") {
        row.status = "skipped";
      }
    }
  }

  for (const row of initialRows) {
    if (
      row.status === "running" &&
      row.durationMs === undefined &&
      row.startedAtMs !== undefined &&
      maxTs !== undefined
    ) {
      row.durationMs = Math.max(0, maxTs - row.startedAtMs);
    }
  }

  let completedCount = 0;
  let cachedCount = 0;
  let runningCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let waitingCount = 0;
  let totalDoneDurationMs = 0;

  for (const row of initialRows) {
    if (row.status === "success") {
      completedCount += 1;
      if (typeof row.durationMs === "number") totalDoneDurationMs += row.durationMs;
    } else if (row.status === "cached") {
      completedCount += 1;
      cachedCount += 1;
      if (typeof row.durationMs === "number") totalDoneDurationMs += row.durationMs;
    } else if (row.status === "running") {
      runningCount += 1;
    } else if (row.status === "error") {
      failedCount += 1;
    } else if (row.status === "skipped") {
      skippedCount += 1;
    } else {
      waitingCount += 1;
    }
  }

  const totalNodes = initialRows.length;
  const activeIndex = Math.min(totalNodes, completedCount + runningCount);
  const progressPercent =
    totalNodes === 0
      ? 0
      : runStatus === "done"
      ? 100
      : Math.round(((completedCount + failedCount + skippedCount) / totalNodes) * 100);

  let headline = "No trace recorded";
  if (runStatus === "running") {
    headline = options.isCancelling
      ? `Cancelling (${completedCount} of ${totalNodes} done)`
      : `Running ${activeIndex} of ${totalNodes}`;
  } else if (runStatus === "error") {
    headline = failedNodeId ? `Failed at ${nodeLabels[failedNodeId] || failedNodeId}` : "Run failed";
  } else if (runStatus === "cancelled") {
    headline = `Cancelled (${completedCount} of ${totalNodes} done)`;
  } else if (runStatus === "done") {
    headline = `Completed ${completedCount} of ${totalNodes}`;
  }

  const elapsedMs =
    minTs !== undefined && maxTs !== undefined
      ? Math.max(0, maxTs - minTs)
      : totalDoneDurationMs > 0
      ? totalDoneDurationMs
      : undefined;

  return {
    runStatus,
    headline,
    failedNodeId,
    rows: initialRows,
    totalNodes,
    completedCount,
    cachedCount,
    runningCount,
    failedCount,
    skippedCount,
    waitingCount,
    totalDoneDurationMs: Math.round(totalDoneDurationMs),
    elapsedMs,
    progressPercent,
    orderedEvents,
    dedupedEventCount: orderedEvents.length,
  };
}

/**
 * Determine which rows should auto-expand (failed nodes and live streaming token nodes).
 */
export function getDefaultExpandedNodeIds(model: TraceModel): Set<string> {
  const expanded = new Set<string>();
  for (const row of model.rows) {
    if (row.status === "error" || (row.status === "running" && row.autoExpanded)) {
      expanded.add(row.nodeId);
    }
  }
  return expanded;
}

/**
 * Format duration milliseconds concisely in tabular form (e.g. `2ms`, `1.8s`, `—`).
 */
export function formatTraceDuration(durationMs: number | undefined | null): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) {
    return "—";
  }
  if (durationMs >= 1000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  return `${Math.round(durationMs)}ms`;
}
