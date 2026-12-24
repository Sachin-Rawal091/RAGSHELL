import React from "react";
import { AlertTriangle, CheckCircle2, Info } from "lucide-react";
import type { ComparisonDetail } from "../../types";
import { deriveDecisionNarrative } from "../../utils/comparisonUtils";

interface DecisionSummaryProps {
  comparison: ComparisonDetail;
}

export const DecisionSummary: React.FC<DecisionSummaryProps> = ({ comparison }) => {
  const narrative = deriveDecisionNarrative(comparison);
  const limitations = comparison.summary?.answer_quality.limitations ?? [];

  return (
    <section aria-label="Key Takeaways" className="rs-cmp-card">
      <div className="rs-cmp-chart-head" style={{ marginBottom: "10px" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
          {comparison.summary?.winner === "inconclusive" ? (
            <Info size={16} color="var(--status-warning)" aria-hidden="true" />
          ) : (
            <CheckCircle2 size={16} color="var(--status-success)" aria-hidden="true" />
          )}
          <h2 className="rs-cmp-section-title">Key Takeaways</h2>
        </div>
        <span className="rs-cmp-cell-sub" style={{ margin: 0 }}>
          {narrative.headline}
        </span>
      </div>

      <div className="rs-cmp-takeaway-grid">
        <div className="rs-cmp-takeaway-col">
          <div className="rs-cmp-takeaway-heading is-success">
            <CheckCircle2 size={12} aria-hidden="true" />
            <span>Measured Differences</span>
          </div>
          {narrative.winningReasons.length > 0 ? (
            <ul className="rs-cmp-takeaway-list">
              {narrative.winningReasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          ) : (
            <p className="rs-cmp-empty-note" style={{ margin: 0 }}>
              No major differences exceeded the decision threshold.
            </p>
          )}
        </div>

        <div className="rs-cmp-takeaway-col">
          <div className="rs-cmp-takeaway-heading is-warning">
            <AlertTriangle size={12} aria-hidden="true" />
            <span>Tradeoffs &amp; Caveats</span>
          </div>
          {narrative.caveats.length > 0 ? (
            <ul className="rs-cmp-takeaway-list">
              {narrative.caveats.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ul>
          ) : (
            <p className="rs-cmp-empty-note" style={{ margin: 0 }}>
              No snapshot or reliability warnings flagged.
            </p>
          )}
        </div>

        <div className="rs-cmp-takeaway-col">
          <div className="rs-cmp-takeaway-heading is-neutral">
            <Info size={12} aria-hidden="true" />
            <span>Evaluation Notes</span>
          </div>
          <ul className="rs-cmp-takeaway-list">
            {narrative.attributions.map((a, i) => (
              <li key={`attr-${i}`}>{a}</li>
            ))}
            {limitations.map((lim, i) => (
              <li key={`lim-${i}`}>{lim}</li>
            ))}
            {narrative.attributions.length === 0 && limitations.length === 0 && (
              <li>Inspect individual answers in the Test Cases tab to verify nuance.</li>
            )}
          </ul>
        </div>
      </div>
    </section>
  );
};
