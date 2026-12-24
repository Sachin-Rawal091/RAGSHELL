import React from "react";
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  Database,
  Download,
  Info,
  Scale,
} from "lucide-react";
import type { ComparisonDetail } from "../../types";
import { formatDurationMs } from "../../utils/comparisonUtils";
import {
  humanizeEvaluationMode,
  humanizeSnapshotState,
} from "./metricDisplayUtils";

interface MatchupHeroProps {
  comparison: ComparisonDetail | null;
  nameA: string;
  nameB: string;
  nodeCountA?: number | null;
  nodeCountB?: number | null;
  onExportJson?: () => void;
  compact?: boolean;
}

export const MatchupHero: React.FC<MatchupHeroProps> = ({
  comparison,
  nameA,
  nameB,
  nodeCountA,
  nodeCountB,
  onExportJson,
  compact = false,
}) => {
  const s = comparison?.summary;
  const aq = s?.answer_quality;
  const op = s?.operational_metrics;

  const winnerSide = s?.winner ?? "inconclusive";
  const deltaPts = aq?.median_score_delta_b_minus_a;
  const deltaLabel =
    deltaPts != null ? `${deltaPts > 0 ? "+" : ""}${deltaPts.toFixed(1)} pts` : null;

  const winnerHeadline =
    winnerSide === "b"
      ? `${nameB} Wins${deltaLabel ? ` (${deltaLabel})` : ""}`
      : winnerSide === "a"
      ? `${nameA} Wins${deltaLabel ? ` (${deltaLabel})` : ""}`
      : "No Clear Winner Yet";

  const takeaway = (() => {
    if (!comparison) {
      return "Previewing graph differences before running benchmark tests.";
    }
    if (!s || !aq || !op) {
      const done = comparison.cases.filter(
        (c) => c.status !== "pending" && c.status !== "running"
      ).length;
      return `Running evaluation (${done} of ${comparison.cases.length} test cases finished)...`;
    }
    const winSum = aq.case_wins.a + aq.case_wins.b + aq.case_wins.inconclusive;
    const denom = Math.max(comparison.cases.length, winSum);
    const wins = winnerSide === "b" ? aq.case_wins.b : winnerSide === "a" ? aq.case_wins.a : 0;
    const latDiff =
      op.median_wall_ms_a != null && op.median_wall_ms_b != null
        ? Math.round(op.median_wall_ms_b - op.median_wall_ms_a)
        : null;
    const latNote =
      latDiff == null || Math.abs(latDiff) < 10
        ? "with similar speed"
        : latDiff > 0
        ? `trading +${formatDurationMs(latDiff)} slower speed`
        : `${formatDurationMs(Math.abs(latDiff))} faster`;
    if (winnerSide === "inconclusive") {
      return `Results across ${denom} test case${denom === 1 ? "" : "s"} were within the tie threshold (${aq.threshold_used} pts) ${latNote}.`;
    }
    const winName = winnerSide === "b" ? "Workflow B" : "Workflow A";
    return `${winName} won ${wins} of ${denom} test case${denom === 1 ? "" : "s"} (${deltaLabel ?? "ahead"}) ${latNote}.`;
  })();

  const datasetLabel =
    comparison?.dataset_name || "Local test suite";

  if (compact) {
    return (
      <div className="rs-cmp-hero-compact" aria-label="Active comparison matchup">
        <div className="rs-cmp-hero-compact-pair">
          <span className="rs-cmp-side-badge rs-cmp-side-badge-a">A</span>
          <strong>{nameA}</strong>
          <span className="rs-cmp-vs-mini">vs</span>
          <span className="rs-cmp-side-badge rs-cmp-side-badge-b">B</span>
          <strong>{nameB}</strong>
        </div>
        {comparison && (
          <span
            className={`rs-theme-badge ${
              winnerSide === "b"
                ? "rs-theme-badge-success"
                : winnerSide === "a"
                ? "rs-theme-badge-info"
                : "rs-theme-badge-warning"
            }`}
          >
            <Award size={12} aria-hidden="true" />
            {winnerHeadline}
          </span>
        )}
      </div>
    );
  }

  return (
    <section className="rs-cmp-hero" aria-label="Workflow comparison matchup summary">
      <div className="rs-cmp-hero-grid">
        {/* Workflow A */}
        <div className="rs-cmp-hero-side">
          <span className="rs-cmp-side-square rs-cmp-side-square-a" aria-hidden="true">
            A
          </span>
          <div className="rs-cmp-hero-side-copy">
            <span className="rs-cmp-hero-role">Baseline</span>
            <strong className="rs-cmp-hero-name" title={nameA}>
              {nameA}
            </strong>
            {typeof nodeCountA === "number" && (
              <span className="rs-cmp-hero-meta">{nodeCountA} nodes</span>
            )}
          </div>
        </div>

        {/* Verdict Center */}
        <div className="rs-cmp-hero-center">
          <div className="rs-cmp-hero-verdict-row">
            <span className="rs-cmp-vs-pill">VS</span>
            <span
              className={`rs-theme-badge ${
                winnerSide === "b"
                  ? "rs-theme-badge-success"
                  : winnerSide === "a"
                  ? "rs-theme-badge-info"
                  : "rs-theme-badge-warning"
              }`}
            >
              <Award size={12} aria-hidden="true" />
              {winnerHeadline}
            </span>
          </div>
          <p className="rs-cmp-hero-takeaway">{takeaway}</p>
        </div>

        {/* Workflow B */}
        <div className="rs-cmp-hero-side rs-cmp-hero-side-right">
          <div className="rs-cmp-hero-side-copy" style={{ textAlign: "right" }}>
            <span className="rs-cmp-hero-role">Candidate</span>
            <strong className="rs-cmp-hero-name" title={nameB}>
              {nameB}
            </strong>
            {typeof nodeCountB === "number" && (
              <span className="rs-cmp-hero-meta">{nodeCountB} nodes</span>
            )}
          </div>
          <span className="rs-cmp-side-square rs-cmp-side-square-b" aria-hidden="true">
            B
          </span>
        </div>
      </div>

      {comparison && (
        <div className="rs-cmp-hero-footer">
          <div className="rs-cmp-meta-strip">
            <span className="rs-theme-badge rs-theme-badge-neutral">
              <Database size={11} aria-hidden="true" />
              {datasetLabel}
            </span>
            <span className="rs-theme-badge rs-theme-badge-neutral">
              {comparison.cases.length} case{comparison.cases.length === 1 ? "" : "s"} &middot;{" "}
              {comparison.protocol.repetitions} run{comparison.protocol.repetitions === 1 ? "" : "s"} each
            </span>
            <span
              className={`rs-theme-badge ${
                comparison.corpus_snapshot_consistent
                  ? "rs-theme-badge-success"
                  : "rs-theme-badge-warning"
              }`}
            >
              {comparison.corpus_snapshot_consistent ? (
                <CheckCircle2 size={11} aria-hidden="true" />
              ) : (
                <AlertTriangle size={11} aria-hidden="true" />
              )}
              {humanizeSnapshotState(comparison.corpus_snapshot_state)}
            </span>
            <span
              className={`rs-theme-badge ${
                aq?.evaluation_mode === "semantic_judge"
                  ? "rs-theme-badge-info"
                  : "rs-theme-badge-warning"
              }`}
            >
              {aq?.evaluation_mode === "semantic_judge" ? (
                <Scale size={11} aria-hidden="true" />
              ) : (
                <Info size={11} aria-hidden="true" />
              )}
              {humanizeEvaluationMode(aq?.evaluation_mode)}
            </span>
          </div>
          {onExportJson && (
            <button
              type="button"
              className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
              onClick={onExportJson}
            >
              <Download size={12} aria-hidden="true" />
              <span>Export JSON</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
};
