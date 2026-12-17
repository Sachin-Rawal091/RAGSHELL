import React, { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Layers } from "lucide-react";
import type { ComparisonCaseRecord, ComparisonDetail, ComparisonTrialRecord } from "../../types";
import { formatCostUsd, formatDurationMs } from "../../utils/comparisonUtils";
import { Badge, Button } from "../ui/primitives";
import { ComponentTrace } from "./ComponentTrace";

interface CaseResultsProps {
  comparison: ComparisonDetail;
  selectedCaseIndex: number;
  onSelectCaseIndex: (idx: number) => void;
}

export const CaseResults: React.FC<CaseResultsProps> = ({
  comparison,
  selectedCaseIndex,
  onSelectCaseIndex,
}) => {
  const cases = comparison.cases ?? [];
  const activeCase: ComparisonCaseRecord | undefined =
    cases[selectedCaseIndex] ?? cases[0];

  const [selectedTrialIdx, setSelectedTrialIdx] = useState<number>(1);

  const measuredTrials = useMemo(
    () => (activeCase?.trials ?? []).filter((t) => !t.warmup_excluded),
    [activeCase]
  );
  const trialNumbers = useMemo(() => {
    const nums = Array.from(new Set(measuredTrials.map((t) => t.trial_index))).sort(
      (x, y) => x - y
    );
    return nums.length > 0 ? nums : [1];
  }, [measuredTrials]);

  const effectiveTrialNum = trialNumbers.includes(selectedTrialIdx)
    ? selectedTrialIdx
    : trialNumbers[trialNumbers.length - 1];

  const trialA: ComparisonTrialRecord | undefined = measuredTrials.find(
    (t) => t.side === "a" && t.trial_index === effectiveTrialNum
  );
  const trialB: ComparisonTrialRecord | undefined = measuredTrials.find(
    (t) => t.side === "b" && t.trial_index === effectiveTrialNum
  );

  if (!activeCase) return null;

  const renderSidePanel = (
    title: string,
    side: "a" | "b",
    trial: ComparisonTrialRecord | undefined
  ) => {
    const det = side === "a" ? activeCase.deterministic_a : activeCase.deterministic_b;
    const op = side === "a" ? activeCase.operational_a : activeCase.operational_b;
    const judgeSide =
      activeCase.judge?.judge_status === "succeeded"
        ? side === "a"
          ? activeCase.judge.score_a
          : activeCase.judge.score_b
        : null;
    const tel = (trial?.result?.telemetry ?? {}) as Record<string, unknown>;
    const answerText = trial?.result?.answer ?? "";

    return (
      <div className="rs-cmp-subcard" style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <strong style={{ fontSize: "13px" }}>{title}</strong>
          <Badge
            tone={
              trial?.status === "finished"
                ? "success"
                : trial?.status === "running" || trial?.status === "pending"
                ? "info"
                : "danger"
            }
          >
            {trial?.status === "finished" && <CheckCircle2 size={11} aria-hidden="true" />}
            {trial?.status ?? "pending"}
          </Badge>
        </div>

        {trial?.error && (
          <div role="alert" className="rs-cmp-alert rs-cmp-alert-danger">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{trial.error}</span>
          </div>
        )}

        <div className="rs-cmp-answer-box">
          {answerText ? (
            answerText
          ) : (
            <span style={{ color: "#64748b", fontStyle: "italic" }}>
              {trial?.error ? "No final answer produced due to execution failure." : "(empty answer)"}
            </span>
          )}
        </div>

        {det && (
          <div className="rs-cmp-kv-grid rs-tabular">
            <span>Query Term Overlap</span>
            <span>{det.query_term_overlap}</span>
            <span>Context Lexical Overlap</span>
            <span>{det.answer_context_lexical_overlap ?? "N/A (no context)"}</span>
            {det.has_reference ? (
              <>
                <span>Reference Match</span>
                <span>{det.reference_match ?? "—"}</span>
              </>
            ) : (
              <>
                <span>Evidence Coverage Est.</span>
                <span>{det.evidence_coverage_estimate ?? "Unavailable"} (no ref)</span>
              </>
            )}
          </div>
        )}

        {judgeSide && (
          <div
            style={{
              padding: "8px",
              borderRadius: "6px",
              border: "1px solid rgba(167, 139, 250, 0.28)",
              backgroundColor: "rgba(167, 139, 250, 0.08)",
              fontSize: "12px",
            }}
          >
            <div className="rs-tabular" style={{ fontWeight: 600, marginBottom: "4px" }}>
              Blind Judge: {judgeSide.overall}/100 (Rel {judgeSide.relevance} · Gnd{" "}
              {judgeSide.groundedness} · Cmp {judgeSide.completeness} · Clr {judgeSide.clarity})
            </div>
            <div style={{ color: "var(--rs-fg-muted)" }}>{judgeSide.reason}</div>
          </div>
        )}

        <div className="rs-cmp-kv-grid rs-tabular" style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
          <span>Run Wall / Elapsed</span>
          <span>
            {formatDurationMs(op?.median_wall_ms ?? (tel.wall_ms as number | undefined) ?? trial?.elapsed_ms)}
          </span>
          <span>Actual Cost</span>
          <span>
            {formatCostUsd(op?.actual_cost_usd ?? (tel.actual_cost_usd as number | undefined), op?.cost_completeness)}
            {(op?.cache_hits ?? 0) > 0 && op?.estimated_uncached_cost_usd != null
              ? ` (est uncached ${formatCostUsd(op.estimated_uncached_cost_usd)})`
              : ""}
          </span>
          <span>Cache Hits</span>
          <span>{trial?.cache_hits ?? 0}</span>
          {(op?.failing_nodes?.length ?? 0) > 0 && (
            <>
              <span>Failing Nodes</span>
              <span style={{ color: "#fca5a5" }}>{op!.failing_nodes!.join(", ")}</span>
            </>
          )}
        </div>

        <ComponentTrace label={`Side ${side.toUpperCase()}`} traces={trial?.traces ?? []} />
      </div>
    );
  };

  return (
    <section aria-label="Per-Case Final and Component Outputs" className="rs-cmp-card">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "8px",
          marginBottom: "12px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <Layers size={15} color="var(--rs-accent)" aria-hidden="true" />
          <h2 className="rs-cmp-section-title">Case Outputs &amp; Component Traces</h2>
        </div>

        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          {cases.map((c, idx) => {
            let caseTag: string = c.status;
            if (c.judge?.judge_status === "succeeded" && c.judge.winner) {
              caseTag =
                c.judge.winner === "a"
                  ? "A wins"
                  : c.judge.winner === "b"
                  ? "B wins"
                  : "Tie";
            } else if (c.deterministic_a && c.deterministic_b) {
              const d =
                Math.round(
                  (c.deterministic_b.deterministic_indicator_composite -
                    c.deterministic_a.deterministic_indicator_composite) *
                    10
                ) / 10;
              caseTag = d > 0 ? `B +${d}` : d < 0 ? `A +${Math.abs(d)}` : "Tie";
            }
            return (
              <Button
                key={c.id}
                variant={idx === selectedCaseIndex ? "primary" : "secondary"}
                size="sm"
                onClick={() => onSelectCaseIndex(idx)}
              >
                #{idx + 1} · {caseTag}
              </Button>
            );
          })}
        </div>
      </div>

      <div
        style={{
          padding: "8px 10px",
          borderRadius: "6px",
          backgroundColor: "var(--rs-bg)",
          border: "1px solid var(--rs-border)",
          marginBottom: "12px",
          fontSize: "12px",
        }}
      >
        <div>
          <strong>Query:</strong> {activeCase.query}
        </div>
        {activeCase.expected_answer ? (
          <div style={{ color: "var(--rs-fg-muted)", marginTop: "4px" }}>
            <strong>Expected Answer:</strong> {activeCase.expected_answer}
          </div>
        ) : (
          <div style={{ color: "#fcd34d", marginTop: "4px", fontSize: "11px" }}>
            Reference answer absent — reference-based completeness unavailable for this case.
          </div>
        )}
        {trialA && (
          <div style={{ color: "var(--rs-fg-muted)", marginTop: "4px", fontSize: "11px" }}>
            Trial {effectiveTrialNum} / {trialNumbers.length} · Order: {trialA.execution_order.toUpperCase()}
            {trialNumbers.length > 1 && (
              <span style={{ marginLeft: "8px" }}>
                {trialNumbers.map((tn) => (
                  <button
                    key={tn}
                    type="button"
                    onClick={() => setSelectedTrialIdx(tn)}
                    style={{
                      marginLeft: "4px",
                      padding: "1px 6px",
                      borderRadius: "4px",
                      border: "1px solid var(--rs-border)",
                      backgroundColor: tn === effectiveTrialNum ? "var(--rs-primary)" : "transparent",
                      color: "#fff",
                      fontSize: "11px",
                      cursor: "pointer",
                    }}
                  >
                    T{tn}
                  </button>
                ))}
              </span>
            )}
          </div>
        )}
      </div>

      {activeCase.judge?.judge_status === "failed" && (
        <div role="alert" className="rs-cmp-alert rs-cmp-alert-warning" style={{ marginBottom: "10px" }}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            {activeCase.judge.judge_notice || "Judge unavailable — deterministic indicators shown instead."}
            {activeCase.judge.judge_error ? ` (${activeCase.judge.judge_error})` : ""}
          </span>
        </div>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))",
          gap: "12px",
        }}
      >
        {renderSidePanel(`${comparison.name_a} (Side A)`, "a", trialA)}
        {renderSidePanel(`${comparison.name_b} (Side B)`, "b", trialB)}
      </div>
    </section>
  );
};
