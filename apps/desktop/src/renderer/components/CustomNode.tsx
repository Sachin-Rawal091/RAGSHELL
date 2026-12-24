import React from "react";
import { Handle, Position, NodeProps } from "@xyflow/react";
import { AlertCircle, ArrowRight, CheckCircle2, Loader2, Trash2, Zap } from "lucide-react";
import { NodeExecutionState, NodeManifest, PORT_COLORS } from "../types";
import { canConnectToActive } from "../utils/edgeUtils";
import {
  getNodeStatusMeta,
  resolveNodeContainerClassName,
} from "../utils/nodeVisualUtils";
import { formatTraceDuration } from "../utils/traceEventModel";
import { useConnectionPreview } from "./Canvas";

export interface CustomNodeData extends Record<string, unknown> {
  manifestId?: string;
  manifest: NodeManifest;
  config: Record<string, unknown>;
  indexStatus?: "fresh" | "stale" | "mismatch" | "missing" | "legacy";
  runState?: NodeExecutionState;
  onDelete?: (nodeId: string) => void;
}

function isCustomNodeData(
  data: Record<string, unknown> | undefined
): data is CustomNodeData {
  return Boolean(
    data &&
      typeof data === "object" &&
      "manifest" in data &&
      data.manifest &&
      typeof data.manifest === "object"
  );
}

function getIndexStatusClass(
  status: NonNullable<CustomNodeData["indexStatus"]>
): string {
  if (status === "fresh") return "is-fresh";
  if (status === "stale" || status === "legacy") return "is-warn";
  return "is-error";
}

function summarizeError(error: string | undefined): string | null {
  if (!error) return null;
  const firstLine = error.split(/\r?\n/, 1)[0]?.trim() || "";
  if (!firstLine) return null;
  return firstLine.length > 28 ? `${firstLine.slice(0, 27)}…` : firstLine;
}

export const CustomNode: React.FC<NodeProps> = React.memo(({ id, data, selected }) => {
  const nodeData = isCustomNodeData(data) ? data : null;
  const { activeConnection, nodes, manifests } = useConnectionPreview();
  const manifest =
    (nodeData?.manifestId ? manifests[nodeData.manifestId] : undefined) ?? nodeData?.manifest;

  if (!manifest) {
    return (
      <div className="rs-node rs-node-unknown">
        Unknown Node
      </div>
    );
  }

  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (nodeData?.onDelete) {
      nodeData.onDelete(id);
    }
  };

  const getPortVisualState = (
    handleId: string,
    handleType: "source" | "target"
  ): "idle" | "active" | "compatible" | "incompatible" => {
    if (!activeConnection) return "idle";
    if (
      activeConnection.nodeId === id &&
      activeConnection.handleId === handleId &&
      activeConnection.handleType === handleType
    ) {
      return "active";
    }
    return canConnectToActive(
      activeConnection,
      id,
      handleId,
      handleType,
      nodes,
      manifests
    )
      ? "compatible"
      : "incompatible";
  };

  const runState = nodeData?.runState;
  const statusMeta = getNodeStatusMeta(runState);
  const errorSnippet =
    statusMeta?.status === "error" ? summarizeError(runState?.error) : null;
  const nodeTitle = manifest.id.replace(/_/g, " ");

  return (
    <div className={resolveNodeContainerClassName(runState, Boolean(selected))}>
      {/* Node Header */}
      <div className="rs-node-header">
        <div className="rs-node-header-left">
          {statusMeta && (
            <span
              className={`rs-node-status-dot ${statusMeta.statusClass}`}
              aria-hidden="true"
            />
          )}
          <span className="rs-node-title">{nodeTitle}</span>
          {nodeData?.indexStatus && (
            <span
              className={`rs-node-index-badge ${getIndexStatusClass(nodeData.indexStatus)}`}
            >
              {nodeData.indexStatus}
            </span>
          )}
        </div>
        <div className="rs-node-header-right">
          <span className="rs-node-category">{manifest.category}</span>

          {nodeData?.onDelete && (
            <button
              type="button"
              className="rs-node-delete-btn"
              onClick={handleDelete}
              aria-label={`Delete ${nodeTitle}`}
              title="Delete component"
            >
              <Trash2 size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Active Execution Status Strip (icon + label + timing, never color alone) */}
      {statusMeta && (
        <div
          className={`rs-node-status-strip ${statusMeta.statusClass}`}
          title={runState?.error || undefined}
        >
          <span className="rs-node-status-label">
            {statusMeta.status === "running" && (
              <Loader2 size={11} className="ragshell-spin" aria-hidden="true" />
            )}
            {statusMeta.status === "success" && (
              <CheckCircle2 size={11} aria-hidden="true" />
            )}
            {statusMeta.status === "cached" && <Zap size={11} aria-hidden="true" />}
            {statusMeta.status === "skipped" && (
              <ArrowRight size={11} aria-hidden="true" />
            )}
            {statusMeta.status === "error" && (
              <AlertCircle size={11} aria-hidden="true" />
            )}
            <span>{statusMeta.label}</span>
            {errorSnippet && (
              <span className="rs-node-error-snippet">· {errorSnippet}</span>
            )}
          </span>

          <span className="rs-node-status-right">
            {selected && (
              <span className="rs-node-selected-badge">Selected</span>
            )}
            {statusMeta.status === "cached" &&
              typeof runState?.originalDurationMs === "number" &&
              runState.originalDurationMs > 0 && (
                <span className="rs-node-orig-ms">
                  orig {formatTraceDuration(runState.originalDurationMs)}
                </span>
              )}
            {statusMeta.status !== "skipped" &&
              typeof runState?.durationMs === "number" && (
                <span className="rs-node-duration">
                  {formatTraceDuration(runState.durationMs)}
                </span>
              )}
          </span>
        </div>
      )}

      {/* Active Model Summary Chip (when configured) */}
      {typeof nodeData?.config?.model === "string" &&
        nodeData.config.model.trim() && (
          <div className="rs-node-model-chip" title={nodeData.config.model}>
            {nodeData.config.model}
          </div>
        )}

      {/* Ports Area */}
      <div className="rs-node-ports">
        {/* Input Ports (Left) */}
        {manifest.inputs.map((port) => {
          const color = PORT_COLORS[port.type] || "var(--text-secondary)";
          const portState = getPortVisualState(port.name, "target");
          const stateClass =
            portState === "compatible"
              ? "ragshell-port-compatible"
              : portState === "incompatible"
              ? "ragshell-port-incompatible"
              : portState === "active"
              ? "ragshell-port-active"
              : "";

          return (
            <div
              key={`in-${port.name}`}
              className={`rs-node-port-row is-input${
                portState === "incompatible" ? " is-incompatible" : ""
              }`}
              title={`Drag or click to connect (${port.type})`}
            >
              <Handle
                type="target"
                position={Position.Left}
                id={port.name}
                className={`rs-node-handle ${stateClass}`}
                title={`Input: ${port.name} (${port.type}) — drag or click to connect`}
                style={{
                  left: 0,
                  backgroundColor: color,
                  boxShadow:
                    portState === "compatible" || portState === "active"
                      ? `0 0 0 3px color-mix(in srgb, ${color} 35%, transparent), 0 0 12px ${color}`
                      : `0 0 0 2px color-mix(in srgb, ${color} 22%, transparent)`,
                }}
              />
              <span className="rs-node-port-name">{port.name}</span>
              <span className="rs-node-port-type" style={{ color }}>
                ({port.type})
              </span>
            </div>
          );
        })}

        {/* Output Ports (Right) */}
        {manifest.outputs.map((port) => {
          const color = PORT_COLORS[port.type] || "var(--text-secondary)";
          const portState = getPortVisualState(port.name, "source");
          const stateClass =
            portState === "compatible"
              ? "ragshell-port-compatible"
              : portState === "incompatible"
              ? "ragshell-port-incompatible"
              : portState === "active"
              ? "ragshell-port-active"
              : "";

          return (
            <div
              key={`out-${port.name}`}
              className={`rs-node-port-row is-output${
                portState === "incompatible" ? " is-incompatible" : ""
              }`}
              title={`Drag or click to connect (${port.type})`}
            >
              <span className="rs-node-port-type" style={{ color }}>
                ({port.type})
              </span>
              <span className="rs-node-port-name">{port.name}</span>
              <Handle
                type="source"
                position={Position.Right}
                id={port.name}
                className={`rs-node-handle ${stateClass}`}
                title={`Output: ${port.name} (${port.type}) — drag or click to connect`}
                style={{
                  right: 0,
                  backgroundColor: color,
                  boxShadow:
                    portState === "compatible" || portState === "active"
                      ? `0 0 0 3px color-mix(in srgb, ${color} 35%, transparent), 0 0 12px ${color}`
                      : `0 0 0 2px color-mix(in srgb, ${color} 22%, transparent)`,
                }}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
});

CustomNode.displayName = "CustomNode";
