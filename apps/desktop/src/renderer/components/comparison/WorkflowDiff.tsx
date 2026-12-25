import React, { useMemo, useState } from "react";
import { AlertTriangle, ArrowRight, GitCompare } from "lucide-react";
import type { WorkflowAlignmentPayload } from "../../types";
import { Badge, Button } from "../ui/primitives";

interface WorkflowDiffProps {
  alignment: WorkflowAlignmentPayload;
  nameA: string;
  nameB: string;
}

type DiffFilter = "all" | "diffs" | "ambiguous" | "swappable";

export function prettyNodeName(id: string | null | undefined, type?: string | null): string {
  const base = type || id || "node";
  return base
    .replace(/_/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .replace(/\bLlm\b/g, "LLM")
    .replace(/\bBm25\b/g, "BM25")
    .replace(/\bMmr\b/g, "MMR")
    .replace(/\bHttp\b/g, "HTTP")
    .replace(/\bLitellm\b/g, "LiteLLM")
    .replace(/\bLancedb\b/g, "LanceDB");
}

export const WorkflowDiff: React.FC<WorkflowDiffProps> = ({ alignment, nameA, nameB }) => {
  const [filter, setFilter] = useState<DiffFilter>("all");

  const components = alignment.components ?? [];
  const totalCount = components.length;
  const diffsCount = useMemo(
    () => components.filter((r) => r.diff_status !== "unchanged").length,
    [components]
  );
  const ambiguousCount = useMemo(
    () => components.filter((r) => r.ambiguous).length,
    [components]
  );
  const swappableCount = useMemo(
    () => components.filter((row) => (row.swap_plan_ids?.length ?? 0) > 0).length,
    [components]
  );

  const flowA = useMemo(
    () => components.filter((r) => Boolean(r.node_a_id)),
    [components]
  );
  const flowB = useMemo(
    () => components.filter((r) => Boolean(r.node_b_id)),
    [components]
  );

  const rows = useMemo(() => {
    return components.filter((row) => {
      if (filter === "diffs") return row.diff_status !== "unchanged";
      if (filter === "ambiguous") return row.ambiguous;
      if (filter === "swappable") return (row.swap_plan_ids?.length ?? 0) > 0;
      return true;
    });
  }, [components, filter]);

  const statusTone = (status: string) => {
    if (status === "unchanged") return "neutral";
    if (status === "added") return "success";
    if (status === "removed") return "danger";
    if (status === "replaced_type") return "purple";
    return "warning";
  };

  const statusLabel = (status: string) => {
    switch (status) {
      case "unchanged":
        return "Match";
      case "changed_config":
        return "Config Changed";
      case "replaced_type":
        return "Replaced";
      case "removed":
        return "Removed (A Only)";
      case "added":
        return "Added in B";
      default:
        return status;
    }
  };

  const flowChipClass = (status: string, side: "a" | "b") => {
    if (status === "added" && side === "b") return "is-added";
    if (status === "removed" && side === "a") return "is-removed";
    if (status === "changed_config" || status === "replaced_type") return "is-changed";
    return "is-same";
  };

  const unchangedCount = components.filter((r) => r.diff_status === "unchanged").length;
  const addedCount = components.filter((r) => r.diff_status === "added").length;
  const removedCount = components.filter((r) => r.diff_status === "removed").length;
  const changedCount = components.filter(
    (r) => r.diff_status === "changed_config" || r.diff_status === "replaced_type"
  ).length;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
      {/* Visual Pipeline Flow Diff Strip */}
      {components.length > 0 && (
        <section aria-label="Visual pipeline flow comparison" className="rs-cmp-subcard">
          <div style={{ marginBottom: "10px" }}>
            <h3 className="rs-cmp-chart-title">Visual Pipeline Flow</h3>
            <div className="rs-cmp-cell-sub">
              Spot added, removed, or modified stages at a glance.
            </div>
          </div>

          <div className="rs-cmp-flow-rows">
            <div className="rs-cmp-flow-row">
              <div className="rs-cmp-flow-label">
                <span className="rs-cmp-side-badge rs-cmp-side-badge-a">A</span>
                <span>{nameA}</span>
                <span className="rs-cmp-cell-sub" style={{ margin: 0 }}>({flowA.length})</span>
              </div>
              <div className="rs-cmp-flow-strip">
                {flowA.map((row, idx) => (
                  <React.Fragment key={`a-${row.node_a_id}-${idx}`}>
                    {idx > 0 && (
                      <ArrowRight size={13} className="rs-cmp-flow-arrow" aria-hidden="true" />
                    )}
                    <span
                      className={`rs-cmp-flow-node ${flowChipClass(row.diff_status, "a")}`}
                      title={`${row.node_a_id} (${row.node_a_type}) — ${statusLabel(row.diff_status)}`}
                    >
                      {row.diff_status === "removed" ? "− " : row.diff_status === "changed_config" || row.diff_status === "replaced_type" ? "~ " : ""}
                      {prettyNodeName(row.node_a_id, row.node_a_type)}
                    </span>
                  </React.Fragment>
                ))}
              </div>
            </div>

            <div className="rs-cmp-flow-row">
              <div className="rs-cmp-flow-label">
                <span className="rs-cmp-side-badge rs-cmp-side-badge-b">B</span>
                <span>{nameB}</span>
                <span className="rs-cmp-cell-sub" style={{ margin: 0 }}>({flowB.length})</span>
              </div>
              <div className="rs-cmp-flow-strip">
                {flowB.map((row, idx) => (
                  <React.Fragment key={`b-${row.node_b_id}-${idx}`}>
                    {idx > 0 && (
                      <ArrowRight size={13} className="rs-cmp-flow-arrow" aria-hidden="true" />
                    )}
                    <span
                      className={`rs-cmp-flow-node ${flowChipClass(row.diff_status, "b")}`}
                      title={`${row.node_b_id} (${row.node_b_type}) — ${statusLabel(row.diff_status)}`}
                    >
                      {row.diff_status === "added" ? "+ " : row.diff_status === "changed_config" || row.diff_status === "replaced_type" ? "~ " : ""}
                      {prettyNodeName(row.node_b_id, row.node_b_type)}
                    </span>
                  </React.Fragment>
                ))}
              </div>
            </div>
          </div>

          <div className="rs-cmp-meta-strip" style={{ marginTop: "10px" }}>
            <span className="rs-theme-badge rs-theme-badge-neutral">= Unchanged ({unchangedCount})</span>
            <span className="rs-theme-badge rs-theme-badge-success">+ Added in B ({addedCount})</span>
            <span className="rs-theme-badge rs-theme-badge-warning">~ Changed ({changedCount})</span>
            <span className="rs-theme-badge rs-theme-badge-error">− Removed from A ({removedCount})</span>
          </div>
        </section>
      )}

      {/* Side-by-Side Component & Config Diff Table */}
      <section aria-label="Side-by-Side Component and Configuration Diff" className="rs-cmp-card">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "8px",
            marginBottom: "10px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <GitCompare size={15} color="var(--accent-primary)" aria-hidden="true" />
            <h2 className="rs-cmp-section-title">Aligned Component &amp; Config Diff</h2>
          </div>

          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            <Button
              variant={filter === "all" ? "primary" : "secondary"}
              size="sm"
              onClick={() => setFilter("all")}
            >
              All ({totalCount})
            </Button>
            <Button
              variant={filter === "diffs" ? "primary" : "secondary"}
              size="sm"
              onClick={() => setFilter("diffs")}
            >
              Changed ({diffsCount})
            </Button>
            <Button
              variant={filter === "ambiguous" ? "primary" : "secondary"}
              size="sm"
              onClick={() => setFilter("ambiguous")}
            >
              Ambiguous ({ambiguousCount})
            </Button>
            <Button
              variant={filter === "swappable" ? "primary" : "secondary"}
              size="sm"
              onClick={() => setFilter("swappable")}
            >
              Swappable ({swappableCount})
            </Button>
          </div>
        </div>

        <div style={{ overflowX: "auto" }}>
          <table className="rs-cmp-table rs-cmp-table-clean">
            <thead>
              <tr>
                <th>
                  <span className="rs-cmp-col-head">
                    <span className="rs-cmp-dot rs-cmp-dot-a" aria-hidden="true" />
                    <span>A · {nameA}</span>
                  </span>
                </th>
                <th>Change &amp; Config Details</th>
                <th>
                  <span className="rs-cmp-col-head">
                    <span className="rs-cmp-dot rs-cmp-dot-b" aria-hidden="true" />
                    <span>B · {nameB}</span>
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={3} style={{ textAlign: "center", color: "var(--text-secondary)", padding: "18px" }}>
                    {components.length === 0 && (alignment.summary?.total_rows ?? 0) > 0
                      ? "Summary counts were saved, but per-component rows are unavailable for this snapshot."
                      : "No components match this filter."}
                  </td>
                </tr>
              ) : (
                rows.map((row, idx) => (
                  <tr
                    key={`${row.node_a_id || "none"}:${row.node_b_id || "none"}:${idx}`}
                    className={
                      row.diff_status === "added"
                        ? "rs-cmp-row-added"
                        : row.diff_status === "removed"
                        ? "rs-cmp-row-removed"
                        : ""
                    }
                  >
                    <td>
                      {row.node_a_id ? (
                        <div>
                          <strong>{row.node_a_id}</strong>{" "}
                          <code className="rs-mono" style={{ color: "var(--text-secondary)", fontSize: "11px" }}>
                            ({row.node_a_type})
                          </code>
                        </div>
                      ) : (
                        <span style={{ color: "var(--text-secondary)", fontStyle: "italic" }}>—</span>
                      )}
                    </td>
                    <td>
                      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <Badge tone={statusTone(row.diff_status)}>{statusLabel(row.diff_status)}</Badge>
                          {row.node_a_id && row.node_b_id && (
                            <span className="rs-tabular" style={{ fontSize: "11px", color: "var(--text-secondary)" }}>
                              match {(row.match_confidence * 100).toFixed(0)}%
                            </span>
                          )}
                          {row.ambiguous && (
                            <Badge tone="warning">
                              <AlertTriangle size={10} aria-hidden="true" />
                              Ambiguous (swap disabled)
                            </Badge>
                          )}
                        </div>
                        {row.ambiguous && row.alternative_node_ids.length > 0 && (
                          <div style={{ fontSize: "11px", color: "var(--status-warning)" }}>
                            Candidates: {row.alternative_node_ids.join(", ")}
                          </div>
                        )}
                        {row.config_diffs.length > 0 && (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", fontSize: "11px" }}>
                            {row.config_diffs.map((cd) => (
                              <span key={cd.key} className="rs-mono rs-cmp-diff-chip">
                                <span style={{ color: "var(--text-secondary)" }}>{cd.key}:</span>{" "}
                                <span style={{ color: "var(--status-error)" }}>{JSON.stringify(cd.a)}</span> →{" "}
                                <span style={{ color: "var(--status-success)" }}>{JSON.stringify(cd.b)}</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </td>
                    <td>
                      {row.node_b_id ? (
                        <div>
                          <strong>{row.node_b_id}</strong>{" "}
                          <code className="rs-mono" style={{ color: "var(--text-secondary)", fontSize: "11px" }}>
                            ({row.node_b_type})
                          </code>
                        </div>
                      ) : (
                        <span style={{ color: "var(--text-secondary)", fontStyle: "italic" }}>—</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
