import React from "react";
import { GitFork, Play, AlertTriangle } from "lucide-react";
import type { ComparisonDetail, ComparisonSwapRecord, SwapPlanItem } from "../../types";
import { formatCostUsd, formatDurationMs } from "../../utils/comparisonUtils";
import { Badge, Button } from "../ui/primitives";

interface ComponentAttributionProps {
  comparison: ComparisonDetail;
  selectedCaseIndex: number;
  runningSwapPlanId: string | null;
  swapError: string | null;
  onRunSwap: (plan: SwapPlanItem, caseId: string) => void;
}

export const ComponentAttribution: React.FC<ComponentAttributionProps> = ({
  comparison,
  selectedCaseIndex,
  runningSwapPlanId,
  swapError,
  onRunSwap,
}) => {
  const activeCase = comparison.cases[selectedCaseIndex] ?? comparison.cases[0];
  const plans = comparison.alignment?.swap_plans ?? [];
  const swaps = (comparison.swaps ?? []).filter(
    (s) => !activeCase || s.case_id === activeCase.id
  );

  const findLatestSwapForPlan = (plan: SwapPlanItem): ComparisonSwapRecord | undefined => {
    if (!plan.operation || !plan.swapped_graph_hash) return undefined;
    const matched = swaps.filter(
      (s) =>
        s.swapped_graph_hash === plan.swapped_graph_hash &&
        s.operation.kind === plan.operation?.kind &&
        s.base_side === plan.base_side
    );
    return matched[matched.length - 1];
  };

  return (
    <section aria-label="Counterfactual Component Attribution" className="rs-cmp-card">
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
          <GitFork size={15} color="var(--rs-accent)" aria-hidden="true" />
          <h2 className="rs-cmp-section-title">
            Counterfactual Component Swaps (Case #{selectedCaseIndex + 1})
          </h2>
        </div>
        <span style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
          Swap one validated component at a time · Cache isolation: {comparison.protocol.cache_mode}
        </span>
      </div>

      {swapError && (
        <div role="alert" className="rs-cmp-alert rs-cmp-alert-danger" style={{ marginBottom: "10px" }}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{swapError}</span>
        </div>
      )}

      {plans.length === 0 ? (
        <div style={{ fontSize: "12px", color: "var(--rs-fg-muted)" }}>
          No component differences available for single-component counterfactual swaps.
        </div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="rs-cmp-table">
            <thead>
              <tr>
                <th>Proposed Component Change</th>
                <th>Op Kind</th>
                <th>8-Point Eligibility</th>
                <th>Counterfactual Attribution (Case #{selectedCaseIndex + 1})</th>
              </tr>
            </thead>
            <tbody>
              {plans.map((plan) => {
                const latestSwap = findLatestSwapForPlan(plan);
                const isBusy = runningSwapPlanId === plan.plan_id;
                const dScore = latestSwap?.attribution?.delta_indicator_composite;
                const dMs = latestSwap?.attribution?.delta_wall_ms;
                const dCost = latestSwap?.attribution?.delta_actual_cost_usd;

                return (
                  <tr key={plan.plan_id}>
                    <td>
                      <strong>{plan.label}</strong>
                    </td>
                    <td>
                      <code className="rs-mono">{plan.operation?.kind ?? "blocked"}</code>
                    </td>
                    <td>
                      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                        <Badge tone={plan.eligible ? "success" : "warning"}>
                          {plan.eligible ? "Eligible" : "Ineligible"}
                        </Badge>
                        <span style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
                          {plan.reason}
                        </span>
                      </div>
                    </td>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={
                            !plan.eligible ||
                            !activeCase ||
                            Boolean(runningSwapPlanId) ||
                            comparison.status === "running" ||
                            comparison.status === "queued"
                          }
                          onClick={() => activeCase && onRunSwap(plan, activeCase.id)}
                        >
                          <Play size={11} aria-hidden="true" />
                          {isBusy ? "Running Swap..." : "Swap & Re-run"}
                        </Button>
                        {latestSwap && latestSwap.status === "finished" && (
                          <span className="rs-tabular" style={{ fontSize: "12px" }}>
                            Indicator{" "}
                            <strong
                              style={{
                                color:
                                  dScore != null && dScore > 0
                                    ? "var(--status-success)"
                                    : dScore != null && dScore < 0
                                    ? "var(--status-error)"
                                    : "var(--rs-fg)",
                              }}
                            >
                              {dScore != null && dScore > 0 ? `+${dScore}` : dScore ?? "—"} pts
                            </strong>{" "}
                            · Wall {dMs != null ? `${dMs > 0 ? "+" : ""}${formatDurationMs(dMs)}` : "—"} ·
                            Cost {dCost != null ? `${dCost >= 0 ? "+" : "-"}${formatCostUsd(Math.abs(dCost))}` : "—"}
                          </span>
                        )}
                        {latestSwap && latestSwap.status !== "finished" && (
                          <span style={{ fontSize: "11px", color: "var(--status-error)" }}>
                            {latestSwap.status}: {latestSwap.error || "Swap failed"}
                          </span>
                        )}
                      </div>
                      {latestSwap?.swapped_snapshot?.answer && (
                        <div style={{ marginTop: "6px", fontSize: "11px", color: "var(--rs-fg-muted)" }}>
                          Swapped output: &ldquo;{latestSwap.swapped_snapshot.answer.slice(0, 180)}
                          {latestSwap.swapped_snapshot.answer.length > 180 ? "..." : ""}&rdquo;
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};
