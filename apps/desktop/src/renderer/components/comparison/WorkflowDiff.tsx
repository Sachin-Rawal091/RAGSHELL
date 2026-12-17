import React, { useMemo, useState } from "react";
import { AlertTriangle, GitCompare } from "lucide-react";
import type { WorkflowAlignmentPayload } from "../../types";
import { Badge, Button } from "../ui/primitives";

interface WorkflowDiffProps {
  alignment: WorkflowAlignmentPayload;
  nameA: string;
  nameB: string;
}

type DiffFilter = "all" | "diffs" | "ambiguous" | "swappable";

export const WorkflowDiff: React.FC<WorkflowDiffProps> = ({ alignment, nameA, nameB }) => {
  const [filter, setFilter] = useState<DiffFilter>("all");

  const swappableCount = useMemo(
    () => alignment.components.filter((row) => (row.swap_plan_ids?.length ?? 0) > 0).length,
    [alignment.components]
  );

  const rows = useMemo(() => {
    return alignment.components.filter((row) => {
      if (filter === "diffs") return row.diff_status !== "unchanged";
      if (filter === "ambiguous") return row.ambiguous;
      if (filter === "swappable") return (row.swap_plan_ids?.length ?? 0) > 0;
      return true;
    });
  }, [alignment.components, filter]);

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
        return "Changed Config";
      case "replaced_type":
        return "Replaced";
      case "removed":
        return "Removed (A Only)";
      case "added":
        return "Added (B Only)";
      default:
        return status;
    }
  };

  return (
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
          <GitCompare size={15} color="var(--rs-accent)" aria-hidden="true" />
          <h2 className="rs-cmp-section-title">Side-by-Side Components &amp; Config Diff</h2>
        </div>

        <div style={{ display: "flex", gap: "6px" }}>
          <Button
            variant={filter === "all" ? "primary" : "secondary"}
            size="sm"
            onClick={() => setFilter("all")}
          >
            All ({alignment.summary.total_rows})
          </Button>
          <Button
            variant={filter === "diffs" ? "primary" : "secondary"}
            size="sm"
            onClick={() => setFilter("diffs")}
          >
            Diffs ({alignment.summary.total_rows - alignment.summary.unchanged_count})
          </Button>
          <Button
            variant={filter === "ambiguous" ? "primary" : "secondary"}
            size="sm"
            onClick={() => setFilter("ambiguous")}
          >
            Ambiguous ({alignment.summary.ambiguous_count})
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
        <table className="rs-cmp-table">
          <thead>
            <tr>
              <th>{nameA} (Workflow A)</th>
              <th>Alignment &amp; Diff Status</th>
              <th>{nameB} (Workflow B)</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={3} style={{ textAlign: "center", color: "var(--rs-fg-muted)" }}>
                  No components match this filter.
                </td>
              </tr>
            ) : (
              rows.map((row, idx) => (
                <tr key={`${row.node_a_id || "none"}:${row.node_b_id || "none"}:${idx}`}>
                  <td>
                    {row.node_a_id ? (
                      <div>
                        <strong>{row.node_a_id}</strong>{" "}
                        <code className="rs-mono" style={{ color: "var(--rs-fg-muted)" }}>
                          ({row.node_a_type})
                        </code>
                      </div>
                    ) : (
                      <span style={{ color: "#64748b", fontStyle: "italic" }}>— Not in A —</span>
                    )}
                  </td>
                  <td>
                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <Badge tone={statusTone(row.diff_status)}>{statusLabel(row.diff_status)}</Badge>
                        {row.node_a_id && row.node_b_id && (
                          <span className="rs-tabular" style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
                            conf {row.match_confidence.toFixed(2)}
                          </span>
                        )}
                        {row.ambiguous && (
                          <Badge tone="warning">
                            <AlertTriangle size={10} aria-hidden="true" />
                            Ambiguous (Attribution disabled)
                          </Badge>
                        )}
                      </div>
                      {row.ambiguous && row.alternative_node_ids.length > 0 && (
                        <div style={{ fontSize: "11px", color: "#fcd34d" }}>
                          Candidates: {row.alternative_node_ids.join(", ")}
                        </div>
                      )}
                      {row.config_diffs.length > 0 && (
                        <div style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "11px" }}>
                          {row.config_diffs.map((cd) => (
                            <div key={cd.key} className="rs-mono">
                              <span style={{ color: "var(--rs-fg-muted)" }}>{cd.key}:</span>{" "}
                              <span style={{ color: "#fca5a5" }}>{JSON.stringify(cd.a)}</span> →{" "}
                              <span style={{ color: "#6ee7b7" }}>{JSON.stringify(cd.b)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </td>
                  <td>
                    {row.node_b_id ? (
                      <div>
                        <strong>{row.node_b_id}</strong>{" "}
                        <code className="rs-mono" style={{ color: "var(--rs-fg-muted)" }}>
                          ({row.node_b_type})
                        </code>
                      </div>
                    ) : (
                      <span style={{ color: "#64748b", fontStyle: "italic" }}>— Not in B —</span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
};
