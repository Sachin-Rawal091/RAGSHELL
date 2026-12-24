import React, { useMemo, useState } from "react";
import {
  Activity,
  BarChart3,
  CheckCircle2,
  GitBranch,
  Layers,
  ShieldCheck,
  TrendingUp,
} from "lucide-react";
import type {
  ComparisonDetail,
  ScorecardRow,
  SwapPlanItem,
  TopologyDiff,
  WorkflowAlignmentPayload,
} from "../../types";
import { formatCostUsd, formatDurationMs } from "../../utils/comparisonUtils";
import {
  DistributionBoxViolinChart,
  ExecutiveDeltaBarChart,
  ExecutiveGroupedBarChart,
  FailingNodesBarChart,
  ForestConfidenceChart,
  LatencyPercentilesChart,
  OutcomesStackedBarChart,
  PairedCaseDumbbellChart,
  QualityLatencyParetoChart,
  TrialOrderLineChart,
} from "./ComparisonCharts";
import { ComparisonSummary } from "./ComparisonSummary";
import { WorkflowDiff } from "./WorkflowDiff";
import { CaseResults } from "./CaseResults";
import { DecisionSummary } from "./DecisionSummary";
import { MatchupHero } from "./MatchupHero";
import { evaluateMetricDelta, getMetricMeta } from "./metricDisplayUtils";

export type CompareDashboardTab =
  | "overview"
  | "stats"
  | "performance"
  | "topology"
  | "cases";

interface ComparisonDashboardProps {
  comparison: ComparisonDetail | null;
  activeAlignment: (WorkflowAlignmentPayload & { topology_diff?: TopologyDiff }) | null;
  nameA: string;
  nameB: string;
  selectedCaseIndex: number;
  onSelectCaseIndex: (idx: number) => void;
  runningSwapPlanId: string | null;
  swapError: string | null;
  onRunSwap: (plan: SwapPlanItem, caseId: string) => void;
}

const TAB_SUBTITLES: Record<CompareDashboardTab, string> = {
  overview: "Which workflow is better overall?",
  stats: "Is the difference real or just luck?",
  performance: "How fast, stable, and safe are they?",
  topology: "What actually changed between the two graphs?",
  cases: "Read the actual answers side-by-side.",
};

function fmtMetricVal(val: number | null | undefined, unit: string): string {
  if (val == null || !Number.isFinite(val)) return "—";
  if (unit === "ratio") return `${(val * 100).toFixed(1)}%`;
  if (unit === "score_0_100") return `${val.toFixed(1)}`;
  if (unit === "ms") return formatDurationMs(val);
  if (unit === "usd") return formatCostUsd(val);
  return `${val}`;
}

function fairnessLabel(level: string): string {
  if (level === "span_verified") return "Span-verified";
  if (level === "time_verified") return "Time-verified";
  if (level === "page_verified") return "Page-level";
  if (level === "asset_only") return "Asset only";
  if (level === "chunk_id_only") return "Chunk ID only";
  return "";
}

const MetricTable: React.FC<{
  title: string;
  subtitle?: string;
  rows: ScorecardRow[];
  nameA: string;
  nameB: string;
}> = ({ title, subtitle, rows, nameA, nameB }) => {
  if (rows.length === 0) return null;
  return (
    <div className="rs-cmp-subcard">
      <div style={{ marginBottom: "10px" }}>
        <h4 className="rs-cmp-chart-title">{title}</h4>
        {subtitle && <div className="rs-cmp-cell-sub">{subtitle}</div>}
      </div>
      <div style={{ overflowX: "auto" }}>
        <table className="rs-cmp-table rs-cmp-table-clean">
          <thead>
            <tr>
              <th>Metric</th>
              <th>
                <span className="rs-cmp-col-head">
                  <span className="rs-cmp-dot rs-cmp-dot-a" aria-hidden="true" />
                  <span>A · {nameA}</span>
                </span>
              </th>
              <th>
                <span className="rs-cmp-col-head">
                  <span className="rs-cmp-dot rs-cmp-dot-b" aria-hidden="true" />
                  <span>B · {nameB}</span>
                </span>
              </th>
              <th>Change (B − A)</th>
              <th>Winner</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const meta = getMetricMeta(r.metric_id);
              const verdict = evaluateMetricDelta(r.delta_b_minus_a, r.unit, r.metric_id);
              const fl = fairnessLabel(r.fairness_level);
              const isHeuristic = (r.warnings ?? []).some((w) =>
                w.toLowerCase().includes("heuristic")
              );
              return (
                <tr key={r.metric_id} title={r.metric_id}>
                  <td>
                    <div className="rs-cmp-metric-title-row">
                      <span className="rs-cmp-metric-name">{meta.label}</span>
                      {isHeuristic && (
                        <span
                          className="rs-theme-badge rs-theme-badge-warning"
                          title="Estimated heuristically — no structured claim-to-source attribution yet"
                        >
                          Heuristic
                        </span>
                      )}
                      {fl && (
                        <span className="rs-theme-badge rs-theme-badge-neutral">{fl}</span>
                      )}
                    </div>
                    <div className="rs-cmp-cell-sub">
                      {r.status !== "ok" && r.missing_reason ? r.missing_reason : meta.description}
                    </div>
                  </td>
                  <td className="rs-tabular">
                    {r.status === "ok" ? fmtMetricVal(r.mean_a, r.unit) : "—"}
                  </td>
                  <td className="rs-tabular" style={{ fontWeight: verdict.improvedSide === "b" ? 600 : 400 }}>
                    {r.status === "ok" ? fmtMetricVal(r.mean_b, r.unit) : "—"}
                  </td>
                  <td
                    className="rs-tabular"
                    style={{
                      color:
                        r.status !== "ok"
                          ? "var(--text-secondary)"
                          : verdict.tone === "success"
                          ? "var(--status-success)"
                          : verdict.tone === "info"
                          ? "var(--chart-purple)"
                          : "var(--text-secondary)",
                      fontWeight: 500,
                    }}
                  >
                    {r.status === "ok" ? verdict.text : "—"}
                  </td>
                  <td>
                    {r.status === "ok" ? (
                      <span
                        className={`rs-theme-badge ${
                          verdict.tone === "success"
                            ? "rs-theme-badge-success"
                            : verdict.tone === "info"
                            ? "rs-theme-badge-info"
                            : "rs-theme-badge-neutral"
                        }`}
                      >
                        {verdict.improvedSide === "b" && (
                          <CheckCircle2 size={10} aria-hidden="true" />
                        )}
                        {verdict.winnerLabel}
                      </span>
                    ) : r.status === "not_applicable" ? (
                      <span
                        className="rs-theme-badge rs-theme-badge-neutral"
                        title={r.missing_reason || ""}
                      >
                        N/A
                      </span>
                    ) : (
                      <span
                        className="rs-theme-badge rs-theme-badge-warning"
                        title={r.missing_reason || ""}
                      >
                        Unavailable
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const ComparisonDashboard: React.FC<ComparisonDashboardProps> = ({
  comparison,
  activeAlignment,
  nameA,
  nameB,
  selectedCaseIndex,
  onSelectCaseIndex,
}) => {
  const [activeTab, setActiveTab] = useState<CompareDashboardTab>(
    comparison ? "overview" : "topology"
  );

  const topology = activeAlignment?.topology_diff ?? null;
  const scorecard = comparison?.summary?.scorecard ?? {};
  const stats = comparison?.summary?.stats ?? null;

  const retrievalRows = scorecard.retrieval ?? [];
  const contextRows = scorecard.context ?? [];
  const reliabilityRows = scorecard.reliability ?? [];

  const nodeCountA = useMemo(() => {
    if (!activeAlignment) return null;
    return activeAlignment.components.filter((r) => Boolean(r.node_a_id)).length || null;
  }, [activeAlignment]);

  const nodeCountB = useMemo(() => {
    if (!activeAlignment) return null;
    return activeAlignment.components.filter((r) => Boolean(r.node_b_id)).length || null;
  }, [activeAlignment]);

  const jumpToCase = (idx: number) => {
    onSelectCaseIndex(idx);
    setActiveTab("cases");
  };

  const tabs: Array<{ id: CompareDashboardTab; label: string; icon: React.ReactNode; show: boolean }> =
    useMemo(
      () => [
        { id: "overview", label: "Overview", icon: <BarChart3 size={14} aria-hidden="true" />, show: Boolean(comparison) },
        { id: "stats", label: "Statistical Analysis", icon: <TrendingUp size={14} aria-hidden="true" />, show: Boolean(comparison) },
        { id: "performance", label: "Performance & Reliability", icon: <Activity size={14} aria-hidden="true" />, show: Boolean(comparison) },
        { id: "topology", label: "Topology", icon: <GitBranch size={14} aria-hidden="true" />, show: Boolean(activeAlignment) },
        { id: "cases", label: `Test Cases (${comparison?.cases.length ?? 0})`, icon: <Layers size={14} aria-hidden="true" />, show: Boolean(comparison && comparison.cases.length > 0) },
      ],
      [comparison, activeAlignment]
    );

  const visibleTabs = tabs.filter((t) => t.show);
  const effectiveTab: CompareDashboardTab = visibleTabs.some((t) => t.id === activeTab)
    ? activeTab
    : visibleTabs[0]?.id ?? "overview";

  if (visibleTabs.length === 0) return null;

  const exportJson = () => {
    if (!comparison) return;
    const payload = {
      id: comparison.id,
      dataset_name: comparison.dataset_name ?? null,
      name_a: comparison.name_a,
      name_b: comparison.name_b,
      protocol: comparison.protocol,
      topology_diff: comparison.alignment?.topology_diff ?? null,
      summary: comparison.summary ?? null,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${comparison.id.replace(/[^a-zA-Z0-9_-]/g, "")}_report.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="rs-cmp-dashboard">
      {/* Persistent Matchup Hero — identical across all 5 tabs */}
      <MatchupHero
        comparison={comparison}
        nameA={nameA}
        nameB={nameB}
        nodeCountA={nodeCountA}
        nodeCountB={nodeCountB}
        onExportJson={comparison ? exportJson : undefined}
        compact={false}
      />

      {/* Navigation Tabs */}
      <div>
        <div className="rs-cmp-tabs" role="tablist" aria-label="Comparison dashboard views">
          {visibleTabs.map((t) => {
            const selected = effectiveTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`rs-cmp-tab${selected ? " is-active" : ""}`}
                onClick={() => setActiveTab(t.id)}
              >
                {t.icon}
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
        <p className="rs-cmp-tab-subtitle">{TAB_SUBTITLES[effectiveTab]}</p>
      </div>

      {/* 1. OVERVIEW */}
      {effectiveTab === "overview" && comparison && (
        <div className="rs-cmp-tab-panel" role="tabpanel">
          <ComparisonSummary comparison={comparison} />

          {/* Charts A & B */}
          <div className="rs-cmp-chart-grid">
            <div className="rs-cmp-subcard">
              <div className="rs-cmp-chart-head">
                <div>
                  <h4 className="rs-cmp-chart-title">Quality Scores (0–100 scale)</h4>
                  <div className="rs-cmp-cell-sub">Higher bars are better</div>
                </div>
              </div>
              <ExecutiveGroupedBarChart comparison={comparison} />
            </div>
            <div className="rs-cmp-subcard">
              <div className="rs-cmp-chart-head">
                <div>
                  <h4 className="rs-cmp-chart-title">Improvement (B minus A)</h4>
                  <div className="rs-cmp-cell-sub">Above 0 = B is better · Below 0 = A is better</div>
                </div>
              </div>
              <ExecutiveDeltaBarChart comparison={comparison} />
            </div>
          </div>

          {/* Head-to-Head Retrieval & Context Tables */}
          {retrievalRows.length > 0 && (
            <MetricTable
              title="Retrieval Quality Scorecard (Head-to-Head)"
              subtitle="How accurately and cleanly each workflow finds relevant evidence."
              rows={retrievalRows}
              nameA={nameA}
              nameB={nameB}
            />
          )}

          {contextRows.length > 0 && (
            <MetricTable
              title="Context Utilization Scorecard (Head-to-Head)"
              subtitle="How effectively final prompt context supports the generated answer."
              rows={contextRows}
              nameA={nameA}
              nameB={nameB}
            />
          )}

          <DecisionSummary comparison={comparison} />
        </div>
      )}

      {/* 2. STATISTICAL ANALYSIS */}
      {effectiveTab === "stats" && comparison && (
        <div className="rs-cmp-tab-panel" role="tabpanel">
          <div className="rs-cmp-chart-grid">
            <DistributionBoxViolinChart
              title="Overall Quality Score Distribution"
              unitLabel="pts"
              distA={stats?.distributions.answer_composite?.a}
              distB={stats?.distributions.answer_composite?.b}
              nameA={nameA}
              nameB={nameB}
            />
            <DistributionBoxViolinChart
              title="Response Time Distribution"
              unitLabel="ms"
              distA={stats?.distributions.wall_ms?.a}
              distB={stats?.distributions.wall_ms?.b}
              nameA={nameA}
              nameB={nameB}
            />
          </div>

          <div className="rs-cmp-subcard">
            <div style={{ marginBottom: "10px" }}>
              <h4 className="rs-cmp-chart-title">
                Is the Difference Real? (95% Paired Bootstrap Confidence Intervals)
              </h4>
              <div className="rs-cmp-cell-sub">
                If the bar stays completely away from 0, the difference is likely real.
              </div>
            </div>
            <ForestConfidenceChart items={stats?.confidence_intervals ?? []} />
            <div className="rs-cmp-footnote">
              Caution: A confidence interval crossing zero does not automatically prove equivalence.
              Define an explicit equivalence margin in protocol settings for equivalence claims.
            </div>
          </div>

          <div className="rs-cmp-chart-grid">
            <PairedCaseDumbbellChart
              comparison={comparison}
              onSelectCaseIndex={jumpToCase}
            />
            <QualityLatencyParetoChart
              comparison={comparison}
              onSelectCaseIndex={jumpToCase}
            />
          </div>
        </div>
      )}

      {/* 3. PERFORMANCE & RELIABILITY */}
      {effectiveTab === "performance" && comparison && (
        <div className="rs-cmp-tab-panel" role="tabpanel">
          <div className="rs-cmp-chart-grid">
            <div className="rs-cmp-subcard">
              <LatencyPercentilesChart comparison={comparison} />
            </div>
            <div className="rs-cmp-subcard">
              <div style={{ marginBottom: "6px" }}>
                <h4 className="rs-cmp-chart-title">
                  Execution Outcomes ({comparison.cases.length} Test Case{comparison.cases.length === 1 ? "" : "s"})
                </h4>
                <div className="rs-cmp-cell-sub">Share of successful, partial, and failed runs</div>
              </div>
              <OutcomesStackedBarChart comparison={comparison} />
            </div>
          </div>

          <div className="rs-cmp-subcard">
            <div style={{ marginBottom: "6px" }}>
              <h4 className="rs-cmp-chart-title">Run-by-Run Latency Stability (Alternating Order)</h4>
              <div className="rs-cmp-cell-sub">
                Repeated runs of the same question connected; dashed dividers separate distinct cases.
              </div>
            </div>
            <TrialOrderLineChart comparison={comparison} onSelectCaseIndex={jumpToCase} />
          </div>

          {/* Panel D — Reliability, Failing Nodes & Security */}
          <div className="rs-cmp-subcard">
            <div className="rs-cmp-chart-head">
              <h4 className="rs-cmp-chart-title" style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <ShieldCheck size={14} aria-hidden="true" />
                <span>Reliability, Failing Nodes &amp; Security</span>
              </h4>
            </div>
            <div className="rs-cmp-chart-grid" style={{ marginTop: "8px" }}>
              <div>
                <div className="rs-cmp-label" style={{ marginBottom: "6px" }}>
                  Failing Node Frequency
                </div>
                <FailingNodesBarChart comparison={comparison} />
              </div>
              <MetricTable
                title="Reliability & Security Checks"
                rows={reliabilityRows}
                nameA={nameA}
                nameB={nameB}
              />
            </div>
          </div>
        </div>
      )}

      {/* 4. TOPOLOGY */}
      {effectiveTab === "topology" && activeAlignment && (
        <div className="rs-cmp-tab-panel" role="tabpanel">
          {topology && (
            <div className="rs-cmp-topo-kpi-grid rs-tabular" aria-label="Topology change summary">
              {/* Added Nodes */}
              <article className="rs-cmp-kpi-card">
                <span className="rs-cmp-kpi-label">Added in B</span>
                <div className="rs-cmp-kpi-value-row">
                  <strong
                    className="rs-cmp-kpi-value"
                    style={{
                      color:
                        topology.added_nodes.length > 0
                          ? "var(--status-success)"
                          : "var(--text-primary)",
                    }}
                  >
                    +{topology.added_nodes.length}
                  </strong>
                  <span className="rs-cmp-kpi-vs">
                    node{topology.added_nodes.length === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="rs-cmp-topo-chip-list">
                  {topology.added_nodes.length > 0 ? (
                    topology.added_nodes.map((n) => {
                      const label = (n.node_type || n.node_id)
                        .replace(/_/g, " ")
                        .replace(/\b\w/g, (ch) => ch.toUpperCase())
                        .replace(/\bLlm\b/g, "LLM")
                        .replace(/\bBm25\b/g, "BM25")
                        .replace(/\bLitellm\b/g, "LiteLLM");
                      return (
                        <span
                          key={n.node_id}
                          className="rs-theme-badge rs-theme-badge-success"
                          title={`Node ID: ${n.node_id}`}
                        >
                          + {label}
                        </span>
                      );
                    })
                  ) : (
                    <span className="rs-cmp-kpi-sub">None added</span>
                  )}
                </div>
              </article>

              {/* Removed Nodes */}
              <article className="rs-cmp-kpi-card">
                <span className="rs-cmp-kpi-label">Removed from A</span>
                <div className="rs-cmp-kpi-value-row">
                  <strong
                    className="rs-cmp-kpi-value"
                    style={{
                      color:
                        topology.removed_nodes.length > 0
                          ? "var(--status-error)"
                          : "var(--text-primary)",
                    }}
                  >
                    −{topology.removed_nodes.length}
                  </strong>
                  <span className="rs-cmp-kpi-vs">
                    node{topology.removed_nodes.length === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="rs-cmp-topo-chip-list">
                  {topology.removed_nodes.length > 0 ? (
                    topology.removed_nodes.map((n) => {
                      const label = (n.node_type || n.node_id)
                        .replace(/_/g, " ")
                        .replace(/\b\w/g, (ch) => ch.toUpperCase())
                        .replace(/\bLlm\b/g, "LLM")
                        .replace(/\bBm25\b/g, "BM25")
                        .replace(/\bLitellm\b/g, "LiteLLM");
                      return (
                        <span
                          key={n.node_id}
                          className="rs-theme-badge rs-theme-badge-error"
                          title={`Node ID: ${n.node_id}`}
                        >
                          − {label}
                        </span>
                      );
                    })
                  ) : (
                    <span className="rs-cmp-kpi-sub">None removed</span>
                  )}
                </div>
              </article>

              {/* Connections / Edge Wiring */}
              <article className="rs-cmp-kpi-card">
                <span className="rs-cmp-kpi-label">Connections Changed</span>
                <div className="rs-cmp-kpi-value-row">
                  <strong className="rs-cmp-kpi-value" style={{ color: "var(--status-success)" }}>
                    +{topology.added_edges.length}
                  </strong>
                  <strong className="rs-cmp-kpi-value" style={{ color: "var(--status-error)" }}>
                    −{topology.removed_edges.length}
                  </strong>
                  <span className="rs-cmp-kpi-vs">edges</span>
                </div>
                <span className="rs-cmp-kpi-sub">
                  {topology.order_changes.length > 0
                    ? `Execution depth shifted on ${topology.order_changes.length} matched node${topology.order_changes.length === 1 ? "" : "s"}`
                    : "Same stage execution order"}
                </span>
              </article>

              {/* Loops & Parallelism */}
              <article className="rs-cmp-kpi-card">
                <span className="rs-cmp-kpi-label">Loops &amp; Parallelism</span>
                <div className="rs-cmp-kpi-value-row">
                  <strong className="rs-cmp-kpi-value">
                    {topology.parallel_stage_changes.max_parallel_width_a} →{" "}
                    {topology.parallel_stage_changes.max_parallel_width_b}
                  </strong>
                  <span className="rs-cmp-kpi-vs">max parallel</span>
                </div>
                <div className="rs-cmp-topo-chip-list">
                  {topology.added_loops.length > 0 && (
                    <span className="rs-theme-badge rs-theme-badge-warning">
                      +{topology.added_loops.length} loop{topology.added_loops.length === 1 ? "" : "s"}
                    </span>
                  )}
                  {topology.removed_loops.length > 0 && (
                    <span className="rs-theme-badge rs-theme-badge-info">
                      −{topology.removed_loops.length} loop{topology.removed_loops.length === 1 ? "" : "s"}
                    </span>
                  )}
                  {topology.added_loops.length === 0 && topology.removed_loops.length === 0 && (
                    <span className="rs-cmp-kpi-sub">No loop changes</span>
                  )}
                </div>
              </article>
            </div>
          )}
          <WorkflowDiff alignment={activeAlignment} nameA={nameA} nameB={nameB} />
        </div>
      )}

      {/* 5. TEST CASES */}
      {effectiveTab === "cases" && comparison && comparison.cases.length > 0 && (
        <div className="rs-cmp-tab-panel" role="tabpanel">
          <CaseResults
            comparison={comparison}
            selectedCaseIndex={selectedCaseIndex}
            onSelectCaseIndex={onSelectCaseIndex}
          />
        </div>
      )}
    </div>
  );
};
