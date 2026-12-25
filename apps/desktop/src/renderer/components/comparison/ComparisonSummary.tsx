import React from "react";
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Minus,
} from "lucide-react";
import type { ComparisonDetail } from "../../types";
import { formatCostUsd, formatDurationMs } from "../../utils/comparisonUtils";

interface ComparisonSummaryProps {
  comparison: ComparisonDetail;
}

const DualMiniBar: React.FC<{ valA: number; valB: number; max?: number }> = ({
  valA,
  valB,
  max,
}) => {
  const ceil = Math.max(max ?? 0, valA, valB, 1e-6);
  const pctA = Math.max(2, Math.min(100, (valA / ceil) * 100));
  const pctB = Math.max(2, Math.min(100, (valB / ceil) * 100));
  return (
    <div className="rs-cmp-mini-bars" aria-hidden="true">
      <div className="rs-cmp-mini-bar-track">
        <div
          className="rs-cmp-mini-bar-fill rs-cmp-mini-bar-a"
          style={{ width: `${pctA}%` }}
        />
      </div>
      <div className="rs-cmp-mini-bar-track">
        <div
          className="rs-cmp-mini-bar-fill rs-cmp-mini-bar-b"
          style={{ width: `${pctB}%` }}
        />
      </div>
    </div>
  );
};

export const ComparisonSummary: React.FC<ComparisonSummaryProps> = ({ comparison }) => {
  const s = comparison.summary;
  const aq = s?.answer_quality;
  const op = s?.operational_metrics;

  if (!s || !aq || !op) {
    const done = comparison.cases.filter(
      (c) => c.status !== "pending" && c.status !== "running"
    ).length;
    return (
      <section aria-label="Comparison Progress" className="rs-cmp-card">
        <div style={{ fontSize: "13px", color: "var(--text-secondary)" }}>
          Evaluating workflows: <strong>{done} / {comparison.cases.length}</strong> test cases completed...
        </div>
      </section>
    );
  }

  const deltaPts = aq.median_score_delta_b_minus_a;
  const deltaStr = `${deltaPts > 0 ? "+" : ""}${deltaPts.toFixed(1)} pts`;

  const qualA =
    aq.mean_judge_overall_a ??
    aq.mean_context_lexical_a ??
    aq.mean_query_overlap_a ??
    0;
  const qualB =
    aq.mean_judge_overall_b ??
    aq.mean_context_lexical_b ??
    aq.mean_query_overlap_b ??
    0;
  const qualDiff = +(qualB - qualA).toFixed(1);
  const qualLabel =
    aq.mean_judge_overall_a != null
      ? "Judge Score (0–100)"
      : aq.mean_context_lexical_a != null
      ? "Context Grounding"
      : "Query Relevance";

  const latA = op.median_wall_ms_a ?? 0;
  const latB = op.median_wall_ms_b ?? 0;
  const latDiff = Math.round(latB - latA);

  const succA =
    op.total_trials_a != null && op.total_trials_a > 0
      ? Math.round(((op.total_trials_a - (op.failed_trials_a ?? 0)) / op.total_trials_a) * 100)
      : Math.round(op.success_rate_a * 100);
  const succB =
    op.total_trials_b != null && op.total_trials_b > 0
      ? Math.round(((op.total_trials_b - (op.failed_trials_b ?? 0)) / op.total_trials_b) * 100)
      : Math.round(op.success_rate_b * 100);
  const succDiff = succB - succA;

  const costA = op.actual_cost_usd_a;
  const costB = op.actual_cost_usd_b;
  const costDiff =
    costA != null && costB != null ? costB - costA : null;

  const totalCacheHits = op.total_cache_hits_a + op.total_cache_hits_b;

  const alerts: string[] = [];
  if (!comparison.corpus_snapshot_consistent) {
    alerts.push(
      `Corpus snapshot is "${comparison.corpus_snapshot_state}" — both workflows may not have queried identical data.`
    );
  }
  if (comparison.version_compatibility && !comparison.version_compatibility.compatible) {
    alerts.push(
      `Scoring/alignment version mismatch: ${comparison.version_compatibility.warnings.join(" ")}`
    );
  }

  return (
    <section aria-label="Comparison KPI Summary" className="rs-cmp-kpi-section">
      {alerts.length > 0 && (
        <div role="alert" className="rs-cmp-alert rs-cmp-alert-warning">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{alerts.join(" ")}</span>
        </div>
      )}

      <div className="rs-cmp-kpi-grid rs-tabular">
        {/* 1. Quality Lead */}
        <article className="rs-cmp-kpi-card">
          <span className="rs-cmp-kpi-label">Quality Lead (B − A)</span>
          <div className="rs-cmp-kpi-value-row">
            <strong
              className="rs-cmp-kpi-value"
              style={{
                color:
                  s.winner === "b"
                    ? "var(--status-success)"
                    : s.winner === "a"
                    ? "var(--chart-purple)"
                    : "var(--text-primary)",
              }}
            >
              {deltaStr}
            </strong>
          </div>
          <span
            className={`rs-theme-badge rs-cmp-nowrap-badge ${
              s.winner === "b"
                ? "rs-theme-badge-success"
                : s.winner === "a"
                ? "rs-theme-badge-info"
                : "rs-theme-badge-neutral"
            }`}
            title={`Workflow A wins: ${aq.case_wins.a}, Workflow B wins: ${aq.case_wins.b}, Ties/Inconclusive: ${aq.case_wins.inconclusive}`}
          >
            {aq.case_wins.b}W B · {aq.case_wins.a}W A · {aq.case_wins.inconclusive} tie
          </span>
          <span className="rs-cmp-kpi-sub">
            {s.confidence.charAt(0).toUpperCase() + s.confidence.slice(1)} confidence
            {aq.score_delta_iqr != null ? ` · IQR ${aq.score_delta_iqr}` : ""}
          </span>
        </article>

        {/* 2. Overall Quality / Grounding */}
        <article className="rs-cmp-kpi-card">
          <span className="rs-cmp-kpi-label">{qualLabel}</span>
          <div className="rs-cmp-kpi-value-row">
            <strong className="rs-cmp-kpi-value">{qualB.toFixed(1)}</strong>
            <span className="rs-cmp-kpi-vs">vs {qualA.toFixed(1)}</span>
          </div>
          <DualMiniBar valA={qualA} valB={qualB} max={100} />
          <span
            className={`rs-cmp-kpi-delta ${
              qualDiff > 0 ? "is-good" : qualDiff < 0 ? "is-bad" : "is-flat"
            }`}
          >
            {qualDiff > 0 ? (
              <ArrowUpRight size={13} aria-hidden="true" />
            ) : qualDiff < 0 ? (
              <ArrowDownRight size={13} aria-hidden="true" />
            ) : (
              <Minus size={13} aria-hidden="true" />
            )}
            <span>
              {qualDiff > 0 ? `+${qualDiff}` : `${qualDiff}`} pts
            </span>
          </span>
        </article>

        {/* 3. Median Latency */}
        <article className="rs-cmp-kpi-card">
          <span className="rs-cmp-kpi-label">Median Speed</span>
          <div className="rs-cmp-kpi-value-row">
            <strong className="rs-cmp-kpi-value">{formatDurationMs(op.median_wall_ms_b)}</strong>
            <span className="rs-cmp-kpi-vs">vs {formatDurationMs(op.median_wall_ms_a)}</span>
          </div>
          <DualMiniBar valA={latA} valB={latB} />
          <span
            className={`rs-cmp-kpi-delta ${
              latDiff < -10 ? "is-good" : latDiff > 10 ? "is-warn" : "is-flat"
            }`}
          >
            {latDiff > 10 ? (
              <ArrowDownRight size={13} aria-hidden="true" />
            ) : latDiff < -10 ? (
              <ArrowUpRight size={13} aria-hidden="true" />
            ) : (
              <Minus size={13} aria-hidden="true" />
            )}
            <span>
              {Math.abs(latDiff) <= 10
                ? "Similar speed"
                : latDiff > 0
                ? `+${formatDurationMs(latDiff)} slower`
                : `${formatDurationMs(Math.abs(latDiff))} faster`}
            </span>
          </span>
        </article>

        {/* 4. Success Rate */}
        <article className="rs-cmp-kpi-card">
          <span className="rs-cmp-kpi-label">
            {op.total_trials_a != null && op.total_trials_b != null
              ? "Trial Success"
              : "Success Rate (per case)"}
          </span>
          <div className="rs-cmp-kpi-value-row">
            <strong className="rs-cmp-kpi-value">{succB}%</strong>
            <span className="rs-cmp-kpi-vs">vs {succA}%</span>
          </div>
          <DualMiniBar valA={succA} valB={succB} max={100} />
          <span
            className={`rs-cmp-kpi-delta ${
              succDiff > 0 ? "is-good" : succDiff < 0 ? "is-bad" : "is-flat"
            }`}
          >
            {succDiff > 0 ? (
              <ArrowUpRight size={13} aria-hidden="true" />
            ) : succDiff < 0 ? (
              <ArrowDownRight size={13} aria-hidden="true" />
            ) : (
              <Minus size={13} aria-hidden="true" />
            )}
            <span>
              {op.total_trials_a != null && op.total_trials_b != null
                ? `${op.total_trials_b - (op.failed_trials_b ?? 0)}/${op.total_trials_b} vs ${op.total_trials_a - (op.failed_trials_a ?? 0)}/${op.total_trials_a}`
                : succDiff === 0
                ? "Same reliability"
                : `${succDiff > 0 ? "+" : ""}${succDiff} pp`}
            </span>
          </span>
        </article>

        {/* 5. Cost per Run */}
        <article className="rs-cmp-kpi-card">
          <span className="rs-cmp-kpi-label">Actual New Cost</span>
          <div className="rs-cmp-kpi-value-row">
            <strong className="rs-cmp-kpi-value">
              {formatCostUsd(costB, op.cost_completeness_b)}
            </strong>
            <span className="rs-cmp-kpi-vs">
              vs {formatCostUsd(costA, op.cost_completeness_a)}
            </span>
          </div>
          <DualMiniBar valA={costA ?? 0} valB={costB ?? 0} />
          <span className="rs-cmp-kpi-sub">
            {costDiff != null && Math.abs(costDiff) > 1e-6
              ? `${costDiff > 0 ? "+" : "-"}$${Math.abs(costDiff).toFixed(4)} · `
              : ""}
            {totalCacheHits} cache hit{totalCacheHits === 1 ? "" : "s"}
          </span>
        </article>
      </div>
    </section>
  );
};
