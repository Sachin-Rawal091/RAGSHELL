import type { NodeExecutionState, NodeRunStatus } from "../types";
import type { TraceModel } from "./traceEventModel";

export type NonIdleNodeRunStatus = Exclude<NodeRunStatus, "idle">;

export interface NodeStatusMeta {
  status: NonIdleNodeRunStatus;
  label: string;
  statusClass: string;
}

const NODE_STATUS_META: Record<NonIdleNodeRunStatus, NodeStatusMeta> = {
  running: {
    status: "running",
    label: "Running",
    statusClass: "is-running",
  },
  success: {
    status: "success",
    label: "Done",
    statusClass: "is-success",
  },
  cached: {
    status: "cached",
    label: "Cached",
    statusClass: "is-cached",
  },
  error: {
    status: "error",
    label: "Error",
    statusClass: "is-error",
  },
  skipped: {
    status: "skipped",
    label: "Skipped",
    statusClass: "is-skipped",
  },
};

/**
 * Convert a unified TraceModel into per-node canvas execution states so canvas
 * node coloring and the Trace panel are driven by the exact same event stream.
 * Unstarted "waiting" rows map to "idle" to preserve the existing NodeRunStatus contract.
 */
export function deriveNodeRunStatesFromTrace(
  model: TraceModel
): Record<string, NodeExecutionState> {
  const out: Record<string, NodeExecutionState> = {};
  for (const row of model.rows) {
    const status: NodeRunStatus = row.status === "waiting" ? "idle" : row.status;
    const state: NodeExecutionState = { status };
    if (typeof row.durationMs === "number") {
      state.durationMs = row.durationMs;
    }
    if (row.originalDurationMs !== undefined) {
      state.originalDurationMs = row.originalDurationMs;
    }
    if (row.error !== undefined) {
      state.error = row.error;
    }
    out[row.nodeId] = state;
  }
  return out;
}

/**
 * Return the accessible status label and CSS class for any active execution status.
 * Returns null for undefined or idle nodes.
 */
export function getNodeStatusMeta(
  runState: NodeExecutionState | undefined
): NodeStatusMeta | null {
  if (!runState || runState.status === "idle") {
    return null;
  }
  return NODE_STATUS_META[runState.status] ?? null;
}

/**
 * Build the node card class list keeping the lime selection ring orthogonal
 * to runtime execution status classes.
 */
export function resolveNodeContainerClassName(
  runState: NodeExecutionState | undefined,
  selected: boolean
): string {
  const classes = ["rs-node"];
  const meta = getNodeStatusMeta(runState);
  if (meta) {
    classes.push(meta.statusClass);
    if (meta.status === "running") {
      classes.push("ragshell-node-running");
    }
  }
  if (selected) {
    classes.push("is-selected");
  }
  return classes.join(" ");
}
