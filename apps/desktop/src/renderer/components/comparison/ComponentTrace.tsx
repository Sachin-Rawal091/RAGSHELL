import React, { useState } from "react";
import { ChevronDown, ChevronRight, AlertCircle, Zap } from "lucide-react";
import type { TraceNodePreview } from "../../types";
import { formatCostUsd, formatDurationMs } from "../../utils/comparisonUtils";
import { Badge } from "../ui/primitives";

interface ComponentTraceProps {
  label: string;
  traces: TraceNodePreview[];
}

export const ComponentTrace: React.FC<ComponentTraceProps> = ({ label, traces }) => {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const toggle = (key: string) => {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
      <h4 style={{ margin: 0, fontSize: "12px", fontWeight: 600, color: "var(--rs-fg-muted)" }}>
        {label} Intermediate Component Outputs ({traces.length})
      </h4>
      {traces.length === 0 ? (
        <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>No intermediate node runs recorded.</div>
      ) : (
        traces.map((tr, idx) => {
          const rowKey = `${tr.node_id}:${tr.iteration}:${idx}`;
          const isOpen = Boolean(expanded[rowKey]);
          const hasTokens =
            tr.prompt_tokens != null || tr.completion_tokens != null || tr.total_tokens != null;
          return (
            <div key={rowKey} className="rs-cmp-trace-row">
              <button
                type="button"
                onClick={() => toggle(rowKey)}
                aria-expanded={isOpen}
                className="rs-cmp-trace-btn"
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
                  {isOpen ? (
                    <ChevronDown size={13} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} aria-hidden="true" />
                  )}
                  <strong className="rs-mono">{tr.node_id}</strong>
                  {tr.iteration > 1 && <Badge tone="neutral">iter {tr.iteration}</Badge>}
                  {tr.cache_hit && (
                    <Badge tone="info">
                      <Zap size={10} aria-hidden="true" />
                      Cached
                    </Badge>
                  )}
                  {tr.error && (
                    <Badge tone="danger">
                      <AlertCircle size={10} aria-hidden="true" />
                      Error
                    </Badge>
                  )}
                </span>
                <span className="rs-tabular" style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
                  {formatDurationMs(tr.duration_ms)}
                  {hasTokens ? ` · ${tr.total_tokens ?? "?"} tok` : ""}
                  {` · ${formatCostUsd(tr.cost_usd, tr.cost_source)}`}
                  {tr.cache_hit && tr.cached_original_cost_usd != null
                    ? ` (orig ${formatCostUsd(tr.cached_original_cost_usd, tr.cached_original_cost_source)})`
                    : ""}
                </span>
              </button>
              {tr.error && (
                <div style={{ padding: "4px 10px 6px", fontSize: "11px", color: "var(--status-error)" }}>
                  {tr.error}
                </div>
              )}
              {isOpen && (
                <div style={{ borderTop: "1px solid var(--rs-border)" }}>
                  {tr.inputs_preview !== undefined && (
                    <>
                      <div style={{ padding: "4px 10px 2px", fontSize: "10px", fontWeight: 600, color: "var(--rs-fg-muted)", textTransform: "uppercase" }}>
                        Inputs (bounded)
                      </div>
                      <pre className="rs-cmp-pre" style={{ borderTop: "none" }}>
                        {JSON.stringify(tr.inputs_preview ?? null, null, 2)}
                      </pre>
                    </>
                  )}
                  <div style={{ padding: "4px 10px 2px", fontSize: "10px", fontWeight: 600, color: "var(--rs-fg-muted)", textTransform: "uppercase" }}>
                    Outputs (bounded)
                  </div>
                  <pre className="rs-cmp-pre" style={{ borderTop: "none" }}>
                    {JSON.stringify(tr.outputs_preview ?? null, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
};
