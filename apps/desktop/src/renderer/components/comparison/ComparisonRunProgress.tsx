import React, { useMemo } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Loader2,
  Square,
} from "lucide-react";
import type { ComparisonDetail } from "../../types";
import {
  ERROR_CASE_STATUSES,
  TERMINAL_CASE_STATUSES,
  computeComparisonProgress,
} from "./metricDisplayUtils";

export interface ComparisonRunProgressProps {
  comparison: ComparisonDetail | null;
  nameA: string;
  nameB: string;
  plannedCaseCount: number;
  repetitions: number;
  isCancelling: boolean;
  onCancel: () => void;
}

/**
 * Multi-step live progress card inspired by Aceternity, Watermelon, and React Bits Pro.
 * Pure CSS animations using theme variables only (respects prefers-reduced-motion).
 */
export const ComparisonRunProgress: React.FC<ComparisonRunProgressProps> = ({
  comparison,
  nameA,
  nameB,
  plannedCaseCount,
  repetitions,
  isCancelling,
  onCancel,
}) => {
  const stats = useMemo(
    () =>
      computeComparisonProgress(
        comparison,
        plannedCaseCount,
        comparison?.protocol.repetitions ?? repetitions
      ),
    [comparison, plannedCaseCount, repetitions]
  );

  const stepItems = [
    { key: "snapshot", label: "Snapshot & setup" },
    {
      key: "running",
      label: `Running cases (${stats.completedCases}/${stats.totalCases})`,
    },
    { key: "scoring", label: "Scoring & verdict" },
  ] as const;

  const stepOrder = ["snapshot", "running", "scoring"] as const;
  const activeStepIdx = stepOrder.indexOf(stats.step);

  const headline = isCancelling
    ? "Stopping evaluation..."
    : stats.step === "snapshot"
    ? "Preparing snapshot & graphs..."
    : stats.step === "scoring"
    ? "Computing scores & verdicts..."
    : stats.activeCaseIndex !== null
    ? `Evaluating Case #${stats.activeCaseIndex + 1} of ${stats.totalCases}`
    : `Running ${stats.totalCases} test case${stats.totalCases === 1 ? "" : "s"}...`;

  return (
    <section
      className="rs-cmp-progress-card"
      role="status"
      aria-live="polite"
      aria-label="Comparison execution progress"
    >
      <div className="rs-cmp-progress-shimmer-top" aria-hidden="true" />

      <div className="rs-cmp-progress-head">
        <div className="rs-cmp-progress-title-wrap">
          <span className="rs-cmp-live-dot" aria-hidden="true" />
          <div>
            <h3 className="rs-cmp-progress-title">{headline}</h3>
            <p className="rs-cmp-progress-sub">
              <span>{nameA}</span>
              <span className="rs-cmp-progress-vs">vs</span>
              <span>{nameB}</span>
              <span aria-hidden="true">&middot;</span>
              <span className="rs-tabular">
                {stats.completedTrials}/{stats.totalTrials} runs finished
              </span>
            </p>
          </div>
        </div>

        <div className="rs-cmp-progress-head-right">
          <span className="rs-cmp-progress-pct rs-tabular">{stats.percent}%</span>
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
            disabled={isCancelling}
            onClick={onCancel}
          >
            <Square size={11} fill="currentColor" aria-hidden="true" />
            <span>{isCancelling ? "Cancelling..." : "Cancel"}</span>
          </button>
        </div>
      </div>

      {/* Tactile animated progress track */}
      <div
        className="rs-cmp-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={stats.percent}
      >
        <div
          className="rs-cmp-progress-fill"
          style={{ width: `${stats.percent}%` }}
        />
      </div>

      {/* 3-step multi-stage stepper */}
      <div className="rs-cmp-stepper">
        {stepItems.map((item, idx) => {
          const isDone = idx < activeStepIdx;
          const isCurrent = idx === activeStepIdx;
          return (
            <div
              key={item.key}
              className={`rs-cmp-step${isDone ? " is-done" : isCurrent ? " is-active" : ""}`}
            >
              <span className="rs-cmp-step-icon" aria-hidden="true">
                {isDone ? (
                  <CheckCircle2 size={14} />
                ) : isCurrent ? (
                  <Loader2 size={14} className="ragshell-spin" />
                ) : (
                  <Circle size={13} />
                )}
              </span>
              <span className="rs-cmp-step-label">{item.label}</span>
            </div>
          );
        })}
      </div>

      {/* Compact per-case live status pills */}
      {comparison && comparison.cases.length > 0 && (
        <div className="rs-cmp-case-pills">
          {comparison.cases.map((c) => {
            const st = String(c.status || "pending").toLowerCase();
            const isErr = ERROR_CASE_STATUSES.has(st);
            const isDone = TERMINAL_CASE_STATUSES.has(st) && !isErr;
            const isActive = st === "running";
            return (
              <div
                key={c.id}
                className={`rs-cmp-case-pill${
                  isErr
                    ? " is-error"
                    : isDone
                    ? " is-done"
                    : isActive
                    ? " is-active"
                    : ""
                }`}
                title={c.query}
              >
                <span className="rs-cmp-case-pill-icon" aria-hidden="true">
                  {isErr ? (
                    <AlertTriangle size={12} />
                  ) : isDone ? (
                    <CheckCircle2 size={12} />
                  ) : isActive ? (
                    <Loader2 size={12} className="ragshell-spin" />
                  ) : (
                    <Circle size={11} />
                  )}
                </span>
                <span className="rs-cmp-case-pill-num">#{c.case_index + 1}</span>
                <span className="rs-cmp-case-pill-q">{c.query}</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
