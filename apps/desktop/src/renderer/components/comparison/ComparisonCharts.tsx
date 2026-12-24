import React, { useCallback, useMemo, useState } from "react";
import type { EChartsCoreOption } from "echarts/core";
import type {
  BootstrapCIItem,
  ComparisonDetail,
  DistributionSummary,
} from "../../types";
import { EChartPanel } from "./EChartPanel";
import { escapeTooltipText, type EChartsThemeTokens } from "./echartsTheme";
import { ciVerdict, getMetricMeta } from "./metricDisplayUtils";

function baseTooltip(theme: EChartsThemeTokens) {
  return {
    backgroundColor: theme.surfaceElevated,
    borderColor: theme.borderSubtle,
    textStyle: { color: theme.textPrimary, fontFamily: theme.fontFamily, fontSize: 12 },
  };
}

function baseToolbox(theme: EChartsThemeTokens) {
  return {
    right: 6,
    top: 0,
    iconStyle: { borderColor: theme.textSecondary },
    emphasis: { iconStyle: { borderColor: theme.accentPrimary } },
    feature: { saveAsImage: { title: "Save PNG", pixelRatio: 2 } },
  };
}

function getScorecardRow(comparison: ComparisonDetail, dim: string, metricId: string) {
  const rows = comparison.summary?.scorecard?.[dim] ?? [];
  return rows.find((r) => r.metric_id === metricId) ?? null;
}

export function buildExecutiveQualityRows(comparison: ComparisonDetail): Array<{
  label: string;
  a: number;
  b: number;
}> {
  const aq = comparison.summary?.answer_quality;
  const rows: Array<{ label: string; a: number; b: number }> = [];
  if (aq?.mean_query_overlap_a != null && aq?.mean_query_overlap_b != null) {
    rows.push({ label: "Query\nRelevance", a: aq.mean_query_overlap_a, b: aq.mean_query_overlap_b });
  }
  if (aq?.mean_context_lexical_a != null && aq?.mean_context_lexical_b != null) {
    rows.push({ label: "Context\nGrounding", a: aq.mean_context_lexical_a, b: aq.mean_context_lexical_b });
  }
  if (aq?.mean_reference_match_a != null && aq?.mean_reference_match_b != null) {
    rows.push({ label: "Reference\nMatch", a: aq.mean_reference_match_a, b: aq.mean_reference_match_b });
  }
  if (aq?.mean_judge_overall_a != null && aq?.mean_judge_overall_b != null) {
    rows.push({ label: "Judge\nOverall", a: aq.mean_judge_overall_a, b: aq.mean_judge_overall_b });
  }
  const pRow = getScorecardRow(comparison, "retrieval", "retrieval.precision_at_k");
  if (pRow && pRow.mean_a != null && pRow.mean_b != null) {
    rows.push({ label: "Precision@K", a: +(pRow.mean_a * 100).toFixed(1), b: +(pRow.mean_b * 100).toFixed(1) });
  }
  const rRow = getScorecardRow(comparison, "retrieval", "retrieval.recall_at_k");
  if (rRow && rRow.mean_a != null && rRow.mean_b != null) {
    rows.push({ label: "Recall@K", a: +(rRow.mean_a * 100).toFixed(1), b: +(rRow.mean_b * 100).toFixed(1) });
  }
  return rows;
}

export const ExecutiveGroupedBarChart: React.FC<{ comparison: ComparisonDetail }> = ({
  comparison,
}) => {
  const rows = useMemo(() => buildExecutiveQualityRows(comparison), [comparison]);
  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => ({
      tooltip: {
        ...baseTooltip(theme),
        trigger: "axis",
        axisPointer: { type: "shadow" },
      },
      legend: {
        top: 0,
        left: 0,
        textStyle: { color: theme.textSecondary, fontSize: 11.5 },
      },
      toolbox: baseToolbox(theme),
      grid: { left: 38, right: 16, top: 44, bottom: 44 },
      xAxis: {
        type: "category",
        data: rows.map((r) => r.label),
        axisLine: { lineStyle: { color: theme.borderSubtle } },
        axisLabel: { color: theme.textSecondary, fontSize: 10.5, interval: 0, lineHeight: 14 },
      },
      yAxis: {
        type: "value",
        min: 0,
        max: 105,
        interval: 25,
        splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
        axisLabel: {
          color: theme.textSecondary,
          fontSize: 11,
          formatter: (v: number) => (v <= 100 ? String(v) : ""),
        },
      },
      series: [
        {
          name: `A: ${comparison.name_a}`,
          type: "bar",
          barMaxWidth: 30,
          data: rows.map((r) => r.a),
          itemStyle: { color: theme.seriesA, borderRadius: [5, 5, 0, 0] },
          label: {
            show: true,
            position: "top",
            color: theme.textSecondary,
            fontSize: 10,
            fontFamily: theme.fontFamily,
            formatter: (p: { value?: number }) => (p.value != null ? p.value.toFixed(1) : ""),
          },
          emphasis: { focus: "series" },
        },
        {
          name: `B: ${comparison.name_b}`,
          type: "bar",
          barMaxWidth: 30,
          data: rows.map((r) => r.b),
          itemStyle: { color: theme.seriesB, borderRadius: [5, 5, 0, 0] },
          label: {
            show: true,
            position: "top",
            color: theme.textPrimary,
            fontSize: 10,
            fontWeight: 600,
            fontFamily: theme.fontFamily,
            formatter: (p: { value?: number }) => (p.value != null ? p.value.toFixed(1) : ""),
          },
          emphasis: { focus: "series" },
        },
      ],
    }),
    [rows, comparison.name_a, comparison.name_b]
  );

  if (rows.length === 0) {
    return (
      <div className="rs-cmp-empty-note" style={{ padding: "18px 0" }}>
        No compatible 0–100 quality metrics available yet.
      </div>
    );
  }
  return (
    <EChartPanel
      height={270}
      ariaLabel="Grouped bar chart comparing Workflow A and Workflow B on a 0 to 100 scale"
      buildOption={buildOption}
    />
  );
};

export const ExecutiveDeltaBarChart: React.FC<{ comparison: ComparisonDetail }> = ({
  comparison,
}) => {
  const rows = useMemo(() => buildExecutiveQualityRows(comparison), [comparison]);
  const deltas = useMemo(
    () => rows.map((r) => ({ label: r.label, delta: +(r.b - r.a).toFixed(1) })),
    [rows]
  );

  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => {
      const maxAbs = Math.max(5, ...deltas.map((d) => Math.abs(d.delta)));
      const ceil = Math.ceil((maxAbs * 1.25) / 5) * 5;
      const hasNeg = deltas.some((d) => d.delta < 0);
      return {
        tooltip: {
          ...baseTooltip(theme),
          trigger: "axis",
          axisPointer: { type: "shadow" },
          formatter: (params: unknown) => {
            const arr = Array.isArray(params) ? params : [params];
            const p = arr[0] as { name?: string; value?: number } | undefined;
            const v = Number(p?.value ?? 0);
            const sign = v > 0 ? "+" : "";
            const cleanName = (p?.name ?? "").replace(/\n/g, " ");
            return `${escapeTooltipText(cleanName)}: <strong>${sign}${v} pp</strong>`;
          },
        },
        toolbox: baseToolbox(theme),
        grid: { left: 46, right: 16, top: 34, bottom: 44 },
        xAxis: {
          type: "category",
          data: deltas.map((d) => d.label),
          axisLine: { lineStyle: { color: theme.borderSubtle } },
          axisLabel: { color: theme.textSecondary, fontSize: 10.5, interval: 0, lineHeight: 14 },
        },
        yAxis: {
          type: "value",
          min: hasNeg ? -ceil : 0,
          max: ceil,
          splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
          axisLabel: {
            color: theme.textSecondary,
            fontSize: 11,
            formatter: (val: number) => `${val > 0 ? "+" : ""}${val}`,
          },
        },
        series: [
          {
            name: "Delta (B − A)",
            type: "bar",
            barMaxWidth: 42,
            data: deltas.map((d) => ({
              value: d.delta,
              itemStyle: {
                color:
                  d.delta > 0
                    ? theme.statusSuccess
                    : d.delta < 0
                    ? theme.statusError
                    : theme.textSecondary,
                borderRadius: d.delta >= 0 ? [5, 5, 0, 0] : [0, 0, 5, 5],
              },
              label: {
                show: true,
                position: d.delta >= 0 ? "top" : "bottom",
                color:
                  d.delta > 0
                    ? theme.statusSuccess
                    : d.delta < 0
                    ? theme.statusError
                    : theme.textSecondary,
                fontSize: 10.5,
                fontWeight: 600,
                formatter: `${d.delta > 0 ? "+" : ""}${d.delta.toFixed(1)}`,
              },
            })),
            markLine: {
              silent: true,
              symbol: "none",
              label: { show: false },
              lineStyle: { color: theme.textSecondary, type: "dashed" },
              data: [{ yAxis: 0 }],
            },
          },
        ],
      };
    },
    [deltas]
  );

  if (deltas.length === 0) return null;
  return (
    <EChartPanel
      height={270}
      ariaLabel="Delta bar chart showing Workflow B minus Workflow A percentage point differences"
      buildOption={buildOption}
    />
  );
};

export const DistributionBoxViolinChart: React.FC<{
  title: string;
  unitLabel: string;
  distA?: DistributionSummary;
  distB?: DistributionSummary;
  nameA: string;
  nameB: string;
}> = ({ title, unitLabel, distA, distB, nameA, nameB }) => {
  const [mode, setMode] = useState<"box" | "violin">("box");

  const valid = distA?.status === "ok" && distB?.status === "ok";
  const hasViolinA = (distA?.kde?.length ?? 0) >= 2;
  const hasViolinB = (distB?.kde?.length ?? 0) >= 2;
  const hasViolin = hasViolinA || hasViolinB;

  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => {
      if (!valid || !distA || !distB) return {};
      const boxData = [
        {
          value: [distA.whisker_low ?? 0, distA.q1 ?? 0, distA.median ?? 0, distA.q3 ?? 0, distA.whisker_high ?? 0],
          itemStyle: { color: theme.surfaceElevated, borderColor: theme.seriesA, borderWidth: 2 },
        },
        {
          value: [distB.whisker_low ?? 0, distB.q1 ?? 0, distB.median ?? 0, distB.q3 ?? 0, distB.whisker_high ?? 0],
          itemStyle: { color: theme.surfaceElevated, borderColor: theme.seriesB, borderWidth: 2 },
        },
      ];
      const outlierData: Array<[number, number]> = [
        ...(distA.outliers || []).map((v) => [0, v] as [number, number]),
        ...(distB.outliers || []).map((v) => [1, v] as [number, number]),
      ];

      if (mode === "violin") {
        const allVals: number[] = [];
        for (const d of [distA, distB]) {
          for (const v of [d.min, d.max, d.median]) {
            if (typeof v === "number" && Number.isFinite(v)) allVals.push(v);
          }
          for (const [val] of d.kde || []) {
            if (Number.isFinite(val)) allVals.push(val);
          }
        }
        const rawMin = allVals.length > 0 ? Math.min(...allVals) : 0;
        const rawMax = allVals.length > 0 ? Math.max(...allVals) : 1;
        const span = Math.max(0, rawMax - rawMin);
        const pad = span > 0 ? span * 0.12 : Math.max(Math.abs(rawMax) * 0.1, 1);
        const yMin = Number((rawMin < 0 ? rawMin - pad : Math.max(0, rawMin - pad)).toFixed(2));
        const yMax = Number((rawMax + pad).toFixed(2));

        const maxD = Math.max(
          ...distA.kde.map((p) => p[1]),
          ...distB.kde.map((p) => p[1]),
          1e-6
        );
        return {
          tooltip: {
            ...baseTooltip(theme),
            trigger: "item",
            formatter: (params: unknown) => {
              const p = params as { dataIndex?: number };
              const d = p.dataIndex === 0 ? distA : distB;
              const nm = p.dataIndex === 0 ? nameA : nameB;
              return (
                `<strong>${escapeTooltipText(nm)}</strong> (n=${d.n})<br/>` +
                `Median: ${d.median} ${escapeTooltipText(unitLabel)}<br/>` +
                `Q1–Q3: ${d.q1} – ${d.q3}<br/>Range: ${d.min} – ${d.max}`
              );
            },
          },
          toolbox: baseToolbox(theme),
          grid: { left: 54, right: 20, top: 28, bottom: 32 },
          xAxis: {
            type: "category",
            data: [`A: ${nameA}`, `B: ${nameB}`],
            axisLine: { lineStyle: { color: theme.borderSubtle } },
            axisLabel: { color: theme.textPrimary, fontSize: 11.5 },
          },
          yAxis: {
            type: "value",
            min: yMin,
            max: yMax,
            splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
            axisLabel: { color: theme.textSecondary, fontSize: 11 },
          },
          series: [
            {
              type: "custom",
              name: title,
              data: [
                { value: [0, distA.median ?? 0], idx: 0, kde: distA.kde, med: distA.median ?? 0 },
                { value: [1, distB.median ?? 0], idx: 1, kde: distB.kde, med: distB.median ?? 0 },
              ],
              renderItem: (
                params: { dataIndex: number },
                api: {
                  coord: (pt: [number, number]) => [number, number];
                  size: (pt: [number, number]) => [number, number];
                }
              ) => {
                const idx = params.dataIndex;
                const d = idx === 0 ? distA : distB;
                const halfW = api.size([1, 0])[0] * 0.28;
                const cx = api.coord([idx, 0])[0];
                const medY = api.coord([idx, d.median ?? 0])[1];
                const fill = idx === 0 ? theme.seriesA : theme.seriesB;

                if (!d.kde || d.kde.length < 2) {
                  // Single observation or zero-variance side: render median bar + dot clearly.
                  return {
                    type: "group",
                    children: [
                      {
                        type: "line",
                        shape: { x1: cx - halfW * 0.45, y1: medY, x2: cx + halfW * 0.45, y2: medY },
                        style: { stroke: fill, lineWidth: 2.5 },
                      },
                      {
                        type: "circle",
                        shape: { cx, cy: medY, r: 5 },
                        style: { fill, stroke: theme.textPrimary, lineWidth: 1.5 },
                      },
                    ],
                  };
                }

                const pts: Array<[number, number]> = [];
                for (const [val, dens] of d.kde) {
                  pts.push([cx + (dens / maxD) * halfW, api.coord([idx, val])[1]]);
                }
                for (let k = d.kde.length - 1; k >= 0; k--) {
                  const [val, dens] = d.kde[k];
                  pts.push([cx - (dens / maxD) * halfW, api.coord([idx, val])[1]]);
                }
                return {
                  type: "group",
                  children: [
                    {
                      type: "polygon",
                      shape: { points: pts },
                      style: { fill, fillOpacity: 0.35, stroke: fill, lineWidth: 1.5 },
                    },
                    {
                      type: "line",
                      shape: { x1: cx - halfW * 0.5, y1: medY, x2: cx + halfW * 0.5, y2: medY },
                      style: { stroke: theme.textPrimary, lineWidth: 2 },
                    },
                  ],
                };
              },
            },
          ],
        };
      }

      return {
        tooltip: { ...baseTooltip(theme), trigger: "item" },
        toolbox: baseToolbox(theme),
        grid: { left: 54, right: 20, top: 28, bottom: 32 },
        xAxis: {
          type: "category",
          data: [`A: ${nameA}`, `B: ${nameB}`],
          axisLine: { lineStyle: { color: theme.borderSubtle } },
          axisLabel: { color: theme.textPrimary, fontSize: 11.5 },
        },
        yAxis: {
          type: "value",
          splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
          axisLabel: { color: theme.textSecondary, fontSize: 11 },
        },
        series: [
          {
            name: title,
            type: "boxplot",
            data: boxData,
          },
          ...(outlierData.length > 0
            ? [
                {
                  name: "Outliers",
                  type: "custom",
                  data: outlierData,
                  renderItem: (
                    _p: unknown,
                    api: {
                      value: (i: number) => number;
                      coord: (pt: [number, number]) => [number, number];
                    }
                  ) => {
                    const [x, y] = api.coord([api.value(0), api.value(1)]);
                    return {
                      type: "circle",
                      shape: { cx: x, cy: y, r: 4.5 },
                      style: { fill: theme.statusWarning, stroke: theme.bgPrimary, lineWidth: 1 },
                    };
                  },
                },
              ]
            : []),
        ],
      };
    },
    [valid, distA, distB, mode, nameA, nameB, title, unitLabel]
  );

  if (!valid || !distA || !distB) {
    return (
      <div className="rs-cmp-subcard rs-cmp-empty-note">
        Insufficient observations for {title} distribution plot.
      </div>
    );
  }

  return (
    <div className="rs-cmp-subcard">
      <div className="rs-cmp-chart-head">
        <h4 className="rs-cmp-chart-title">
          {title} ({unitLabel})
        </h4>
        <div className="rs-segmented" role="group" aria-label={`${title} plot mode`}>
          <button
            type="button"
            className={`rs-segmented-btn${mode === "box" ? " is-active-lime" : ""}`}
            aria-pressed={mode === "box"}
            onClick={() => setMode("box")}
          >
            Box
          </button>
          <button
            type="button"
            className={`rs-segmented-btn${mode === "violin" ? " is-active-lime" : ""}`}
            aria-pressed={mode === "violin"}
            title={
              hasViolin
                ? "Switch to violin density plot"
                : "Needs at least 2 distinct values across cases or trials"
            }
            onClick={() => setMode("violin")}
          >
            Violin
          </button>
        </div>
      </div>
      {mode === "violin" && !hasViolin ? (
        <div
          style={{
            height: "230px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            textAlign: "center",
            padding: "16px",
            fontSize: "12.5px",
            color: "var(--rs-fg-muted)",
            backgroundColor: "var(--bg-secondary)",
            border: "1px dashed var(--border-subtle)",
            borderRadius: "10px",
          }}
        >
          <span>
            Violin density curve requires at least 2 distinct values per workflow (add more test
            cases or trials with differing outputs). Use <strong>Box</strong> view to inspect this
            single observation.
          </span>
        </div>
      ) : (
        <EChartPanel
          height={230}
          ariaLabel={`${mode === "box" ? "Box" : "Violin"} plot for ${title}`}
          buildOption={buildOption}
        />
      )}
      <div className="rs-cmp-readout-row rs-tabular">
        <span className="rs-cmp-readout-chip">
          <span className="rs-cmp-dot rs-cmp-dot-a" aria-hidden="true" />
          A median: <strong>{distA.median} {unitLabel}</strong> (IQR {distA.iqr ?? "—"} · {distA.min}–{distA.max})
        </span>
        <span className="rs-cmp-readout-chip">
          <span className="rs-cmp-dot rs-cmp-dot-b" aria-hidden="true" />
          B median: <strong>{distB.median} {unitLabel}</strong> (IQR {distB.iqr ?? "—"} · {distB.min}–{distB.max})
        </span>
      </div>
    </div>
  );
};

export const ForestConfidenceChart: React.FC<{
  items: BootstrapCIItem[];
  compact?: boolean;
}> = ({ items, compact = false }) => {
  const validItems = useMemo(
    () =>
      items.filter(
        (i) =>
          i.status === "ok" &&
          i.ci_low != null &&
          i.ci_high != null &&
          i.mean_delta != null
      ),
    [items]
  );

  // Never mix incompatible scales (ms, USD, 0-1 ratios, 0-100 pts) on a single Forest axis!
  const groups = useMemo(() => {
    const gMap = new Map<string, { label: string; unit: string; rows: BootstrapCIItem[] }>();
    for (const it of validItems) {
      let key = "score";
      let label = "Score Points (0–100 scale)";
      let unit = "pts";
      if (it.metric_id.includes("wall_ms") || it.metric_id.includes("latency")) {
        key = "ms";
        label = "Response Time (ms — negative is faster)";
        unit = "ms";
      } else if (it.metric_id.includes("cost")) {
        key = "usd";
        label = "Cost (USD — negative is cheaper)";
        unit = "$";
      } else if (it.metric_id.startsWith("retrieval.") || it.metric_id.startsWith("context.")) {
        key = "ratio";
        label = "Retrieval / Context Ratios (0–1 scale)";
        unit = "ratio";
      }
      if (!gMap.has(key)) gMap.set(key, { label, unit, rows: [] });
      gMap.get(key)!.rows.push(it);
    }
    const ordered = Array.from(gMap.values());
    return compact ? ordered.slice(0, 2) : ordered;
  }, [validItems, compact]);

  if (groups.length === 0) {
    return (
      <div className="rs-cmp-empty-note" style={{ padding: "10px 0" }}>
        Paired bootstrap 95% confidence intervals require at least 2 test cases.
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
      {groups.map((grp) => (
        <SingleUnitForestPlot
          key={grp.label}
          title={grp.label}
          unit={grp.unit}
          rows={grp.rows}
        />
      ))}
    </div>
  );
};

function computeNiceBounds(minV: number, maxV: number): { min: number; max: number } {
  const span = Math.max(maxV - minV, 0.05);
  const rawStep = span / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / pow;
  const niceStep = norm <= 1 ? pow : norm <= 2 ? 2 * pow : norm <= 5 ? 5 * pow : 10 * pow;
  return {
    min: +(Math.floor((minV - span * 0.08) / niceStep) * niceStep).toFixed(4),
    max: +(Math.ceil((maxV + span * 0.08) / niceStep) * niceStep).toFixed(4),
  };
}

const SingleUnitForestPlot: React.FC<{
  title: string;
  unit: string;
  rows: BootstrapCIItem[];
}> = ({ title, unit, rows }) => {
  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => {
      const labels = rows.map((i) => getMetricMeta(i.metric_id).label);
      const eq = rows.find((i) => i.equivalence_margin != null)?.equivalence_margin ?? null;
      const allVals = [0, ...rows.flatMap((r) => [r.ci_low ?? 0, r.ci_high ?? 0])];
      if (eq != null) allVals.push(-eq, eq);
      const bounds = computeNiceBounds(Math.min(...allVals), Math.max(...allVals));

      return {
        tooltip: {
          ...baseTooltip(theme),
          trigger: "item",
          formatter: (params: unknown) => {
            const p = params as { dataIndex?: number };
            const it = rows[p.dataIndex ?? 0];
            if (!it) return "";
            const meta = getMetricMeta(it.metric_id);
            const verdict = ciVerdict(it);
            return (
              `<strong>${escapeTooltipText(meta.label)}</strong> (n=${it.n})<br/>` +
              `Mean Δ (B−A): ${it.mean_delta} ${escapeTooltipText(unit)}<br/>` +
              `95% CI: [${it.ci_low}, ${it.ci_high}]<br/>` +
              `Verdict: <strong>${escapeTooltipText(verdict.label)}</strong>`
            );
          },
        },
        toolbox: baseToolbox(theme),
        grid: { left: 175, right: 26, top: 22, bottom: 26 },
        xAxis: {
          type: "value",
          min: bounds.min,
          max: bounds.max,
          splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
          axisLabel: {
            color: theme.textSecondary,
            fontSize: 11,
            formatter: (v: number) => `${v > 0 ? "+" : ""}${v}`,
          },
        },
        yAxis: {
          type: "category",
          data: labels,
          axisLine: { lineStyle: { color: theme.borderSubtle } },
          axisLabel: { color: theme.textPrimary, fontSize: 11.5 },
        },
        series: [
          {
            type: "custom",
            name: "95% CI",
            data: rows.map((it, idx) => [idx, it.ci_low ?? 0, it.mean_delta ?? 0, it.ci_high ?? 0]),
            renderItem: (
              params: { dataIndex: number },
              api: {
                value: (i: number) => number;
                coord: (pt: [number, number]) => [number, number];
              }
            ) => {
              const row = rows[params.dataIndex];
              const v = row ? ciVerdict(row) : { tone: "warning" as const };
              const y = api.coord([0, api.value(0)])[1];
              const xLow = api.coord([api.value(1), api.value(0)])[0];
              const xMean = api.coord([api.value(2), api.value(0)])[0];
              const xHigh = api.coord([api.value(3), api.value(0)])[0];
              const col =
                v.tone === "success"
                  ? theme.statusSuccess
                  : v.tone === "error"
                  ? theme.statusError
                  : theme.statusWarning;
              return {
                type: "group",
                children: [
                  { type: "line", shape: { x1: xLow, y1: y, x2: xHigh, y2: y }, style: { stroke: col, lineWidth: 2.5 } },
                  { type: "line", shape: { x1: xLow, y1: y - 7, x2: xLow, y2: y + 7 }, style: { stroke: col, lineWidth: 2 } },
                  { type: "line", shape: { x1: xHigh, y1: y - 7, x2: xHigh, y2: y + 7 }, style: { stroke: col, lineWidth: 2 } },
                  { type: "circle", shape: { cx: xMean, cy: y, r: 5 }, style: { fill: col, stroke: theme.bgPrimary, lineWidth: 1.5 } },
                ],
              };
            },
            markLine: {
              silent: true,
              symbol: "none",
              label: { show: false },
              lineStyle: { color: theme.textSecondary, type: "dashed", width: 1.5 },
              data: [{ xAxis: 0 }],
            },
            ...(eq != null && eq > 0
              ? {
                  markArea: {
                    silent: true,
                    itemStyle: { color: theme.borderSubtle, opacity: 0.22 },
                    data: [[{ xAxis: -eq }, { xAxis: eq }]],
                  },
                }
              : {}),
          },
        ],
      };
    },
    [rows, unit]
  );

  return (
    <div className="rs-cmp-forest-group">
      <div className="rs-cmp-forest-head">
        <span className="rs-cmp-cell-sub" style={{ fontWeight: 600, margin: 0 }}>
          {title}
        </span>
        <div className="rs-cmp-forest-verdicts">
          {rows.map((it) => {
            const verdict = ciVerdict(it);
            return (
              <span
                key={it.metric_id}
                className={`rs-theme-badge ${
                  verdict.tone === "success"
                    ? "rs-theme-badge-success"
                    : verdict.tone === "error"
                    ? "rs-theme-badge-error"
                    : "rs-theme-badge-warning"
                }`}
              >
                {getMetricMeta(it.metric_id).label}: {verdict.label} ({it.ci_low} to {it.ci_high})
              </span>
            );
          })}
        </div>
      </div>
      <EChartPanel
        height={Math.max(105, rows.length * 46 + 48)}
        ariaLabel={`Forest plot for ${title}`}
        buildOption={buildOption}
      />
    </div>
  );
};

export const LatencyPercentilesChart: React.FC<{ comparison: ComparisonDetail }> = ({
  comparison,
}) => {
  const lp = comparison.summary?.stats?.latency_percentiles;
  const hasP99 = lp?.a.p99 != null || lp?.b.p99 != null;
  const labels = hasP99 ? ["P50", "P90", "P95", "P99", "Max"] : ["P50", "P90", "P95", "Max"];

  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => {
      const valsA = hasP99
        ? [lp?.a.p50 ?? null, lp?.a.p90 ?? null, lp?.a.p95 ?? null, lp?.a.p99 ?? null, lp?.a.max ?? null]
        : [lp?.a.p50 ?? null, lp?.a.p90 ?? null, lp?.a.p95 ?? null, lp?.a.max ?? null];
      const valsB = hasP99
        ? [lp?.b.p50 ?? null, lp?.b.p90 ?? null, lp?.b.p95 ?? null, lp?.b.p99 ?? null, lp?.b.max ?? null]
        : [lp?.b.p50 ?? null, lp?.b.p90 ?? null, lp?.b.p95 ?? null, lp?.b.max ?? null];
      return {
        tooltip: { ...baseTooltip(theme), trigger: "axis", axisPointer: { type: "shadow" } },
        legend: { top: 0, left: 0, textStyle: { color: theme.textSecondary, fontSize: 11.5 } },
        toolbox: baseToolbox(theme),
        grid: { left: 60, right: 18, top: 44, bottom: 28 },
        xAxis: {
          type: "category",
          data: labels,
          axisLine: { lineStyle: { color: theme.borderSubtle } },
          axisLabel: { color: theme.textSecondary, fontSize: 11 },
        },
        yAxis: {
          type: "value",
          splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
          axisLabel: { color: theme.textSecondary, fontSize: 11, formatter: (v: number) => `${v} ms` },
        },
        series: [
          {
            name: `A: ${comparison.name_a}`,
            type: "bar",
            barMaxWidth: 28,
            data: valsA,
            itemStyle: { color: theme.seriesA, borderRadius: [5, 5, 0, 0] },
            label: { show: true, position: "top", color: theme.textSecondary, fontSize: 10 },
          },
          {
            name: `B: ${comparison.name_b}`,
            type: "bar",
            barMaxWidth: 28,
            data: valsB,
            itemStyle: { color: theme.seriesB, borderRadius: [5, 5, 0, 0] },
            label: { show: true, position: "top", color: theme.textPrimary, fontSize: 10, fontWeight: 600 },
          },
        ],
      };
    },
    [lp, hasP99, labels, comparison.name_a, comparison.name_b]
  );

  if (!lp || (lp.a.status !== "ok" && lp.b.status !== "ok")) {
    return <div className="rs-cmp-empty-note" style={{ padding: "14px 0" }}>No latency measurements available.</div>;
  }

  return (
    <div>
      <div className="rs-cmp-chart-head" style={{ marginBottom: "6px" }}>
        <div>
          <h4 className="rs-cmp-chart-title">Response Time Percentiles (ms)</h4>
          <div className="rs-cmp-cell-sub">Lower bars are faster</div>
        </div>
        {!hasP99 && (lp.a.p99_reason || lp.b.p99_reason) && (
          <span
            className="rs-theme-badge rs-theme-badge-warning"
            title={lp.a.p99_reason || lp.b.p99_reason || ""}
          >
            P99 needs ≥100 runs
          </span>
        )}
      </div>
      <EChartPanel
        height={230}
        ariaLabel="Latency percentile comparison chart"
        buildOption={buildOption}
      />
      {(lp.a.p95_warning || lp.b.p95_warning) && (
        <div className="rs-cmp-footnote">{lp.a.p95_warning || lp.b.p95_warning}</div>
      )}
    </div>
  );
};

export const OutcomesStackedBarChart: React.FC<{ comparison: ComparisonDetail }> = ({
  comparison,
}) => {
  const outcomes = comparison.summary?.stats?.outcomes;
  const totalA =
    (outcomes?.a.succeeded ?? 0) +
    (outcomes?.a.partial ?? 0) +
    (outcomes?.a.failed ?? 0) +
    (outcomes?.a.interrupted ?? 0) +
    (outcomes?.a.cancelled ?? 0);
  const totalB =
    (outcomes?.b.succeeded ?? 0) +
    (outcomes?.b.partial ?? 0) +
    (outcomes?.b.failed ?? 0) +
    (outcomes?.b.interrupted ?? 0) +
    (outcomes?.b.cancelled ?? 0);

  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => {
      const segLabel = (totals: number[]) => ({
        show: true,
        position: "inside" as const,
        color: theme.bgPrimary,
        fontSize: 10.5,
        fontWeight: 600,
        formatter: (p: { value?: number; dataIndex?: number }) => {
          const val = Number(p.value ?? 0);
          if (val <= 0) return "";
          const tot = totals[p.dataIndex ?? 0] || 1;
          return `${val} (${Math.round((val / tot) * 100)}%)`;
        },
      });
      const totals = [totalB, totalA];
      return {
        tooltip: { ...baseTooltip(theme), trigger: "axis", axisPointer: { type: "shadow" } },
        legend: { top: 0, left: 0, textStyle: { color: theme.textSecondary, fontSize: 11.5 } },
        toolbox: baseToolbox(theme),
        grid: { left: 120, right: 20, top: 38, bottom: 26 },
        xAxis: {
          type: "value",
          minInterval: 1,
          splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
          axisLabel: { color: theme.textSecondary, fontSize: 11 },
        },
        yAxis: {
          type: "category",
          data: [`B: ${comparison.name_b}`, `A: ${comparison.name_a}`],
          axisLine: { lineStyle: { color: theme.borderSubtle } },
          axisLabel: { color: theme.textPrimary, fontSize: 11 },
        },
        series: [
          {
            name: "Successful",
            type: "bar",
            stack: "total",
            barMaxWidth: 34,
            data: [outcomes?.b.succeeded ?? 0, outcomes?.a.succeeded ?? 0],
            itemStyle: { color: theme.statusSuccess },
            label: segLabel(totals),
          },
          {
            name: "Partial",
            type: "bar",
            stack: "total",
            barMaxWidth: 34,
            data: [outcomes?.b.partial ?? 0, outcomes?.a.partial ?? 0],
            itemStyle: { color: theme.statusWarning },
            label: segLabel(totals),
          },
          {
            name: "Failed",
            type: "bar",
            stack: "total",
            barMaxWidth: 34,
            data: [
              (outcomes?.b.failed ?? 0) + (outcomes?.b.interrupted ?? 0) + (outcomes?.b.cancelled ?? 0),
              (outcomes?.a.failed ?? 0) + (outcomes?.a.interrupted ?? 0) + (outcomes?.a.cancelled ?? 0),
            ],
            itemStyle: { color: theme.statusError, borderRadius: [0, 5, 5, 0] },
            label: segLabel(totals),
          },
        ],
      };
    },
    [outcomes, totalA, totalB, comparison.name_a, comparison.name_b]
  );

  if (!outcomes) return null;
  return (
    <EChartPanel
      height={230}
      ariaLabel="Horizontal stacked bar chart of execution outcomes (Successful, Partial, Failed)"
      buildOption={buildOption}
    />
  );
};

export const TrialOrderLineChart: React.FC<{
  comparison: ComparisonDetail;
  onSelectCaseIndex?: (idx: number) => void;
}> = ({ comparison, onSelectCaseIndex }) => {
  const series = useMemo(
    () => (comparison.summary?.stats?.trial_order_series ?? []).filter((p) => !p.warmup_excluded),
    [comparison.summary?.stats?.trial_order_series]
  );

  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => {
      const seqLabels = series.map((p) => `C${p.case_index + 1}·${p.side.toUpperCase()}`);
      const caseDividers: Array<{ xAxis: number; name: string }> = [];
      for (let i = 1; i < series.length; i++) {
        if (series[i].case_index !== series[i - 1].case_index) {
          caseDividers.push({ xAxis: i, name: `Case ${series[i].case_index + 1}` });
        }
      }

      const buildPerCaseSegments = (side: "a" | "b") => {
        const byCase = new Map<number, Array<[number, number | null]>>();
        for (let i = 0; i < series.length; i++) {
          const p = series[i];
          if (p.side !== side) continue;
          if (!byCase.has(p.case_index)) byCase.set(p.case_index, []);
          byCase.get(p.case_index)!.push([i, p.wall_ms]);
        }
        const segs: Array<Record<string, unknown>> = [];
        for (const [caseIdx, pts] of byCase.entries()) {
          segs.push({
            name: side === "a" ? `A: ${comparison.name_a}` : `B: ${comparison.name_b}`,
            type: "line",
            connectNulls: false,
            smooth: false,
            data: pts,
            itemStyle: {
              color: side === "a" ? theme.seriesA : theme.seriesB,
              borderColor: theme.bgPrimary,
              borderWidth: 1.5,
            },
            lineStyle: { width: 2, type: pts.length > 1 ? "solid" : "dashed" },
            symbol: "circle",
            symbolSize: (_val: unknown, params: { dataIndex: number }) => {
              const seqIdx = pts[params.dataIndex]?.[0];
              return seqIdx != null && series[seqIdx]?.cache_hits > 0 ? 12 : 9;
            },
            tooltip: { valueFormatter: (v: unknown) => `${v ?? "—"} ms (Case ${caseIdx + 1})` },
          });
        }
        return segs;
      };

      const allSeries = [...buildPerCaseSegments("a"), ...buildPerCaseSegments("b")];
      if (allSeries.length > 0 && caseDividers.length > 0) {
        allSeries[0].markLine = {
          silent: true,
          symbol: "none",
          label: { show: true, formatter: (p: { name: string }) => p.name, color: theme.textSecondary, fontSize: 10 },
          lineStyle: { color: theme.borderSubtle, type: "dashed", width: 1.5 },
          data: caseDividers.map((d) => ({ xAxis: d.xAxis, name: d.name })),
        };
      }

      return {
        tooltip: {
          ...baseTooltip(theme),
          trigger: "axis",
          formatter: (params: unknown) => {
            const arr = Array.isArray(params) ? params : [params];
            const first = arr[0] as { data?: [number, number] } | undefined;
            const seqIdx = Array.isArray(first?.data) ? first.data[0] : -1;
            const pt = series[seqIdx];
            if (!pt) return "";
            const sideName = pt.side === "a" ? comparison.name_a : comparison.name_b;
            return (
              `<strong>Case ${pt.case_index + 1} · ${escapeTooltipText(sideName)} (Trial ${pt.trial_index})</strong><br/>` +
              `Latency: <strong>${pt.wall_ms ?? "—"} ms</strong>` +
              (pt.cache_hits > 0 ? `<br/>Cache hits: ${pt.cache_hits}` : "")
            );
          },
        },
        legend: {
          top: 0,
          left: 0,
          data: [`A: ${comparison.name_a}`, `B: ${comparison.name_b}`],
          textStyle: { color: theme.textSecondary, fontSize: 11.5 },
        },
        toolbox: baseToolbox(theme),
        dataZoom: series.length > 14 ? [{ type: "slider", height: 18, bottom: 4 }] : undefined,
        grid: { left: 60, right: 18, top: 40, bottom: series.length > 14 ? 44 : 28 },
        xAxis: {
          type: "category",
          data: seqLabels,
          axisLine: { lineStyle: { color: theme.borderSubtle } },
          axisLabel: { color: theme.textSecondary, fontSize: 10.5 },
        },
        yAxis: {
          type: "value",
          splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
          axisLabel: { color: theme.textSecondary, fontSize: 11, formatter: (v: number) => `${v} ms` },
        },
        series: allSeries,
      };
    },
    [series, comparison.name_a, comparison.name_b]
  );

  if (series.length === 0) {
    return <div className="rs-cmp-empty-note" style={{ padding: "14px 0" }}>No trial-order telemetry available.</div>;
  }

  return (
    <div>
      <EChartPanel
        height={260}
        ariaLabel="Execution sequence plot grouping repeated trials per case without implying trends across unrelated cases"
        buildOption={buildOption}
        onPointClick={(params) => {
          const dataArr = Array.isArray(params.data) ? params.data : null;
          const seqIdx = typeof dataArr?.[0] === "number" ? dataArr[0] : -1;
          const idx = seqIdx >= 0 ? series[seqIdx]?.case_index : undefined;
          if (idx !== undefined && onSelectCaseIndex) {
            onSelectCaseIndex(idx);
          }
        }}
      />
      <div className="rs-cmp-footnote">
        Click any dot to jump directly to that test case. Lines connect only repeated trials of the same question.
      </div>
    </div>
  );
};

export const FailingNodesBarChart: React.FC<{
  comparison: ComparisonDetail;
}> = ({ comparison }) => {
  const fn = comparison.summary?.stats?.failing_nodes;
  const rows = useMemo(() => {
    const map = new Map<string, { a: number; b: number }>();
    for (const r of fn?.a ?? []) {
      map.set(r.node_id, { a: r.count, b: map.get(r.node_id)?.b ?? 0 });
    }
    for (const r of fn?.b ?? []) {
      map.set(r.node_id, { a: map.get(r.node_id)?.a ?? 0, b: r.count });
    }
    return Array.from(map.entries()).map(([nodeId, counts]) => ({ nodeId, ...counts }));
  }, [fn]);

  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => ({
      tooltip: { ...baseTooltip(theme), trigger: "axis", axisPointer: { type: "shadow" } },
      legend: { top: 0, left: 0, textStyle: { color: theme.textSecondary, fontSize: 11.5 } },
      grid: { left: 130, right: 26, top: 34, bottom: 26 },
      xAxis: {
        type: "value",
        minInterval: 1,
        splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
        axisLabel: { color: theme.textSecondary, fontSize: 11 },
      },
      yAxis: {
        type: "category",
        data: rows.map((r) => r.nodeId),
        axisLine: { lineStyle: { color: theme.borderSubtle } },
        axisLabel: { color: theme.textPrimary, fontSize: 11 },
      },
      series: [
        {
          name: `A: ${comparison.name_a}`,
          type: "bar",
          data: rows.map((r) => r.a),
          itemStyle: { color: theme.seriesA, borderRadius: [0, 4, 4, 0] },
          label: { show: true, position: "right", color: theme.textSecondary, fontSize: 10 },
        },
        {
          name: `B: ${comparison.name_b}`,
          type: "bar",
          data: rows.map((r) => r.b),
          itemStyle: { color: theme.statusError, borderRadius: [0, 4, 4, 0] },
          label: { show: true, position: "right", color: theme.textSecondary, fontSize: 10 },
        },
      ],
    }),
    [rows, comparison.name_a, comparison.name_b]
  );

  if (rows.length === 0) {
    return (
      <div className="rs-cmp-empty-note" style={{ padding: "14px 0" }}>
        Zero node failures recorded across measured trials.
      </div>
    );
  }

  return (
    <EChartPanel
      height={Math.max(150, rows.length * 42 + 60)}
      ariaLabel="Horizontal bar chart of failing node frequencies"
      buildOption={buildOption}
    />
  );
};

// -- Statistical Analysis additions: Per-Case Dumbbell & Quality-vs-Speed Pareto --

interface PairedCasePoint {
  caseIndex: number;
  label: string;
  query: string;
  scoreA: number | null;
  scoreB: number | null;
  wallA: number | null;
  wallB: number | null;
}

function buildPairedCasePoints(comparison: ComparisonDetail): PairedCasePoint[] {
  return comparison.cases.map((c, idx) => {
    const cleanQuery = (c.query || "").replace(/\s+/g, " ").trim();
    const shortQ = cleanQuery.length > 26 ? `${cleanQuery.slice(0, 26)}…` : cleanQuery;
    const rawScoreA = c.deterministic_a?.deterministic_indicator_composite;
    const rawScoreB = c.deterministic_b?.deterministic_indicator_composite;
    const rawWallA = c.operational_a?.median_wall_ms;
    const rawWallB = c.operational_b?.median_wall_ms;
    return {
      caseIndex: idx,
      label: shortQ ? `#${c.case_index + 1} ${shortQ}` : `Case #${c.case_index + 1}`,
      query: cleanQuery || `Case #${c.case_index + 1}`,
      scoreA: typeof rawScoreA === "number" && Number.isFinite(rawScoreA) ? rawScoreA : null,
      scoreB: typeof rawScoreB === "number" && Number.isFinite(rawScoreB) ? rawScoreB : null,
      wallA: typeof rawWallA === "number" && Number.isFinite(rawWallA) ? rawWallA : null,
      wallB: typeof rawWallB === "number" && Number.isFinite(rawWallB) ? rawWallB : null,
    };
  });
}

export const PairedCaseDumbbellChart: React.FC<{
  comparison: ComparisonDetail;
  onSelectCaseIndex?: (idx: number) => void;
}> = ({ comparison, onSelectCaseIndex }) => {
  const rows = useMemo(
    () =>
      buildPairedCasePoints(comparison).filter(
        (r) => r.scoreA !== null && r.scoreB !== null
      ) as Array<PairedCasePoint & { scoreA: number; scoreB: number }>,
    [comparison]
  );

  const summary = useMemo(() => {
    let improved = 0;
    let regressed = 0;
    let tied = 0;
    for (const r of rows) {
      const diff = r.scoreB - r.scoreA;
      if (diff > 0.05) improved += 1;
      else if (diff < -0.05) regressed += 1;
      else tied += 1;
    }
    return { improved, regressed, tied };
  }, [rows]);

  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => {
      if (rows.length === 0) return {};
      const allScores = rows.flatMap((r) => [r.scoreA, r.scoreB]);
      const rawMin = Math.min(...allScores);
      const rawMax = Math.max(...allScores);
      const pad = Math.max((rawMax - rawMin) * 0.16, 4);
      const xMin = Math.max(0, Math.floor((rawMin - pad) / 5) * 5);
      const xMax = Math.min(100, Math.ceil((rawMax + pad) / 5) * 5);
      const finalMax = xMax <= xMin ? Math.min(100, xMin + 10) : xMax;
      const categories = rows.map((r) => r.label);

      return {
        tooltip: {
          ...baseTooltip(theme),
          trigger: "axis",
          axisPointer: { type: "shadow" },
          formatter: (params: unknown) => {
            const list = Array.isArray(params) ? params : [params];
            const first = list[0] as { dataIndex?: number } | undefined;
            const r = first?.dataIndex != null ? rows[first.dataIndex] : undefined;
            if (!r) return "";
            const delta = r.scoreB - r.scoreA;
            const sign = delta > 0 ? "+" : "";
            const tone =
              delta > 0.05
                ? theme.statusSuccess
                : delta < -0.05
                ? theme.statusError
                : theme.textSecondary;
            return (
              `<strong>${escapeTooltipText(r.query)}</strong><br/>` +
              `A (${escapeTooltipText(comparison.name_a)}): <strong>${r.scoreA.toFixed(1)} pts</strong><br/>` +
              `B (${escapeTooltipText(comparison.name_b)}): <strong>${r.scoreB.toFixed(1)} pts</strong><br/>` +
              `<span style="color:${tone}">Δ (B − A): <strong>${sign}${delta.toFixed(1)} pts</strong></span>` +
              (onSelectCaseIndex ? `<br/><em>Click row to inspect case</em>` : "")
            );
          },
        },
        toolbox: baseToolbox(theme),
        legend: {
          top: 0,
          data: [`A: ${comparison.name_a}`, `B: ${comparison.name_b}`],
          textStyle: { color: theme.textSecondary, fontSize: 11 },
          itemWidth: 10,
          itemHeight: 10,
        },
        grid: { left: 155, right: 56, top: 32, bottom: 28 },
        xAxis: {
          type: "value",
          min: xMin,
          max: finalMax,
          splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
          axisLabel: { color: theme.textSecondary, fontSize: 11, formatter: "{value} pts" },
        },
        yAxis: {
          type: "category",
          inverse: true,
          data: categories,
          axisLine: { lineStyle: { color: theme.borderSubtle } },
          axisLabel: { color: theme.textPrimary, fontSize: 11, width: 142, overflow: "truncate" },
        },
        series: [
          {
            type: "custom",
            name: "Shift",
            silent: false,
            z: 1,
            data: rows.map((r, idx) => [idx, r.scoreA, r.scoreB]),
            renderItem: (
              params: { dataIndex: number },
              api: {
                coord: (pt: [number, number]) => [number, number];
              }
            ) => {
              const r = rows[params.dataIndex];
              if (!r) return null;
              const pA = api.coord([r.scoreA, params.dataIndex]);
              const pB = api.coord([r.scoreB, params.dataIndex]);
              const delta = r.scoreB - r.scoreA;
              const lineColor =
                delta > 0.05
                  ? theme.statusSuccess
                  : delta < -0.05
                  ? theme.statusError
                  : theme.borderSubtle;
              const maxX = Math.max(pA[0], pB[0]);
              const sign = delta > 0 ? "+" : "";
              return {
                type: "group",
                children: [
                  {
                    type: "line",
                    shape: { x1: pA[0], y1: pA[1], x2: pB[0], y2: pB[1] },
                    style: { stroke: lineColor, lineWidth: 2.5 },
                  },
                  {
                    type: "text",
                    style: {
                      x: maxX + 10,
                      y: pB[1],
                      text: `${sign}${delta.toFixed(1)}`,
                      fill: lineColor,
                      font: `600 11px ${theme.fontFamily}`,
                      textVerticalAlign: "middle",
                    },
                  },
                ],
              };
            },
          },
          {
            name: `A: ${comparison.name_a}`,
            type: "scatter",
            z: 3,
            symbolSize: 11,
            itemStyle: { color: theme.seriesA, borderColor: theme.bgPrimary, borderWidth: 1.5 },
            data: rows.map((r, idx) => [r.scoreA, idx]),
          },
          {
            name: `B: ${comparison.name_b}`,
            type: "scatter",
            z: 4,
            symbolSize: 11,
            itemStyle: { color: theme.seriesB, borderColor: theme.bgPrimary, borderWidth: 1.5 },
            data: rows.map((r, idx) => [r.scoreB, idx]),
          },
        ],
      };
    },
    [rows, comparison.name_a, comparison.name_b, onSelectCaseIndex]
  );

  if (rows.length === 0) {
    return (
      <div className="rs-cmp-empty-note" style={{ padding: "14px 0" }}>
        No paired quality scores available yet.
      </div>
    );
  }

  return (
    <div className="rs-cmp-subcard">
      <div style={{ marginBottom: "6px" }}>
        <h4 className="rs-cmp-chart-title">Per-Case Paired Comparison (A → B)</h4>
        <div className="rs-cmp-cell-sub">
          Green lines improved in B; red lines regressed. Click any case to inspect it.
        </div>
      </div>
      <EChartPanel
        height={Math.max(210, rows.length * 44 + 68)}
        ariaLabel="Per-case paired dumbbell comparison connecting Workflow A and Workflow B quality scores"
        buildOption={buildOption}
        onPointClick={(params) => {
          const idx = typeof params.dataIndex === "number" ? params.dataIndex : -1;
          const hit = rows[idx];
          if (hit && onSelectCaseIndex) {
            onSelectCaseIndex(hit.caseIndex);
          }
        }}
      />
      <div className="rs-cmp-readout-row rs-tabular">
        <span className="rs-cmp-readout-chip">
          Improved in B: <strong style={{ color: "var(--status-success)" }}>{summary.improved}</strong>
        </span>
        <span className="rs-cmp-readout-chip">
          Tied: <strong>{summary.tied}</strong>
        </span>
        <span className="rs-cmp-readout-chip">
          Regressed: <strong style={{ color: summary.regressed > 0 ? "var(--status-error)" : "var(--text-primary)" }}>{summary.regressed}</strong>
        </span>
      </div>
    </div>
  );
};

export const QualityLatencyParetoChart: React.FC<{
  comparison: ComparisonDetail;
  onSelectCaseIndex?: (idx: number) => void;
}> = ({ comparison, onSelectCaseIndex }) => {
  const rows = useMemo(
    () =>
      buildPairedCasePoints(comparison).filter(
        (r) =>
          r.scoreA !== null &&
          r.scoreB !== null &&
          r.wallA !== null &&
          r.wallB !== null
      ) as Array<PairedCasePoint & { scoreA: number; scoreB: number; wallA: number; wallB: number }>,
    [comparison]
  );

  const dominance = useMemo(() => {
    let strictlyBetter = 0;
    let fasterLowerOrSame = 0;
    let betterSlower = 0;
    let worse = 0;
    for (const r of rows) {
      const better = r.scoreB >= r.scoreA;
      const faster = r.wallB <= r.wallA;
      if (better && faster && (r.scoreB > r.scoreA || r.wallB < r.wallA)) strictlyBetter += 1;
      else if (faster && !better) fasterLowerOrSame += 1;
      else if (better && !faster) betterSlower += 1;
      else worse += 1;
    }
    return { strictlyBetter, fasterLowerOrSame, betterSlower, worse };
  }, [rows]);

  const buildOption = useCallback(
    (theme: EChartsThemeTokens): EChartsCoreOption => {
      if (rows.length === 0) return {};
      const walls = rows.flatMap((r) => [r.wallA, r.wallB]);
      const scores = rows.flatMap((r) => [r.scoreA, r.scoreB]);
      const minW = Math.min(...walls);
      const maxW = Math.max(...walls);
      const wPad = Math.max((maxW - minW) * 0.14, 100);
      const xMin = Math.max(0, Math.floor((minW - wPad) / 100) * 100);
      const xMax = Math.ceil((maxW + wPad) / 100) * 100;

      const minS = Math.min(...scores);
      const maxS = Math.max(...scores);
      const sPad = Math.max((maxS - minS) * 0.18, 4);
      const yMin = Math.max(0, Math.floor((minS - sPad) / 5) * 5);
      const yMax = Math.min(100, Math.ceil((maxS + sPad) / 5) * 5);
      const midW = (xMin + xMax) / 2;
      const midS = (yMin + yMax) / 2;

      const connectorData = rows.map((r, idx) => ({
        value: [r.wallA, r.scoreA, r.wallB, r.scoreB],
        idx,
      }));

      return {
        tooltip: {
          ...baseTooltip(theme),
          trigger: "item",
          formatter: (params: unknown) => {
            const p = params as { seriesName?: string; dataIndex?: number };
            const r = p.dataIndex != null ? rows[p.dataIndex] : undefined;
            if (!r) return "";
            const dScore = r.scoreB - r.scoreA;
            const dWall = r.wallB - r.wallA;
            return (
              `<strong>${escapeTooltipText(r.query)}</strong><br/>` +
              `A: <strong>${r.scoreA.toFixed(1)} pts</strong> · ${Math.round(r.wallA)} ms<br/>` +
              `B: <strong>${r.scoreB.toFixed(1)} pts</strong> · ${Math.round(r.wallB)} ms<br/>` +
              `Δ: ${dScore >= 0 ? "+" : ""}${dScore.toFixed(1)} pts · ${dWall >= 0 ? "+" : ""}${Math.round(dWall)} ms` +
              (onSelectCaseIndex ? `<br/><em>Click dot to inspect case</em>` : "")
            );
          },
        },
        toolbox: baseToolbox(theme),
        legend: {
          top: 0,
          data: [`A: ${comparison.name_a}`, `B: ${comparison.name_b}`],
          textStyle: { color: theme.textSecondary, fontSize: 11 },
          itemWidth: 10,
          itemHeight: 10,
        },
        grid: { left: 56, right: 24, top: 38, bottom: 44 },
        xAxis: {
          type: "value",
          name: "Latency (ms — lower is faster)",
          nameLocation: "middle",
          nameGap: 26,
          nameTextStyle: { color: theme.textSecondary, fontSize: 11 },
          min: xMin,
          max: xMax,
          splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
          axisLabel: { color: theme.textSecondary, fontSize: 11 },
        },
        yAxis: {
          type: "value",
          name: "Quality (pts)",
          nameTextStyle: { color: theme.textSecondary, fontSize: 11 },
          min: yMin,
          max: yMax,
          splitLine: { lineStyle: { color: theme.borderSubtle, type: "dashed" } },
          axisLabel: { color: theme.textSecondary, fontSize: 11 },
        },
        series: [
          {
            type: "custom",
            name: "PairLink",
            silent: true,
            z: 1,
            data: connectorData,
            renderItem: (
              params: { dataIndex: number },
              api: { coord: (pt: [number, number]) => [number, number] }
            ) => {
              const r = rows[params.dataIndex];
              if (!r) return null;
              const pA = api.coord([r.wallA, r.scoreA]);
              const pB = api.coord([r.wallB, r.scoreB]);
              const better = r.scoreB >= r.scoreA && r.wallB <= r.wallA;
              const stroke = better ? theme.statusSuccess : theme.borderSubtle;
              return {
                type: "line",
                shape: { x1: pA[0], y1: pA[1], x2: pB[0], y2: pB[1] },
                style: { stroke, lineWidth: 1.5, opacity: 0.65, lineDash: [4, 3] },
              };
            },
          },
          {
            name: `A: ${comparison.name_a}`,
            type: "scatter",
            z: 3,
            symbolSize: 11,
            itemStyle: { color: theme.seriesA, borderColor: theme.bgPrimary, borderWidth: 1.5 },
            data: rows.map((r) => [r.wallA, r.scoreA]),
            markArea: {
              silent: true,
              data: [
                [
                  {
                    coord: [xMin, midS],
                    itemStyle: { color: theme.statusSuccess, opacity: 0.06 },
                    label: {
                      show: true,
                      position: "insideTopLeft",
                      formatter: "Faster & Better",
                      color: theme.statusSuccess,
                      fontSize: 10,
                      distance: 6,
                    },
                  },
                  { coord: [midW, yMax] },
                ],
              ],
            },
          },
          {
            name: `B: ${comparison.name_b}`,
            type: "scatter",
            z: 4,
            symbolSize: 12,
            itemStyle: { color: theme.seriesB, borderColor: theme.bgPrimary, borderWidth: 1.5 },
            data: rows.map((r) => [r.wallB, r.scoreB]),
          },
        ],
      };
    },
    [rows, comparison.name_a, comparison.name_b, onSelectCaseIndex]
  );

  if (rows.length === 0) {
    return (
      <div className="rs-cmp-empty-note" style={{ padding: "14px 0" }}>
        No paired quality + latency observations available yet.
      </div>
    );
  }

  return (
    <div className="rs-cmp-subcard">
      <div style={{ marginBottom: "6px" }}>
        <h4 className="rs-cmp-chart-title">Quality vs. Speed Trade-off (Pareto)</h4>
        <div className="rs-cmp-cell-sub">
          Top-left is ideal (faster and higher score). Dashed lines connect each A → B pair.
        </div>
      </div>
      <EChartPanel
        height={Math.max(250, Math.min(340, rows.length * 16 + 240))}
        ariaLabel="Scatter plot comparing response latency versus quality score for Workflow A and Workflow B"
        buildOption={buildOption}
        onPointClick={(params) => {
          const idx = typeof params.dataIndex === "number" ? params.dataIndex : -1;
          const hit = rows[idx];
          if (hit && onSelectCaseIndex) {
            onSelectCaseIndex(hit.caseIndex);
          }
        }}
      />
      <div className="rs-cmp-readout-row rs-tabular">
        <span className="rs-cmp-readout-chip">
          B faster &amp; better: <strong style={{ color: "var(--status-success)" }}>{dominance.strictlyBetter}</strong>
        </span>
        <span className="rs-cmp-readout-chip">
          Trade-off (better/slower): <strong>{dominance.betterSlower}</strong>
        </span>
        <span className="rs-cmp-readout-chip">
          Trade-off (faster/lower): <strong>{dominance.fasterLowerOrSame}</strong>
        </span>
      </div>
    </div>
  );
};
