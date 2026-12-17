import React from "react";
import { AlertTriangle, Award, Gauge, Scale } from "lucide-react";
import type { ComparisonDetail } from "../../types";
import { formatCostUsd, formatDurationMs } from "../../utils/comparisonUtils";
import { Badge } from "../ui/primitives";

interface ComparisonSummaryProps {
  comparison: ComparisonDetail;
}

export const ComparisonSummary: React.FC<ComparisonSummaryProps> = ({ comparison }) => {
  const s = comparison.summary;
  const aq = s?.answer_quality;
  const op = s?.operational_metrics;

  const winnerTone =
    s?.winner === "a" ? "info" : s?.winner === "b" ? "success" : "warning";
  const winnerText =
    s?.winner === "a"
      ? `${comparison.name_a} Ahead`
      : s?.winner === "b"
      ? `${comparison.name_b} Ahead`
      : "Inconclusive";

  const deltaStr =
    aq != null
      ? `${aq.median_score_delta_b_minus_a > 0 ? "+" : ""}${aq.median_score_delta_b_minus_a} pts`
      : "—";

  return (
    <section aria-label="Comparison Executive Summary" className="rs-cmp-card">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "10px",
          marginBottom: "12px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <h2 className="rs-cmp-section-title">Executive Summary</h2>
          <Badge tone={winnerTone}>
            <Award size={12} aria-hidden="true" />
            Verdict: {winnerText} ({deltaStr})
          </Badge>
          {s && (
            <Badge tone={s.confidence === "high" ? "success" : s.confidence === "moderate" ? "info" : "warning"}>
              Confidence: {s.confidence}
            </Badge>
          )}
          <Badge tone={comparison.corpus_snapshot_consistent ? "success" : "warning"}>
            Snapshot: {comparison.corpus_snapshot_state}
          </Badge>
        </div>
        <div style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
          Protocol: {comparison.protocol.cache_mode} · {comparison.protocol.execution_order} ·{" "}
          {comparison.protocol.repetitions}x/case · Status: <strong>{comparison.status}</strong>
        </div>
      </div>

      {!comparison.corpus_snapshot_consistent && (
        <div role="alert" className="rs-cmp-alert rs-cmp-alert-warning" style={{ marginBottom: "12px" }}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            Corpus snapshot consistency is marked <strong>{comparison.corpus_snapshot_state}</strong>.
            Verdict is qualified because both workflows may not have observed identical underlying corpus data.
          </span>
        </div>
      )}

      {comparison.version_compatibility && !comparison.version_compatibility.compatible && (
        <div role="alert" className="rs-cmp-alert rs-cmp-alert-warning" style={{ marginBottom: "12px" }}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            Scoring/alignment version mismatch:{" "}
            {comparison.version_compatibility.warnings.join(" ")}
          </span>
        </div>
      )}

      {s && aq && op ? (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(310px, 1fr))",
            gap: "12px",
          }}
        >
          {/* Dimension A — Answer Quality Indicators */}
          <div className="rs-cmp-subcard">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", fontWeight: 600 }}>
                <Scale size={14} color="var(--rs-accent)" aria-hidden="true" />
                Dimension A · Answer-Quality Indicators
              </span>
              <Badge tone={aq.evaluation_mode === "semantic_judge" ? "purple" : "neutral"}>
                {aq.evaluation_mode === "semantic_judge"
                  ? "Blind Semantic Judge"
                  : aq.evaluation_mode === "judge_fallback_to_indicators"
                  ? "Judge Failed -> Indicators"
                  : `Indicators Only (${aq.scoring_version})`}
              </Badge>
            </div>
            <div className="rs-cmp-kv-grid rs-tabular">
              <span>Case Wins</span>
              <span>
                A {aq.case_wins.a} · B {aq.case_wins.b} · Inc {aq.case_wins.inconclusive}
              </span>
              <span>Median Score Delta (B − A)</span>
              <span>
                {deltaStr} (IQR {aq.score_delta_iqr}, threshold {aq.threshold_used})
              </span>
              <span>Query Term Overlap (Mean)</span>
              <span>
                A {aq.mean_query_overlap_a ?? "—"} · B {aq.mean_query_overlap_b ?? "—"}
              </span>
              <span>Context Lexical Overlap (Mean)</span>
              <span>
                A {aq.mean_context_lexical_a ?? "—"} · B {aq.mean_context_lexical_b ?? "—"}
              </span>
              <span>Expected Reference Match</span>
              <span>
                {aq.mean_reference_match_a != null || aq.mean_reference_match_b != null
                  ? `A ${aq.mean_reference_match_a ?? "—"} · B ${aq.mean_reference_match_b ?? "—"}`
                  : "Unavailable (no expected answers)"}
              </span>
              {aq.mean_judge_overall_a != null && (
                <>
                  <span>Blind Judge Mean (0–100)</span>
                  <span>
                    A {aq.mean_judge_overall_a} · B {aq.mean_judge_overall_b}
                  </span>
                </>
              )}
            </div>
            {aq.limitations.length > 0 && (
              <ul style={{ margin: "8px 0 0", paddingLeft: "16px", fontSize: "11px", color: "#fcd34d" }}>
                {aq.limitations.map((lim, i) => (
                  <li key={i}>{lim}</li>
                ))}
              </ul>
            )}
          </div>

          {/* Dimension B — Operational & Execution Indicators */}
          <div className="rs-cmp-subcard">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", fontWeight: 600 }}>
                <Gauge size={14} color="var(--rs-success)" aria-hidden="true" />
                Dimension B · Execution &amp; Operational Metrics
              </span>
              <Badge tone="neutral">Cache: {op.cache_mode}</Badge>
            </div>
            <div className="rs-cmp-kv-grid rs-tabular">
              <span>Success Rate</span>
              <span>
                A {Math.round(op.success_rate_a * 100)}% · B {Math.round(op.success_rate_b * 100)}%
              </span>
              <span>Partial Failure Rate</span>
              <span>{Math.round(op.partial_failure_rate * 100)}%</span>
              <span>Median Run Wall Latency</span>
              <span>
                A {formatDurationMs(op.median_wall_ms_a)} (IQR {formatDurationMs(op.wall_ms_iqr_a)}) · B{" "}
                {formatDurationMs(op.median_wall_ms_b)} (IQR {formatDurationMs(op.wall_ms_iqr_b)})
              </span>
              <span>Actual New Provider Cost</span>
              <span>
                A {formatCostUsd(op.actual_cost_usd_a, op.cost_completeness_a)} · B{" "}
                {formatCostUsd(op.actual_cost_usd_b, op.cost_completeness_b)}
              </span>
              {(op.total_cache_hits_a > 0 || op.total_cache_hits_b > 0) && (
                <>
                  <span>Cached Historical / Est. Uncached</span>
                  <span>
                    A orig {formatCostUsd(op.cached_original_cost_usd_a)} (est{" "}
                    {formatCostUsd(op.estimated_uncached_cost_usd_a)}) · B orig{" "}
                    {formatCostUsd(op.cached_original_cost_usd_b)} (est{" "}
                    {formatCostUsd(op.estimated_uncached_cost_usd_b)})
                  </span>
                </>
              )}
              {(op.judge_request_count ?? 0) > 0 && (
                <>
                  <span>Separate Blind Judge Cost</span>
                  <span>
                    {formatCostUsd(op.judge_cost_usd, op.judge_cost_completeness)}
                    {op.judge_total_tokens != null ? ` (${op.judge_total_tokens} tok)` : ""}
                  </span>
                </>
              )}
              <span>Observed Node Cache Hits</span>
              <span>
                A {op.total_cache_hits_a} · B {op.total_cache_hits_b}
              </span>
            </div>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: "12px", color: "var(--rs-fg-muted)" }}>
          {comparison.cases.filter((c) => c.status !== "pending" && c.status !== "running").length} /{" "}
          {comparison.cases.length} cases completed...
        </div>
      )}
    </section>
  );
};
