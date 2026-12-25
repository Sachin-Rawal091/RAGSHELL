import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Layers,
} from "lucide-react";
import type { ComparisonCaseRecord, ComparisonDetail, ComparisonTrialRecord } from "../../types";
import { formatCostUsd, formatDurationMs } from "../../utils/comparisonUtils";
import { Badge, Button } from "../ui/primitives";
import { MarkdownText } from "../MarkdownText";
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

  const storedCaseVerdict = comparison.summary?.case_verdicts?.[activeCase.id];
  const detAComp = activeCase.deterministic_a?.deterministic_indicator_composite;
  const detBComp = activeCase.deterministic_b?.deterministic_indicator_composite;
  const isExcludedCase = Boolean(
    activeCase.deterministic_a?.excluded_no_finished_trials ||
      activeCase.deterministic_b?.excluded_no_finished_trials ||
      detAComp == null ||
      detBComp == null
  );

  const detCaseWinner: "a" | "b" | "tie" | "inconclusive" = (() => {
    if (storedCaseVerdict) return storedCaseVerdict.winner_deterministic;
    if (isExcludedCase || detAComp == null || detBComp == null) return "inconclusive";
    const thresh =
      activeCase.deterministic_a?.has_reference || activeCase.deterministic_b?.has_reference
        ? 10.0
        : 15.0;
    const d = detBComp - detAComp;
    if (d >= thresh) return "b";
    if (d <= -thresh) return "a";
    return "tie";
  })();

  const judgeCaseWinner: "a" | "b" | "tie" | null = (() => {
    if (storedCaseVerdict) return storedCaseVerdict.winner_judge;
    if (activeCase.judge?.judge_status === "succeeded" && activeCase.judge.winner) {
      const sa = activeCase.judge.score_a?.overall ?? 0;
      const sb = activeCase.judge.score_b?.overall ?? 0;
      const jd = sb - sa;
      if (jd >= 3.0 && activeCase.judge.winner === "b") return "b";
      if (jd <= -3.0 && activeCase.judge.winner === "a") return "a";
      return "tie";
    }
    return null;
  })();

  const caseWinner: "a" | "b" | "tie" | "inconclusive" =
    judgeCaseWinner ?? detCaseWinner;

  const caseDelta =
    !isExcludedCase && detAComp != null && detBComp != null
      ? +(detBComp - detAComp).toFixed(1)
      : null;

  const renderSidePanel = (
    name: string,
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
    const isWinner = caseWinner === side;
    const score =
      judgeSide?.overall ??
      det?.deterministic_indicator_composite ??
      null;
    const wallMs =
      op?.median_wall_ms ??
      (tel.wall_ms as number | undefined) ??
      trial?.elapsed_ms;
    const cost =
      op?.actual_cost_usd ?? (tel.actual_cost_usd as number | undefined);

    return (
      <article
        className={`rs-cmp-answer-card ${side === "a" ? "is-side-a" : "is-side-b"}`}
      >
        <div className="rs-cmp-answer-head">
          <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
            <span
              className={`rs-cmp-side-badge ${
                side === "a" ? "rs-cmp-side-badge-a" : "rs-cmp-side-badge-b"
              }`}
            >
              {side.toUpperCase()}
            </span>
            <strong style={{ fontSize: "13.5px" }}>{name}</strong>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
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
            {isWinner && (
              <span className="rs-theme-badge rs-theme-badge-success">
                <Award size={11} aria-hidden="true" />
                Winner
              </span>
            )}
          </div>
        </div>

        {/* Compact Metric Chips */}
        <div className="rs-cmp-chip-row rs-tabular">
          {score != null && (
            <span className={`rs-cmp-metric-chip${isWinner ? " is-winner" : ""}`}>
              Score: <strong>{Number(score).toFixed(1)}</strong> / 100
            </span>
          )}
          <span className="rs-cmp-metric-chip">
            {formatDurationMs(wallMs)}
          </span>
          <span className="rs-cmp-metric-chip">
            {formatCostUsd(cost, op?.cost_completeness)}
          </span>
          {(trial?.cache_hits ?? 0) > 0 && (
            <span className="rs-cmp-metric-chip">
              {trial!.cache_hits} cached
            </span>
          )}
        </div>

        {trial?.error && (
          <div role="alert" className="rs-cmp-alert rs-cmp-alert-danger">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{trial.error}</span>
          </div>
        )}

        <div className="rs-cmp-answer-box rs-cmp-answer-box-md">
          {answerText ? (
            <MarkdownText content={answerText} />
          ) : (
            <span style={{ color: "var(--text-secondary)", fontStyle: "italic" }}>
              {trial?.error
                ? "No final answer produced due to execution failure."
                : "(empty answer)"}
            </span>
          )}
        </div>

        {judgeSide && (
          <div className="rs-cmp-judge-note">
            <div className="rs-tabular" style={{ fontWeight: 600, marginBottom: "4px" }}>
              Blind AI Judge: {judgeSide.overall}/100 (Rel {judgeSide.relevance} · Gnd{" "}
              {judgeSide.groundedness} · Cmp {judgeSide.completeness} · Clr {judgeSide.clarity})
            </div>
            <div style={{ color: "var(--text-secondary)" }}>{judgeSide.reason}</div>
          </div>
        )}

        {/* Collapsible Quality Breakdown & Trace */}
        {det && (
          <details className="rs-cmp-accordion">
            <summary>Quality Breakdown</summary>
            <div className="rs-cmp-kv-grid rs-tabular" style={{ marginTop: "8px", fontSize: "12px" }}>
              <span style={{ color: "var(--text-secondary)" }}>Query Term Overlap</span>
              <span>{det.query_term_overlap}</span>
              <span style={{ color: "var(--text-secondary)" }}>Context Lexical Overlap</span>
              <span>{det.answer_context_lexical_overlap ?? "N/A (no context)"}</span>
              {det.has_reference ? (
                <>
                  <span style={{ color: "var(--text-secondary)" }}>Reference Match</span>
                  <span>{det.reference_match ?? "—"}</span>
                </>
              ) : (
                <>
                  <span style={{ color: "var(--text-secondary)" }}>Evidence Coverage Est.</span>
                  <span>{det.evidence_coverage_estimate ?? "Unavailable"} (no ref)</span>
                </>
              )}
              {(op?.failing_nodes?.length ?? 0) > 0 && (
                <>
                  <span style={{ color: "var(--status-error)" }}>Failing Nodes</span>
                  <span style={{ color: "var(--status-error)" }}>{op!.failing_nodes!.join(", ")}</span>
                </>
              )}
            </div>
          </details>
        )}

        <details className="rs-cmp-accordion">
          <summary>Node Trace &amp; Timings ({trial?.traces?.length ?? 0} nodes)</summary>
          <div style={{ marginTop: "8px" }}>
            <ComponentTrace label={`Side ${side.toUpperCase()}`} traces={trial?.traces ?? []} />
          </div>
        </details>
      </article>
    );
  };

  return (
    <section aria-label="Per-Case Final and Component Outputs" className="rs-cmp-card">
      {/* Header with Prev/Next + Case Chips */}
      <div className="rs-cmp-case-bar">
        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <Layers size={15} color="var(--accent-primary)" aria-hidden="true" />
          <h2 className="rs-cmp-section-title">Side-by-Side Answers</h2>
          <div className="rs-cmp-case-stepper">
            <Button
              variant="secondary"
              size="icon"
              disabled={selectedCaseIndex <= 0}
              aria-label="Previous test case"
              onClick={() => onSelectCaseIndex(Math.max(0, selectedCaseIndex - 1))}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </Button>
            <span className="rs-tabular" style={{ fontSize: "12px", padding: "0 4px" }}>
              Case {selectedCaseIndex + 1} of {cases.length}
            </span>
            <Button
              variant="secondary"
              size="icon"
              disabled={selectedCaseIndex >= cases.length - 1}
              aria-label="Next test case"
              onClick={() => onSelectCaseIndex(Math.min(cases.length - 1, selectedCaseIndex + 1))}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </Button>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          {isExcludedCase ? (
            <span className="rs-theme-badge rs-theme-badge-warning">
              n/a (no finished trials)
            </span>
          ) : judgeCaseWinner && detCaseWinner !== judgeCaseWinner ? (
            <>
              <span
                className={`rs-theme-badge ${
                  detCaseWinner === "b"
                    ? "rs-theme-badge-success"
                    : detCaseWinner === "a"
                    ? "rs-theme-badge-info"
                    : "rs-theme-badge-neutral"
                }`}
              >
                Det: {detCaseWinner === "tie" ? "Tie" : detCaseWinner.toUpperCase()}
              </span>
              <span
                className={`rs-theme-badge ${
                  judgeCaseWinner === "b"
                    ? "rs-theme-badge-success"
                    : judgeCaseWinner === "a"
                    ? "rs-theme-badge-info"
                    : "rs-theme-badge-neutral"
                }`}
              >
                Judge: {judgeCaseWinner === "tie" ? "Tie" : judgeCaseWinner.toUpperCase()}
              </span>
            </>
          ) : caseDelta != null ? (
            <span
              className={`rs-theme-badge ${
                caseWinner === "b"
                  ? "rs-theme-badge-success"
                  : caseWinner === "a"
                  ? "rs-theme-badge-info"
                  : "rs-theme-badge-neutral"
              }`}
            >
              {caseWinner === "b"
                ? `B won (+${Math.abs(caseDelta)} pts)`
                : caseWinner === "a"
                ? `A won (+${Math.abs(caseDelta)} pts)`
                : "Tie"}
            </span>
          ) : (
            <span className="rs-theme-badge rs-theme-badge-neutral">n/a</span>
          )}
          {trialNumbers.length > 1 && (
            <div className="rs-segmented" role="group" aria-label="Trial selector">
              {trialNumbers.map((tn) => (
                <button
                  key={tn}
                  type="button"
                  className={`rs-segmented-btn${tn === effectiveTrialNum ? " is-active" : ""}`}
                  aria-pressed={tn === effectiveTrialNum}
                  onClick={() => setSelectedTrialIdx(tn)}
                >
                  Trial {tn}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Question & Expected Answer Card */}
      <div className="rs-cmp-question-box">
        <div style={{ fontSize: "14px", fontWeight: 600, color: "var(--text-primary)" }}>
          {activeCase.query}
        </div>
        {activeCase.expected_answer ? (
          <div style={{ color: "var(--text-secondary)", marginTop: "4px", fontSize: "12px" }}>
            <strong>Expected:</strong> {activeCase.expected_answer}
          </div>
        ) : (
          <div style={{ color: "var(--status-warning)", marginTop: "4px", fontSize: "11.5px" }}>
            No reference answer supplied for this test case.
          </div>
        )}
      </div>

      {activeCase.judge?.judge_status === "failed" && (
        <div role="alert" className="rs-cmp-alert rs-cmp-alert-warning" style={{ marginBottom: "12px" }}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            {activeCase.judge.judge_notice || "Judge unavailable — deterministic indicators shown instead."}
            {activeCase.judge.judge_error ? ` (${activeCase.judge.judge_error})` : ""}
          </span>
        </div>
      )}

      {/* Split Answer Cards */}
      <div className="rs-cmp-chart-grid">
        {renderSidePanel(comparison.name_a, "a", trialA)}
        {renderSidePanel(comparison.name_b, "b", trialB)}
      </div>
    </section>
  );
};
