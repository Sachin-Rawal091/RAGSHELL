import React from "react";
import { CheckCircle2, Info } from "lucide-react";
import type { ComparisonDetail } from "../../types";
import { deriveDecisionNarrative } from "../../utils/comparisonUtils";

interface DecisionSummaryProps {
  comparison: ComparisonDetail;
}

export const DecisionSummary: React.FC<DecisionSummaryProps> = ({ comparison }) => {
  const narrative = deriveDecisionNarrative(comparison);

  return (
    <section
      aria-label="Final Decision Summary"
      className="rs-cmp-card"
      style={{
        borderColor: "var(--rs-border-strong)",
        backgroundColor: "var(--rs-card)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px" }}>
        {comparison.summary?.winner === "inconclusive" ? (
          <Info size={16} color="var(--rs-warning)" aria-hidden="true" />
        ) : (
          <CheckCircle2 size={16} color="var(--rs-success)" aria-hidden="true" />
        )}
        <h2 className="rs-cmp-section-title">Decision Summary &amp; Recommendations</h2>
      </div>

      <p style={{ margin: "0 0 10px", fontSize: "14px", fontWeight: 600, color: "var(--rs-fg)" }}>
        {narrative.headline}
      </p>

      {narrative.winningReasons.length > 0 && (
        <div style={{ marginBottom: "8px" }}>
          <div style={{ fontSize: "11px", fontWeight: 600, color: "var(--rs-fg-muted)", marginBottom: "4px" }}>
            Measured Differences
          </div>
          <ul style={{ margin: 0, paddingLeft: "18px", fontSize: "12px", color: "var(--rs-fg)" }}>
            {narrative.winningReasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      )}

      {narrative.attributions.length > 0 && (
        <div style={{ marginBottom: "8px" }}>
          <div style={{ fontSize: "11px", fontWeight: 600, color: "var(--rs-fg-muted)", marginBottom: "4px" }}>
            Component Attribution (Verified Unambiguous Swaps Only)
          </div>
          <ul style={{ margin: 0, paddingLeft: "18px", fontSize: "12px", color: "#6ee7b7" }}>
            {narrative.attributions.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        </div>
      )}

      {narrative.caveats.length > 0 && (
        <div>
          <div style={{ fontSize: "11px", fontWeight: 600, color: "#fcd34d", marginBottom: "4px" }}>
            Qualification &amp; Limitations
          </div>
          <ul style={{ margin: 0, paddingLeft: "18px", fontSize: "12px", color: "#fcd34d" }}>
            {narrative.caveats.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};
