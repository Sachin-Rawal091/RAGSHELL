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
import type {
  ComparisonDetail,
  QualityVerdictDetail,
  RetrievalVerdictDetail,
} from "../../types";
import { formatDurationMs } from "../../utils/comparisonUtils";
import {
  deriveRetrievalVerdictFromScorecard,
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

function summarizeVerdictCard(
  v: QualityVerdictDetail | undefined,
  nameA: string,
  nameB: string
): { value: string; tone: "success" | "info" | "warning" | "neutral"; detail: string } {
  if (!v) {
    return { value: "—", tone: "neutral", detail: "Waiting for completed run." };
  }
  if (v.status === "not_configured") {
    return {
      value: "Not configured",
      tone: "neutral",
      detail: "Add an AI Judge for semantic scoring.",
    };
  }
  if (v.status === "failed") {
    return {
      value: "Unavailable",
      tone: "warning",
      detail: v.reason || "Judge failed during evaluation.",
    };
  }
  if (v.status === "partial") {
    return { value: "Partial", tone: "warning", detail: v.reason };
  }
  if (v.status === "blocked") {
    return { value: "Blocked", tone: "warning", detail: v.reason };
  }
  if (v.winner === "b") {
    return {
      value: `B · ${nameB}`,
      tone: "success",
      detail: v.reason,
    };
  }
  if (v.winner === "a") {
    return {
      value: `A · ${nameA}`,
      tone: "info",
      detail: v.reason,
    };
  }
  if (v.winner === "tie") {
    return {
      value: "Tie",
      tone: "neutral",
      detail: v.reason.replace(/^(?:Deterministic|LLM Judge):\s*/i, ""),
    };
  }
  return {
    value: "Inconclusive",
    tone: "neutral",
    detail: v.reason.replace(/^(?:Deterministic|LLM Judge):\s*/i, ""),
  };
}

function summarizeRetrievalCard(
  v: RetrievalVerdictDetail,
  nameA: string,
  nameB: string
): { value: string; tone: "success" | "info" | "warning" | "neutral"; detail: string } {
  if (v.status === "blocked") {
    return { value: "Blocked", tone: "warning", detail: v.reason };
  }
  if (v.winner === "b") {
    return { value: `B · ${nameB}`, tone: "success", detail: v.reason };
  }
  if (v.winner === "a") {
    return { value: `A · ${nameA}`, tone: "info", detail: v.reason };
  }
  return { value: "Tie", tone: "neutral", detail: v.reason };
}

function formatRecBasisLabel(basis: string): string {
  if (basis === "quality_judge") return "LLM Judge quality";
  if (basis === "quality_deterministic") return "Deterministic quality";
  if (basis === "reliability") return "Reliability tie-break";
  if (basis === "latency") return "Speed tie-break";
  if (basis === "cost") return "Cost tie-break";
  if (basis === "blocked") return "Blocked";
  return "Even across metrics";
}

function extractTieBreakReason(reason: string | undefined): string {
  if (!reason) return "No material difference across quality, reliability, speed, or cost.";
  const idx = reason.indexOf("Operational tie-break:");
  if (idx >= 0) {
    return reason.slice(idx + "Operational tie-break:".length).trim();
  }
  return reason;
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
  const detV = s?.verdicts?.deterministic;
  const judgeV = s?.verdicts?.llm_judge;
  const rec = s?.recommendation;
  const hasDualVerdicts = Boolean(detV || judgeV || rec);
  const rawRetrievalV =
    s?.verdicts?.retrieval ??
    deriveRetrievalVerdictFromScorecard(s?.scorecard?.retrieval, {
      snapshotBlocked:
        comparison?.protocol.snapshot_policy === "strict_require_consistent" &&
        comparison?.corpus_snapshot_consistent === false,
    });
  const retrievalV =
    rawRetrievalV && rawRetrievalV.status !== "not_available" ? rawRetrievalV : null;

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

  const legacyTakeaway = (() => {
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
    const wins = winnerSide === "b" ? aq.case_wins.b : aq.case_wins.a;
    const winName = winnerSide === "b" ? "Workflow B" : "Workflow A";
    return `${winName} won ${wins} of ${denom} test case${denom === 1 ? "" : "s"} (${deltaLabel ?? "ahead"}) ${latNote}.`;
  })();

  const datasetLabel = comparison?.dataset_name || "Local test suite";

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

  const detCard = summarizeVerdictCard(detV, nameA, nameB);
  const judgeCard = summarizeVerdictCard(judgeV, nameA, nameB);
  const retrievalCard = retrievalV ? summarizeRetrievalCard(retrievalV, nameA, nameB) : null;
  const recCard = (() => {
    if (!rec) return null;
    if (rec.side === "a") {
      return {
        value: `Prefer A · ${nameA}`,
        tone: "info" as const,
        tag: formatRecBasisLabel(rec.basis),
        detail: extractTieBreakReason(rec.reason),
      };
    }
    if (rec.side === "b") {
      return {
        value: `Prefer B · ${nameB}`,
        tone: "success" as const,
        tag: formatRecBasisLabel(rec.basis),
        detail: extractTieBreakReason(rec.reason),
      };
    }
    return {
      value: rec.basis === "blocked" ? "Blocked" : "Tie",
      tone: rec.basis === "blocked" ? ("warning" as const) : ("neutral" as const),
      tag: formatRecBasisLabel(rec.basis),
      detail: extractTieBreakReason(rec.reason),
    };
  })();

  return (
    <section className="rs-cmp-hero" aria-label="Workflow comparison matchup summary">
      {/* Band 1: Clean A vs B Matchup */}
      <div className="rs-cmp-hero-grid">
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
          {!hasDualVerdicts && (
            <p className="rs-cmp-hero-takeaway">{legacyTakeaway}</p>
          )}
        </div>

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

      {/* Band 2: Structured Verdict Strip (Deterministic · LLM Judge · Retrieval · Recommendation) */}
      {hasDualVerdicts && (
        <div
          className={`rs-cmp-verdict-strip${retrievalCard ? " rs-cmp-verdict-strip-4" : ""}`}
        >
          <div className="rs-cmp-verdict-cell">
            <div className="rs-cmp-verdict-cell-head">
              <span className="rs-cmp-verdict-cell-label">Deterministic</span>
              <span className={`rs-theme-badge rs-theme-badge-${detCard.tone}`}>
                {detCard.value}
              </span>
            </div>
            <p className="rs-cmp-verdict-cell-desc">{detCard.detail}</p>
          </div>

          <div className="rs-cmp-verdict-cell">
            <div className="rs-cmp-verdict-cell-head">
              <span className="rs-cmp-verdict-cell-label">LLM Judge</span>
              <span className={`rs-theme-badge rs-theme-badge-${judgeCard.tone}`}>
                {judgeCard.value}
              </span>
            </div>
            <p className="rs-cmp-verdict-cell-desc">{judgeCard.detail}</p>
          </div>

          {retrievalCard && (
            <div className="rs-cmp-verdict-cell">
              <div className="rs-cmp-verdict-cell-head">
                <span className="rs-cmp-verdict-cell-label">Retrieval</span>
                <span className={`rs-theme-badge rs-theme-badge-${retrievalCard.tone}`}>
                  {retrievalCard.value}
                </span>
              </div>
              <p className="rs-cmp-verdict-cell-desc">{retrievalCard.detail}</p>
            </div>
          )}

          {recCard && (
            <div className="rs-cmp-verdict-cell">
              <div className="rs-cmp-verdict-cell-head">
                <span className="rs-cmp-verdict-cell-label">
                  Recommendation · {recCard.tag}
                </span>
                <span className={`rs-theme-badge rs-theme-badge-${recCard.tone}`}>
                  {recCard.value}
                </span>
              </div>
              <p className="rs-cmp-verdict-cell-desc">{recCard.detail}</p>
            </div>
          )}
        </div>
      )}

      {/* Band 3: Clean Metadata Footer */}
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
            {comparison.comparison_scope && (
              <span
                className={`rs-theme-badge ${
                  comparison.comparison_scope === "indexing_experiment"
                    ? "rs-theme-badge-warning"
                    : "rs-theme-badge-info"
                }`}
              >
                {comparison.comparison_scope === "indexing_experiment"
                  ? "Scope: Indexing / KB Experiment"
                  : "Scope: Same KB (Workflow Only)"}
              </span>
            )}
            {!hasDualVerdicts && (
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
            )}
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
