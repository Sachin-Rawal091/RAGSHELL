import assert from "node:assert/strict";
import test from "node:test";
import type { ComparisonDetail } from "../src/renderer/types";
import { buildCompareUrl, normalizeWorkflowRef, parseAppRoute } from "../src/renderer/utils/routeUtils";
import {
  deriveDecisionNarrative,
  formatCostUsd,
  formatDurationMs,
  MAX_COMPARE_CASES,
  parseBulkTestCases,
} from "../src/renderer/utils/comparisonUtils";
import {
  computeComparisonProgress,
  deriveRetrievalVerdictFromScorecard,
} from "../src/renderer/components/comparison/metricDisplayUtils";

test("parseAppRoute and buildCompareUrl handle /compare SPA state cleanly", () => {
  assert.deepEqual(parseAppRoute("/", ""), { page: "builder", a: "", b: "", cid: "" });
  assert.deepEqual(parseAppRoute("/compare", "?a=saved:w1&b=template:naive_rag&cid=cmp_123"), {
    page: "compare",
    a: "saved:w1",
    b: "template:naive_rag",
    cid: "cmp_123",
  });
  assert.deepEqual(parseAppRoute("/compare/", "?a=saved:w1"), {
    page: "compare",
    a: "saved:w1",
    b: "",
    cid: "",
  });

  assert.equal(
    buildCompareUrl({ a: "saved:w1", b: "template:naive_rag", cid: "cmp_123" }),
    "/compare?a=saved%3Aw1&b=template%3Anaive_rag&cid=cmp_123"
  );
  assert.equal(buildCompareUrl({}), "/compare");
  assert.equal(normalizeWorkflowRef("w1"), "saved:w1");
  assert.equal(normalizeWorkflowRef("template:naive_rag"), "template:naive_rag");
  assert.equal(normalizeWorkflowRef("  "), "");
});

test("parseBulkTestCases supports delimiter formats and caps at MAX_COMPARE_CASES", () => {
  const parsed = parseBulkTestCases(
    [
      "First question || Expected one",
      "Second question\tExpected two",
      "Third without expected",
      "   ",
    ].join("\n")
  );
  assert.deepEqual(parsed, [
    { query: "First question", expected_answer: "Expected one" },
    { query: "Second question", expected_answer: "Expected two" },
    { query: "Third without expected", expected_answer: null },
  ]);

  const manyLines = Array.from({ length: 40 }, (_, i) => `Q${i}`).join("\n");
  assert.equal(parseBulkTestCases(manyLines).length, MAX_COMPARE_CASES);
});

test("formatCostUsd and formatDurationMs never misreport cache hits or local endpoints", () => {
  assert.equal(formatDurationMs(null), "—");
  assert.equal(formatDurationMs(420), "420 ms");
  assert.equal(formatDurationMs(1850), "1.85 s");

  assert.equal(formatCostUsd(0, "cache_hit"), "$0.0000 (cache hit)");
  assert.equal(formatCostUsd(0, "local_no_api_charge"), "$0.0000 (local endpoint)");
  assert.equal(formatCostUsd(null, "unavailable"), "Unavailable");
  assert.equal(formatCostUsd(0.01234, "provider"), "$0.0123");
  assert.equal(formatCostUsd(0.01234, "estimated"), "~$0.0123 (est.)");
});

test("deriveDecisionNarrative excludes ambiguous components from attribution summary", () => {
  const mockComparison = {
    id: "cmp_test1",
    workflow_a_ref: "saved:a",
    workflow_b_ref: "saved:b",
    name_a: "Baseline A",
    name_b: "Candidate B",
    graph_a: { id: "a", name: "Baseline A", nodes: [], edges: [] },
    graph_b: { id: "b", name: "Candidate B", nodes: [], edges: [] },
    graph_a_hash: "ha",
    graph_b_hash: "hb",
    protocol: {
      cache_mode: "cold",
      execution_order: "alternating",
      repetitions: 1,
      warmup_trials: 0,
      concurrency: "sequential",
      snapshot_policy: "warn_and_qualify",
    },
    protocol_hash: "ph",
    alignment: {
      alignment_version: "align-v1.0",
      order_a: ["ret_1", "llm_1"],
      order_b: ["ret_2", "llm_1"],
      components: [
        {
          node_a_id: "ret_1",
          node_b_id: "ret_2",
          node_a_type: "vector_retriever",
          node_b_type: "vector_retriever",
          diff_status: "unchanged",
          config_diffs: [],
          config_a: {},
          config_b: {},
          match_confidence: 0.62,
          match_reason: "weighted_neighborhood_similarity",
          ambiguous: true,
          alternative_node_ids: ["ret_alt"],
          eligible_for_attribution: false,
          swap_plan_ids: [],
        },
        {
          node_a_id: "llm_1",
          node_b_id: "llm_1",
          node_a_type: "litellm_llm",
          node_b_type: "litellm_llm",
          diff_status: "changed_config",
          config_diffs: [{ key: "model", a: "gpt-4o-mini", b: "gpt-4o" }],
          config_a: { model: "gpt-4o-mini" },
          config_b: { model: "gpt-4o" },
          match_confidence: 1.0,
          match_reason: "exact_id_and_type",
          ambiguous: false,
          alternative_node_ids: [],
          eligible_for_attribution: true,
          swap_plan_ids: [],
        },
      ],
      swap_plans: [],
      summary: {
        total_rows: 2,
        unchanged_count: 1,
        changed_config_count: 1,
        replaced_count: 0,
        removed_count: 0,
        added_count: 0,
        ambiguous_count: 1,
      },
    },
    alignment_version: "align-v1.0",
    scoring_version: "det-v1.0",
    cases_input_hash: "cih",
    snapshot_policy: "warn_and_qualify",
    index_compatibility: "compatible",
    index_issues: [],
    corpus_snapshot_consistent: true,
    corpus_snapshot_state: "verified_consistent",
    snapshot_reasons: [],
    snapshot_manifest_hash: "smh",
    status: "finished",
    has_side_effects: false,
    created_at: "2026-12-17T00:00:00Z",
    cases: [
      {
        id: "c1",
        comparison_id: "cmp_test1",
        case_index: 0,
        query: "Explain RAG",
        status: "finished",
      },
    ],
    swaps: [
      {
        id: "swp_ambig",
        comparison_id: "cmp_test1",
        case_id: "c1",
        base_side: "a",
        operation: { kind: "config_transplant", base_side: "a", source_node_id: "ret_1", target_node_id: "ret_2" },
        transformation_diff: {},
        base_graph_hash: "ha",
        swapped_graph_hash: "hc1",
        swapped_run_id: "run_ambig",
        status: "finished",
        attribution: { delta_indicator_composite: 12.0, delta_wall_ms: 50 },
      },
      {
        id: "swp_clear",
        comparison_id: "cmp_test1",
        case_id: "c1",
        base_side: "a",
        operation: { kind: "config_transplant", base_side: "a", source_node_id: "llm_1", target_node_id: "llm_1" },
        transformation_diff: {},
        base_graph_hash: "ha",
        swapped_graph_hash: "hc2",
        swapped_run_id: "run_clear",
        status: "finished",
        attribution: { delta_indicator_composite: 18.5, delta_wall_ms: 120 },
      },
    ],
    summary: {
      winner: "b",
      confidence: "moderate",
      answer_quality: {
        scoring_version: "det-v1.0",
        evaluation_mode: "deterministic_indicators_only",
        threshold_used: 15,
        median_score_delta_b_minus_a: 20,
        score_delta_iqr: 2,
        case_wins: { a: 0, b: 2, inconclusive: 0 },
        verdict_qualified: true,
        limitations: ["Scored without LLM judge."],
      },
      operational_metrics: {
        success_rate_a: 1,
        success_rate_b: 1,
        partial_failure_rate: 0,
        median_wall_ms_a: 300,
        median_wall_ms_b: 450,
        wall_ms_iqr_a: 10,
        wall_ms_iqr_b: 15,
        actual_cost_usd_a: 0.002,
        actual_cost_usd_b: 0.005,
        cache_mode: "cold",
        total_cache_hits_a: 0,
        total_cache_hits_b: 0,
      },
    },
  } as unknown as ComparisonDetail;

  const narrative = deriveDecisionNarrative(mockComparison);
  assert.match(narrative.headline, /Candidate B led by \+20\.0 pts/);
  assert.equal(narrative.attributions.length, 1);
  assert.match(narrative.attributions[0], /On Case #1, .*llm_1/);
});

test("deriveDecisionNarrative reports verdict-v2.0 CI reason and dual verdict disagreement without threshold false-claim", () => {
  const cmpV2 = {
    id: "cmp_v2",
    workflow_a_ref: "saved:a",
    workflow_b_ref: "saved:b",
    name_a: "Hybrid",
    name_b: "Agentic",
    graph_a: { id: "a", name: "Hybrid", nodes: [], edges: [] },
    graph_b: { id: "b", name: "Agentic", nodes: [], edges: [] },
    graph_a_hash: "ha",
    graph_b_hash: "hb",
    protocol: {
      cache_mode: "cold",
      execution_order: "alternating",
      repetitions: 5,
      warmup_trials: 0,
      concurrency: "sequential",
      snapshot_policy: "warn_and_qualify",
    },
    protocol_hash: "ph",
    alignment: { alignment_version: "align-v1.0", order_a: [], order_b: [], components: [] },
    cases: [],
    swaps: [],
    summary: {
      verdict_version: "verdict-v2.0",
      winner: "inconclusive",
      confidence: "inconclusive",
      verdicts: {
        deterministic: {
          status: "tie",
          winner: "tie",
          confidence: "inconclusive",
          threshold_used: 15,
          median_delta_b_minus_a: 20,
          delta_iqr: 30,
          case_wins: { a: 1, b: 2, tie: 0 },
          reason: "Deterministic: 95% CI [-5.0, 35.0] crosses zero (median +20.0 pts across 3 cases).",
        },
        llm_judge: {
          status: "not_configured",
          winner: null,
          confidence: "inconclusive",
          threshold_used: 3,
          median_delta_b_minus_a: null,
          delta_iqr: 0,
          case_wins: { a: 0, b: 0, tie: 0 },
          reason: "No semantic LLM judge configured.",
        },
      },
      recommendation: {
        side: "tie",
        basis: "tie",
        confidence: "inconclusive",
        reason: "Deterministic: 95% CI [-5.0, 35.0] crosses zero. Latency 95% CI crosses zero.",
      },
      answer_quality: {
        scoring_version: "det-v1.0",
        evaluation_mode: "deterministic_indicators_only",
        threshold_used: 15,
        median_score_delta_b_minus_a: 20,
        score_delta_iqr: 30,
        case_wins: { a: 1, b: 2, inconclusive: 0 },
        verdict_qualified: true,
        limitations: [],
      },
      operational_metrics: {
        success_rate_a: 0.75,
        success_rate_b: 1,
        partial_failure_rate: 0.25,
        total_trials_a: 20,
        total_trials_b: 20,
        failed_trials_a: 1,
        failed_trials_b: 0,
        median_wall_ms_a: 2466.35,
        median_wall_ms_b: 2155.28,
        cache_mode: "cold",
        total_cache_hits_a: 0,
        total_cache_hits_b: 0,
      },
    },
  } as unknown as ComparisonDetail;

  const narrative = deriveDecisionNarrative(cmpV2);
  assert.match(narrative.headline, /95% CI \[-5\.0, 35\.0\] crosses zero/);
  assert.doesNotMatch(narrative.headline, /< 15 pt threshold/);
  assert.ok(narrative.winningReasons.some((r) => r.includes("Trials finished: A 19/20 vs B 20/20")));
});

test("deriveRetrievalVerdictFromScorecard matches backend rules for saved comparisons", () => {
  assert.equal(deriveRetrievalVerdictFromScorecard(undefined), null);
  assert.equal(deriveRetrievalVerdictFromScorecard([]), null);

  const row = (metric_id: string, unit: string, mean_a: number, mean_b: number) => ({
    metric_id,
    unit,
    level: "case",
    fairness_level: "raw",
    status: "ok",
    mean_a,
    mean_b,
    delta_b_minus_a: mean_b - mean_a,
  });

  const sparse = [
    row("retrieval.chunk_count", "count", 10, 5),
    row("retrieval.recall_at_k", "ratio", 1, 0.5),
  ];
  assert.equal(deriveRetrievalVerdictFromScorecard(sparse), null);

  const cmp228Rows = [
    row("retrieval.chunk_count", "count", 10, 5),
    row("retrieval.duplicate_rate", "ratio", 0, 0),
    row("retrieval.precision_at_k", "ratio", 0.2, 0.1),
    row("retrieval.recall_at_k", "ratio", 1, 0.5),
    row("retrieval.mrr_at_k", "ratio", 0.35, 0.25),
    row("retrieval.ndcg_at_k", "ratio", 0.509, 0.316),
    row("retrieval.hit_rate_at_k", "ratio", 1, 0.5),
    row("retrieval.coverage", "ratio", 1, 0.5),
  ];
  const verdict = deriveRetrievalVerdictFromScorecard(cmp228Rows);
  assert.ok(verdict);
  assert.equal(verdict.status, "decided");
  assert.equal(verdict.winner, "a");
  assert.deepEqual(verdict.metrics_won, { a: 6, b: 0, tie: 0 });
  assert.equal(verdict.metrics_total, 6);
  assert.match(verdict.reason, /Won 6 of 6 retrieval metrics \(Recall 100% vs 50%\)\./);
  assert.match(verdict.reason, /\(A retrieved 10 chunks vs B's 5\.\)/);

  const mixedRows = [
    row("retrieval.precision_at_k", "ratio", 0.3, 0.4),
    row("retrieval.recall_at_k", "ratio", 0.8, 0.7),
    row("retrieval.mrr_at_k", "ratio", 0.5, 0.51),
    row("retrieval.ndcg_at_k", "ratio", 0.6, 0.65),
    row("retrieval.hit_rate_at_k", "ratio", 0.9, 0.8),
    row("retrieval.coverage", "ratio", 0.75, 0.75),
  ];
  const mixedVerdict = deriveRetrievalVerdictFromScorecard(mixedRows);
  assert.ok(mixedVerdict);
  assert.equal(mixedVerdict.status, "tie");
  assert.equal(mixedVerdict.winner, "tie");
  assert.deepEqual(mixedVerdict.metrics_won, { a: 2, b: 2, tie: 2 });

  const blocked = deriveRetrievalVerdictFromScorecard(cmp228Rows, { snapshotBlocked: true });
  assert.ok(blocked);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.winner, "inconclusive");
});

test("computeComparisonProgress tracks snapshot, running trials, and scoring stages cleanly", () => {
  const prep = computeComparisonProgress(null, 4, 2);
  assert.equal(prep.step, "snapshot");
  assert.equal(prep.totalCases, 4);
  assert.equal(prep.totalTrials, 16);

  const running = computeComparisonProgress(
    {
      status: "running",
      protocol: { repetitions: 2 },
      cases: [
        {
          id: "c1",
          case_index: 0,
          query: "Q1",
          status: "finished",
          trials: [
            { status: "finished" },
            { status: "finished" },
          ],
        },
        {
          id: "c2",
          case_index: 1,
          query: "Q2",
          status: "running",
          trials: [
            { status: "finished" },
            { status: "running" },
          ],
        },
      ],
    } as unknown as ComparisonDetail,
    2,
    2
  );
  assert.equal(running.step, "running");
  assert.equal(running.completedCases, 1);
  assert.equal(running.completedTrials, 3);
  assert.equal(running.totalTrials, 4);
  assert.equal(running.percent, 75);
  assert.equal(running.activeCaseIndex, 1);

  const scoring = computeComparisonProgress(
    {
      status: "running",
      protocol: { repetitions: 1 },
      cases: [
        { id: "c1", case_index: 0, query: "Q1", status: "finished", trials: [{ status: "finished" }] },
      ],
    } as unknown as ComparisonDetail,
    1,
    1
  );
  assert.equal(scoring.step, "scoring");
  assert.equal(scoring.percent, 96);
});
