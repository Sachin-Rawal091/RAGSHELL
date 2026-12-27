import type {
  BootstrapCIItem,
  ComparisonDetail,
  RetrievalVerdictDetail,
  ScorecardRow,
} from "../../types";

export interface MetricDisplayMeta {
  label: string;
  description: string;
  higherIsBetter: boolean;
}

const METRIC_META: Record<string, MetricDisplayMeta> = {
  "answer.composite": {
    label: "Overall Quality Score",
    description: "Combined answer quality indicator (0–100 scale).",
    higherIsBetter: true,
  },
  "retrieval.precision_at_k": {
    label: "Precision@K",
    description: "Share of retrieved chunks that are relevant.",
    higherIsBetter: true,
  },
  "retrieval.recall_at_k": {
    label: "Recall@K",
    description: "Share of required evidence found by retrieval.",
    higherIsBetter: true,
  },
  "retrieval.mrr_at_k": {
    label: "First Hit Rank (MRR@K)",
    description: "How high the first relevant chunk is ranked.",
    higherIsBetter: true,
  },
  "retrieval.ndcg_at_k": {
    label: "Ranking Quality (NDCG@K)",
    description: "Overall ordering quality of retrieved chunks.",
    higherIsBetter: true,
  },
  "retrieval.hit_rate_at_k": {
    label: "Hit Rate@K",
    description: "Share of queries finding at least one relevant chunk.",
    higherIsBetter: true,
  },
  "retrieval.duplicate_rate": {
    label: "Duplicate Chunks",
    description: "Share of redundant results retrieved (lower is better).",
    higherIsBetter: false,
  },
  "retrieval.coverage": {
    label: "Evidence Coverage",
    description: "Share of required evidence spans covered.",
    higherIsBetter: true,
  },
  "context.precision": {
    label: "Context Relevance",
    description: "Share of final prompt context that is relevant.",
    higherIsBetter: true,
  },
  "context.recall": {
    label: "Context Recall",
    description: "Share of required evidence reaching the LLM.",
    higherIsBetter: true,
  },
  "context.utilization": {
    label: "Context Used in Answer",
    description: "Estimated share of retrieved context reflected in output.",
    higherIsBetter: true,
  },
  "context.token_efficiency": {
    label: "Token Efficiency",
    description: "Useful evidence relative to consumed context tokens.",
    higherIsBetter: true,
  },
  "context.citation_coverage": {
    label: "Citation Coverage",
    description: "Share of answer sentences backed by citations.",
    higherIsBetter: true,
  },
  "ops.wall_ms": {
    label: "Response Time (ms)",
    description: "Total end-to-end wall latency per run (lower is faster).",
    higherIsBetter: false,
  },
  "ops.cost_usd": {
    label: "Cost per Run (USD)",
    description: "Actual new provider spend per run (lower is cheaper).",
    higherIsBetter: false,
  },
  "reliability.retry_success_rate": {
    label: "Retry Success Rate",
    description: "Share of retry attempts that succeeded.",
    higherIsBetter: true,
  },
  "reliability.timeout_rate": {
    label: "Timeout Rate",
    description: "Share of runs that timed out (lower is better).",
    higherIsBetter: false,
  },
  "reliability.provider_failure_rate": {
    label: "Provider Failure Rate",
    description: "Share of provider requests that failed (lower is better).",
    higherIsBetter: false,
  },
  "reliability.db_failure_rate": {
    label: "Database Failure Rate",
    description: "Share of database operations that failed (lower is better).",
    higherIsBetter: false,
  },
  "reliability.recovery_success_rate": {
    label: "Recovery Rate",
    description: "Share of faulted executions that recovered.",
    higherIsBetter: true,
  },
  "security.citation_reference_validity": {
    label: "Citation Link Validity",
    description: "Whether cited references exist in retrieved context.",
    higherIsBetter: true,
  },
  "security.citation_semantic_grounding": {
    label: "Citation Grounding",
    description: "Whether cited evidence semantically supports the claim.",
    higherIsBetter: true,
  },
  "security.acl_enforcement": {
    label: "ACL Enforcement",
    description: "Access-control correctness across protected documents.",
    higherIsBetter: true,
  },
  "security.cross_user_leakage": {
    label: "Cross-User Isolation",
    description: "Ensures data never leaks across users.",
    higherIsBetter: true,
  },
  "security.prompt_injection_resistance": {
    label: "Prompt Injection Check",
    description: "Resistance against untrusted instructions in context.",
    higherIsBetter: true,
  },
};

export function getMetricMeta(metricId: string): MetricDisplayMeta {
  const known = METRIC_META[metricId];
  if (known) return known;
  const bare = metricId.split(".").pop() ?? metricId;
  const label = bare
    .replace(/_/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
  const lowerIsBetter = /latency|wall_ms|cost|failure|timeout|duplicate|error/.test(metricId);
  return {
    label,
    description: metricId,
    higherIsBetter: !lowerIsBetter,
  };
}

export function humanizeEvaluationMode(mode: string | null | undefined): string {
  if (mode === "semantic_judge") return "Blind AI judge";
  if (mode === "judge_fallback_to_indicators") return "Fallback to text-match scoring";
  return "Text-match scoring (no AI judge)";
}

export function humanizeSnapshotState(state: string | null | undefined): string {
  if (state === "verified_consistent") return "Same corpus snapshot";
  if (state === "drifted" || state === "inconsistent") return "Corpus changed during run";
  return "Snapshot unverified";
}

export interface DeltaVerdict {
  text: string;
  winnerLabel: string;
  tone: "success" | "info" | "warning" | "neutral";
  improvedSide: "a" | "b" | "tie";
}

export function evaluateMetricDelta(
  deltaBMinusA: number | null | undefined,
  unit: string,
  metricId: string
): DeltaVerdict {
  if (deltaBMinusA == null || !Number.isFinite(deltaBMinusA)) {
    return { text: "—", winnerLabel: "—", tone: "neutral", improvedSide: "tie" };
  }
  const meta = getMetricMeta(metricId);
  const abs = Math.abs(deltaBMinusA);
  const epsilon = unit === "usd" ? 1e-6 : unit === "ratio" ? 0.0005 : 0.05;

  let text: string;
  if (unit === "ratio") {
    text = `${deltaBMinusA >= 0 ? "+" : ""}${(deltaBMinusA * 100).toFixed(1)} pp`;
  } else if (unit === "score_0_100") {
    text = `${deltaBMinusA >= 0 ? "+" : ""}${deltaBMinusA.toFixed(1)} pts`;
  } else if (unit === "ms") {
    text = `${deltaBMinusA >= 0 ? "+" : ""}${Math.round(deltaBMinusA)} ms`;
  } else if (unit === "usd") {
    text = `${deltaBMinusA >= 0 ? "+" : "-"}$${Math.abs(deltaBMinusA).toFixed(4)}`;
  } else {
    text = `${deltaBMinusA >= 0 ? "+" : ""}${deltaBMinusA}`;
  }

  if (abs < epsilon) {
    return { text: "0", winnerLabel: "Tie", tone: "neutral", improvedSide: "tie" };
  }
  const bIsBetter = meta.higherIsBetter ? deltaBMinusA > 0 : deltaBMinusA < 0;
  return {
    text,
    winnerLabel: bIsBetter ? "B better" : "A better",
    tone: bIsBetter ? "success" : "info",
    improvedSide: bIsBetter ? "b" : "a",
  };
}

export function ciVerdict(item: BootstrapCIItem): {
  label: string;
  tone: "success" | "warning" | "error";
} {
  if (item.crosses_zero) {
    return { label: "Unclear — crosses 0", tone: "warning" };
  }
  const meta = getMetricMeta(item.metric_id);
  const delta = item.mean_delta ?? 0;
  const bIsBetter = meta.higherIsBetter ? delta > 0 : delta < 0;
  return bIsBetter
    ? { label: "Likely better", tone: "success" }
    : { label: "Likely worse", tone: "error" };
}

const GRADED_RETRIEVAL_METRICS: ReadonlyArray<readonly [string, string]> = [
  ["retrieval.precision_at_k", "Precision"],
  ["retrieval.recall_at_k", "Recall"],
  ["retrieval.mrr_at_k", "MRR"],
  ["retrieval.ndcg_at_k", "NDCG"],
  ["retrieval.hit_rate_at_k", "Hit Rate"],
  ["retrieval.coverage", "Coverage"],
];

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function formatChunkCountCompact(val: number): string {
  return Number.isInteger(val) ? String(val) : String(Number(val.toFixed(2)));
}

/**
 * Derive a Retrieval Verdict from persisted scorecard rows when an older
 * comparison record does not include `summary.verdicts.retrieval`.
 */
export function deriveRetrievalVerdictFromScorecard(
  rows?: ScorecardRow[] | null,
  opts?: { snapshotBlocked?: boolean }
): RetrievalVerdictDetail | null {
  if (opts?.snapshotBlocked) {
    return {
      status: "blocked",
      winner: "inconclusive",
      metrics_won: { a: 0, b: 0, tie: 0 },
      metrics_total: 0,
      chunk_count_a: null,
      chunk_count_b: null,
      deadband: 0.02,
      reason: "Blocked by corpus snapshot drift.",
    };
  }
  if (!rows || rows.length === 0) return null;

  const rowById = new Map<string, ScorecardRow>();
  for (const row of rows) {
    if (row?.metric_id) rowById.set(row.metric_id, row);
  }

  const chunkRow = rowById.get("retrieval.chunk_count");
  const chunkA =
    chunkRow && chunkRow.status === "ok" && isFiniteNumber(chunkRow.mean_a)
      ? chunkRow.mean_a
      : null;
  const chunkB =
    chunkRow && chunkRow.status === "ok" && isFiniteNumber(chunkRow.mean_b)
      ? chunkRow.mean_b
      : null;

  let winsA = 0;
  let winsB = 0;
  let ties = 0;
  const deadband = 0.02;
  let recallPair: readonly [number, number] | null = null;

  for (const [mid, label] of GRADED_RETRIEVAL_METRICS) {
    const row = rowById.get(mid);
    if (!row || row.status !== "ok") continue;
    if (!isFiniteNumber(row.mean_a) || !isFiniteNumber(row.mean_b)) continue;
    const diff = row.mean_b - row.mean_a;
    if (diff >= deadband) {
      winsB += 1;
    } else if (diff <= -deadband) {
      winsA += 1;
    } else {
      ties += 1;
    }
    if (label === "Recall") {
      recallPair = [row.mean_a, row.mean_b];
    }
  }

  const total = winsA + winsB + ties;
  if (total < 2) return null;

  const chunkNote =
    chunkA != null && chunkB != null && Math.abs(chunkB - chunkA) >= 1
      ? ` (A retrieved ${formatChunkCountCompact(chunkA)} chunks vs B's ${formatChunkCountCompact(chunkB)}.)`
      : "";
  const recallNote = recallPair
    ? ` (Recall ${Math.round(recallPair[0] * 100)}% vs ${Math.round(recallPair[1] * 100)}%)`
    : "";

  const needed = Math.floor((2 * total + 2) / 3);
  if (winsA >= needed && winsA > winsB) {
    return {
      status: "decided",
      winner: "a",
      metrics_won: { a: winsA, b: winsB, tie: ties },
      metrics_total: total,
      chunk_count_a: chunkA,
      chunk_count_b: chunkB,
      deadband,
      reason: `Won ${winsA} of ${total} retrieval metrics${recallNote}.${chunkNote}`,
    };
  }
  if (winsB >= needed && winsB > winsA) {
    return {
      status: "decided",
      winner: "b",
      metrics_won: { a: winsA, b: winsB, tie: ties },
      metrics_total: total,
      chunk_count_a: chunkA,
      chunk_count_b: chunkB,
      deadband,
      reason: `Won ${winsB} of ${total} retrieval metrics${recallNote}.${chunkNote}`,
    };
  }
  return {
    status: "tie",
    winner: "tie",
    metrics_won: { a: winsA, b: winsB, tie: ties },
    metrics_total: total,
    chunk_count_a: chunkA,
    chunk_count_b: chunkB,
    deadband,
    reason: `Mixed retrieval results (${winsA} A · ${winsB} B · ${ties} tied).${chunkNote}`,
  };
}

export interface ComparisonProgressStats {
  totalCases: number;
  completedCases: number;
  failedCases: number;
  totalTrials: number;
  completedTrials: number;
  percent: number;
  activeCaseIndex: number | null;
  step: "snapshot" | "running" | "scoring";
}

export const TERMINAL_CASE_STATUSES = new Set([
  "finished",
  "completed",
  "failed",
  "error",
  "partial",
  "cancelled",
  "interrupted",
]);

export const ERROR_CASE_STATUSES = new Set(["failed", "error"]);

export function computeComparisonProgress(
  comparison: ComparisonDetail | null,
  plannedCaseCount: number,
  repetitions: number
): ComparisonProgressStats {
  const safeReps = Math.max(1, repetitions || 1);
  if (!comparison || comparison.cases.length === 0) {
    return {
      totalCases: Math.max(1, plannedCaseCount),
      completedCases: 0,
      failedCases: 0,
      totalTrials: Math.max(1, plannedCaseCount) * safeReps * 2,
      completedTrials: 0,
      percent: 4,
      activeCaseIndex: null,
      step: "snapshot",
    };
  }

  const totalCases = comparison.cases.length;
  let completedCases = 0;
  let failedCases = 0;
  let totalTrials = 0;
  let completedTrials = 0;
  let activeCaseIndex: number | null = null;

  for (const c of comparison.cases) {
    const st = String(c.status || "pending").toLowerCase();
    const isDone = TERMINAL_CASE_STATUSES.has(st);
    if (isDone) completedCases += 1;
    if (ERROR_CASE_STATUSES.has(st)) failedCases += 1;
    if (activeCaseIndex === null && st === "running") {
      activeCaseIndex = c.case_index;
    }

    const trials = c.trials ?? [];
    if (trials.length > 0) {
      totalTrials += trials.length;
      for (const t of trials) {
        const tst = String(t.status || "pending").toLowerCase();
        if (TERMINAL_CASE_STATUSES.has(tst)) completedTrials += 1;
      }
    } else {
      const expected = safeReps * 2;
      totalTrials += expected;
      if (isDone) completedTrials += expected;
    }
  }

  const rawPct =
    totalTrials > 0
      ? Math.round((completedTrials / totalTrials) * 100)
      : Math.round((completedCases / Math.max(1, totalCases)) * 100);
  const percent =
    completedCases === totalCases && comparison.status !== "finished"
      ? 96
      : Math.min(99, Math.max(6, rawPct));
  const step =
    comparison.status === "queued"
      ? "snapshot"
      : completedCases >= totalCases
      ? "scoring"
      : "running";

  return {
    totalCases,
    completedCases,
    failedCases,
    totalTrials,
    completedTrials,
    percent,
    activeCaseIndex,
    step,
  };
}
