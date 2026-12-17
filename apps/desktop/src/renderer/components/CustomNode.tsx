import React from "react";
import { Handle, Position, NodeProps } from "@xyflow/react";
import { AlertCircle, ArrowRight, CheckCircle2, Loader2, Trash2, Zap } from "lucide-react";
import { NodeExecutionState, NodeManifest, PORT_COLORS } from "../types";
import { canConnectToActive } from "../utils/edgeUtils";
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

export const CustomNode: React.FC<NodeProps> = React.memo(({ id, data, selected }) => {
  const nodeData = isCustomNodeData(data) ? data : null;
  const { activeConnection, nodes, manifests } = useConnectionPreview();
  const manifest =
    (nodeData?.manifestId ? manifests[nodeData.manifestId] : undefined) ?? nodeData?.manifest;

  if (!manifest) {
    return (
      <div style={{ padding: "8px", border: "1px solid red", background: "#222", color: "#fff" }}>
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
  const runStatus = runState?.status;
  const runBorderColor =
    runStatus === "running"
      ? "#f59e0b"
      : runStatus === "success"
      ? "#22c55e"
      : runStatus === "cached"
      ? "#06b6d4"
      : runStatus === "skipped"
      ? "#64748b"
      : runStatus === "error"
      ? "#ef4444"
      : null;

  return (
    <div
      className={runStatus === "running" ? "ragshell-node-running" : undefined}
      style={{
        minWidth: "220px",
        backgroundColor: "#1e293b",
        border: selected
          ? "2px solid #38bdf8"
          : runBorderColor
          ? `2px solid ${runBorderColor}`
          : "1px solid #334155",
        borderRadius: "8px",
        boxShadow: selected
          ? "0 0 12px rgba(56, 189, 248, 0.4)"
          : runStatus === "error"
          ? "0 0 12px rgba(239, 68, 68, 0.35)"
          : runStatus === "success"
          ? "0 0 10px rgba(34, 197, 94, 0.25)"
          : "0 4px 6px -1px rgba(0, 0, 0, 0.3)",
        color: "#f8fafc",
        fontFamily: "inherit",
        transition: "border-color 0.15s ease, box-shadow 0.15s ease",
      }}
    >
      {/* Node Header */}
      <div
        style={{
          padding: "8px 12px",
          backgroundColor: "#0f172a",
          borderBottom: "1px solid #334155",
          borderTopLeftRadius: "7px",
          borderTopRightRadius: "7px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "6px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <span style={{ fontWeight: 600, fontSize: "13px" }}>{manifest.id.replace(/_/g, " ")}</span>
          {nodeData?.indexStatus && (
            <span
              style={{
                fontSize: "10px",
                padding: "1px 6px",
                borderRadius: "4px",
                fontWeight: 600,
                backgroundColor:
                  nodeData.indexStatus === "fresh"
                    ? "#065f46"
                    : nodeData.indexStatus === "stale" || nodeData.indexStatus === "legacy"
                    ? "#854d0e"
                    : "#991b1b",
                color:
                  nodeData.indexStatus === "fresh"
                    ? "#34d399"
                    : nodeData.indexStatus === "stale" || nodeData.indexStatus === "legacy"
                    ? "#fde047"
                    : "#fca5a5",
              }}
            >
              {nodeData.indexStatus}
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <span
            style={{
              fontSize: "10px",
              textTransform: "uppercase",
              fontWeight: 700,
              padding: "2px 6px",
              backgroundColor: "#334155",
              borderRadius: "4px",
              color: "#94a3b8",
            }}
          >
            {manifest.category}
          </span>

          {nodeData?.onDelete && (
            <button
              type="button"
              onClick={handleDelete}
              aria-label={`Delete ${manifest.id.replace(/_/g, " ")}`}
              title="Delete component"
              style={{
                background: "transparent",
                border: "none",
                borderRadius: "4px",
                padding: "3px 4px",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#64748b",
                transition: "all 0.15s ease",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = "rgba(239, 68, 68, 0.2)";
                e.currentTarget.style.color = "#ef4444";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = "transparent";
                e.currentTarget.style.color = "#64748b";
              }}
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Active Execution Status Strip (with icon + text for accessibility) */}
      {runStatus && runStatus !== "idle" && (
        <div
          style={{
            padding: "3px 12px",
            backgroundColor:
              runStatus === "error"
                ? "rgba(127, 29, 29, 0.6)"
                : runStatus === "running"
                ? "rgba(120, 53, 15, 0.55)"
                : runStatus === "cached"
                ? "rgba(8, 51, 68, 0.65)"
                : runStatus === "skipped"
                ? "rgba(51, 65, 85, 0.65)"
                : "rgba(6, 78, 59, 0.55)",
            borderBottom: "1px solid #263449",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: "10px",
            fontWeight: 600,
            color:
              runStatus === "error"
                ? "#fca5a5"
                : runStatus === "running"
                ? "#fde68a"
                : runStatus === "cached"
                ? "#67e8f9"
                : runStatus === "skipped"
                ? "#cbd5e1"
                : "#86efac",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
            {runStatus === "running" && <Loader2 size={11} className="ragshell-spin" aria-hidden="true" />}
            {runStatus === "success" && <CheckCircle2 size={11} aria-hidden="true" />}
            {runStatus === "cached" && <Zap size={11} aria-hidden="true" />}
            {runStatus === "skipped" && <ArrowRight size={11} aria-hidden="true" />}
            {runStatus === "error" && <AlertCircle size={11} aria-hidden="true" />}
            {runStatus === "running"
              ? "Running"
              : runStatus === "cached"
              ? "Cached"
              : runStatus === "skipped"
              ? "Skipped"
              : runStatus === "error"
              ? "Error"
              : "Done"}
          </span>
          {typeof runState?.durationMs === "number" && runStatus === "success" && (
            <span>{runState.durationMs.toFixed(0)} ms</span>
          )}
        </div>
      )}

      {/* Active Model Summary Chip (when configured) */}
      {typeof nodeData?.config?.model === "string" && nodeData.config.model.trim() && (
        <div
          title={nodeData.config.model}
          style={{
            padding: "4px 12px",
            backgroundColor: "rgba(15, 23, 42, 0.55)",
            borderBottom: "1px solid #263449",
            fontSize: "11px",
            fontFamily: "monospace",
            color: "#7dd3fc",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            maxWidth: "240px",
          }}
        >
          {nodeData.config.model}
        </div>
      )}

      {/* Ports Area */}
      <div style={{ padding: "8px 0", display: "flex", flexDirection: "column", gap: "8px" }}>
        {/* Input Ports (Left) */}
        {manifest.inputs.map((port) => {
          const color = PORT_COLORS[port.type] || "#94a3b8";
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
              title={`Drag or click to connect (${port.type})`}
              style={{
                position: "relative",
                display: "flex",
                alignItems: "center",
                paddingLeft: "14px",
                height: "22px",
                opacity: portState === "incompatible" ? 0.45 : 1,
                transition: "opacity 0.12s ease",
              }}
            >
              <Handle
                type="target"
                position={Position.Left}
                id={port.name}
                className={stateClass}
                title={`Input: ${port.name} (${port.type}) — drag or click to connect`}
                style={{
                  left: 0,
                  width: "14px",
                  height: "14px",
                  backgroundColor: color,
                  border: "2.5px solid #0f172a",
                  zIndex: 10,
                  boxShadow:
                    portState === "compatible" || portState === "active"
                      ? `0 0 0 3px ${color}55, 0 0 12px ${color}`
                      : `0 0 0 2px ${color}33`,
                }}
              />
              <span style={{ fontSize: "12px", color: "#cbd5e1", marginRight: "6px" }}>
                {port.name}
              </span>
              <span
                style={{
                  fontSize: "10px",
                  color,
                  fontWeight: 600,
                  opacity: 0.9,
                }}
              >
                ({port.type})
              </span>
            </div>
          );
        })}

        {/* Output Ports (Right) */}
        {manifest.outputs.map((port) => {
          const color = PORT_COLORS[port.type] || "#94a3b8";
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
              title={`Drag or click to connect (${port.type})`}
              style={{
                position: "relative",
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-end",
                paddingRight: "14px",
                height: "22px",
                opacity: portState === "incompatible" ? 0.45 : 1,
                transition: "opacity 0.12s ease",
              }}
            >
              <span
                style={{
                  fontSize: "10px",
                  color,
                  fontWeight: 600,
                  opacity: 0.9,
                  marginRight: "6px",
                }}
              >
                ({port.type})
              </span>
              <span style={{ fontSize: "12px", color: "#cbd5e1" }}>
                {port.name}
              </span>
              <Handle
                type="source"
                position={Position.Right}
                id={port.name}
                className={stateClass}
                title={`Output: ${port.name} (${port.type}) — drag or click to connect`}
                style={{
                  right: 0,
                  width: "14px",
                  height: "14px",
                  backgroundColor: color,
                  border: "2.5px solid #0f172a",
                  zIndex: 10,
                  boxShadow:
                    portState === "compatible" || portState === "active"
                      ? `0 0 0 3px ${color}55, 0 0 12px ${color}`
                      : `0 0 0 2px ${color}33`,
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
