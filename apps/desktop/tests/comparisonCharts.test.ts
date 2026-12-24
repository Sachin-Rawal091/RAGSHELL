import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { escapeTooltipText } from "../src/renderer/components/comparison/echartsTheme";
import {
  ciVerdict,
  evaluateMetricDelta,
  getMetricMeta,
  humanizeEvaluationMode,
  humanizeSnapshotState,
} from "../src/renderer/components/comparison/metricDisplayUtils";

test("escapeTooltipText escapes untrusted HTML characters safely", () => {
  assert.equal(
    escapeTooltipText(`<img src=x onerror="alert('xss')"> & test`),
    "&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt; &amp; test"
  );
  assert.equal(escapeTooltipText(null), "");
});

test("metricDisplayUtils provides human labels and polarity-aware verdicts", () => {
  assert.equal(getMetricMeta("retrieval.recall_at_k").label, "Recall@K");
  assert.equal(getMetricMeta("ops.wall_ms").higherIsBetter, false);
  assert.equal(getMetricMeta("retrieval.duplicate_rate").higherIsBetter, false);

  // Lower duplicate rate is BETTER for B
  const dup = evaluateMetricDelta(-0.081, "ratio", "retrieval.duplicate_rate");
  assert.equal(dup.text, "-8.1 pp");
  assert.equal(dup.winnerLabel, "B better");
  assert.equal(dup.tone, "success");

  // Higher recall is BETTER for B
  const rec = evaluateMetricDelta(0.289, "ratio", "retrieval.recall_at_k");
  assert.equal(rec.text, "+28.9 pp");
  assert.equal(rec.winnerLabel, "B better");

  // Higher latency is WORSE for B (A better)
  const lat = evaluateMetricDelta(190, "ms", "ops.wall_ms");
  assert.equal(lat.winnerLabel, "A better");
  assert.equal(lat.tone, "info");

  assert.equal(
    ciVerdict({
      metric_id: "answer.composite",
      n: 12,
      status: "ok",
      mean_delta: 12.5,
      ci_low: 6.3,
      ci_high: 18.7,
      crosses_zero: false,
      equivalence_margin: null,
      equivalent: null,
      median_delta: 12.4,
      confidence: 0.95,
      warnings: [],
    }).label,
    "Likely better"
  );
  assert.equal(
    ciVerdict({
      metric_id: "ops.wall_ms",
      n: 12,
      status: "ok",
      mean_delta: 190,
      ci_low: -10,
      ci_high: 390,
      crosses_zero: true,
      equivalence_margin: null,
      equivalent: null,
      median_delta: 190,
      confidence: 0.95,
      warnings: [],
    }).label,
    "Unclear — crosses 0"
  );

  assert.equal(humanizeEvaluationMode("semantic_judge"), "Blind AI judge");
  assert.equal(humanizeSnapshotState("verified_consistent"), "Same corpus snapshot");
});

test("ECharts wrapper uses tree-shaken echarts/core imports and zero hardcoded hex literals", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const files = [
    "src/renderer/components/comparison/echartsTheme.ts",
    "src/renderer/components/comparison/EChartPanel.tsx",
    "src/renderer/components/comparison/ComparisonCharts.tsx",
    "src/renderer/components/comparison/ComparisonDashboard.tsx",
    "src/renderer/components/comparison/MatchupHero.tsx",
    "src/renderer/components/comparison/metricDisplayUtils.ts",
    "src/renderer/components/comparison/ComparisonSummary.tsx",
    "src/renderer/components/comparison/DecisionSummary.tsx",
    "src/renderer/components/comparison/WorkflowDiff.tsx",
    "src/renderer/components/comparison/CaseResults.tsx",
  ];
  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  const barrelImportPattern = /from\s+["']echarts["']/;

  for (const rel of files) {
    const src = fs.readFileSync(path.join(desktopRoot, rel), "utf8");
    assert.equal(hexPattern.test(src), false, `${rel} must not contain hardcoded hex literals`);
    assert.equal(
      barrelImportPattern.test(src),
      false,
      `${rel} must use tree-shaken echarts/core imports, never barrel "echarts"`
    );
  }
});

test("ComparisonDashboard includes all 5 required tabs and zero-crossing equivalence caveat", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const dash = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/comparison/ComparisonDashboard.tsx"),
    "utf8"
  );
  assert.ok(dash.includes("Overview"));
  assert.ok(dash.includes("Statistical Analysis"));
  assert.ok(dash.includes("Performance & Reliability"));
  assert.ok(dash.includes("Topology"));
  assert.ok(dash.includes("Test Cases"));
  assert.ok(dash.includes("does not automatically prove equivalence"));
  assert.ok(dash.includes("Panel D"));
});
