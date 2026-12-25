import type { ComparisonDetail, ComparisonTestCaseInput } from "../types";

export const MAX_COMPARE_CASES = 25;

export function parseBulkTestCases(rawText: string): ComparisonTestCaseInput[] {
  const cases: ComparisonTestCaseInput[] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let query = line;
    let expected: string | null = null;
    if (line.includes("||")) {
      const idx = line.indexOf("||");
      query = line.slice(0, idx).trim();
      const exp = line.slice(idx + 2).trim();
      expected = exp || null;
    } else if (line.includes("\t")) {
      const idx = line.indexOf("\t");
      query = line.slice(0, idx).trim();
      const exp = line.slice(idx + 1).trim();
      expected = exp || null;
    }
    if (!query) continue;
    cases.push({ query, expected_answer: expected });
    if (cases.length >= MAX_COMPARE_CASES) break;
  }
  return cases;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatCostUsd(
  cost: number | null | undefined,
  source?: string | null
): string {
  if (source === "cache_hit") return "$0.0000 (cache hit)";
  if (source === "local_no_api_charge") return "$0.0000 (local endpoint)";
  if (source === "bypassed") return "$0.0000 (bypassed)";
  if (cost === null || cost === undefined || !Number.isFinite(cost)) {
    return "Unavailable";
  }
  if (source === "partial") return `~$${cost.toFixed(4)} (partial)`;
  if (source === "mixed") return `~$${cost.toFixed(4)} (mixed)`;
  if (source === "estimated") return `~$${cost.toFixed(4)} (est.)`;
  return `$${cost.toFixed(4)}`;
}

export interface DecisionNarrative {
  headline: string;
  winningReasons: string[];
  caveats: string[];
  attributions: string[];
}

export function deriveDecisionNarrative(comparison: ComparisonDetail): DecisionNarrative {
  const s = comparison.summary;
  if (!s) {
    return {
      headline: `Comparison status: ${comparison.status}. Waiting for completed summary.`,
      winningReasons: [],
      caveats: [],
      attributions: [],
    };
  }

  const aq = s.answer_quality;
  const op = s.operational_metrics;
  const detV = s.verdicts?.deterministic;
  const judgeV = s.verdicts?.llm_judge;
  const rec = s.recommendation;
  const winnerName =
    s.winner === "a" ? comparison.name_a : s.winner === "b" ? comparison.name_b : "Inconclusive";
  const absDelta = Math.abs(aq.median_score_delta_b_minus_a).toFixed(1);

  let headline = "";
  if (s.winner === "inconclusive") {
    if (rec?.reason) {
      headline = rec.reason;
    } else if (detV?.reason) {
      headline = detV.reason;
    } else {
      headline = `Inconclusive overall (${aq.case_wins.b} B wins · ${aq.case_wins.a} A wins · ${aq.case_wins.inconclusive} ties/inconclusive; median delta ${absDelta} pts < ${aq.threshold_used} pt threshold or disqualified by constraints).`;
    }
  } else {
    headline = `${winnerName} led by +${absDelta} pts (${aq.case_wins.a} A · ${aq.case_wins.b} B · ${aq.case_wins.inconclusive} Inc) with ${s.confidence} confidence.`;
  }

  const winningReasons: string[] = [];
  if (detV) {
    winningReasons.push(`Deterministic quality verdict: ${detV.reason}`);
  }
  if (judgeV && judgeV.status !== "not_configured") {
    winningReasons.push(`LLM Judge quality verdict: ${judgeV.reason}`);
  }
  if (
    detV &&
    judgeV &&
    (detV.winner === "a" || detV.winner === "b") &&
    (judgeV.winner === "a" || judgeV.winner === "b")
  ) {
    winningReasons.push(
      detV.winner === judgeV.winner
        ? `Deterministic and LLM Judge agree on Side ${detV.winner.toUpperCase()}.`
        : `Disagreement: Deterministic picked Side ${detV.winner.toUpperCase()}, LLM Judge picked Side ${judgeV.winner.toUpperCase()}.`
    );
  }
  if (aq.mean_judge_overall_a != null && aq.mean_judge_overall_b != null) {
    winningReasons.push(
      `Blind semantic judge mean: ${comparison.name_a} ${aq.mean_judge_overall_a} vs ${comparison.name_b} ${aq.mean_judge_overall_b}.`
    );
  }
  if (aq.mean_context_lexical_a != null && aq.mean_context_lexical_b != null) {
    winningReasons.push(
      `Context lexical overlap mean: A ${aq.mean_context_lexical_a}% vs B ${aq.mean_context_lexical_b}%.`
    );
  }
  if (aq.mean_reference_match_a != null && aq.mean_reference_match_b != null) {
    winningReasons.push(
      `Expected reference match mean: A ${aq.mean_reference_match_a}% vs B ${aq.mean_reference_match_b}%.`
    );
  }
  const trialRelNote =
    op.total_trials_a != null && op.total_trials_b != null
      ? `Trials finished: A ${op.total_trials_a - (op.failed_trials_a ?? 0)}/${op.total_trials_a} vs B ${op.total_trials_b - (op.failed_trials_b ?? 0)}/${op.total_trials_b}`
      : `Execution reliability (per-case): A ${Math.round(op.success_rate_a * 100)}% vs B ${Math.round(op.success_rate_b * 100)}%`;
  winningReasons.push(
    `${trialRelNote} | Median wall (finished): A ${formatDurationMs(op.median_wall_ms_a)} vs B ${formatDurationMs(op.median_wall_ms_b)}.`
  );

  // Exclude ambiguous alignments from automated attribution summary
  const ambiguousIds = new Set(
    (comparison.alignment?.components ?? [])
      .filter((c) => c.ambiguous || !c.eligible_for_attribution)
      .flatMap((c) => [c.node_a_id, c.node_b_id])
      .filter((id): id is string => Boolean(id))
  );

  const caseIndexMap = new Map<string, number>();
  for (const c of comparison.cases ?? []) {
    caseIndexMap.set(c.id, c.case_index + 1);
  }

  const attributions: string[] = [];
  for (const sw of comparison.swaps ?? []) {
    if (sw.status !== "finished" || !sw.attribution) continue;
    const nodeRef = sw.operation.source_node_id || sw.operation.target_node_id || "component";
    if (ambiguousIds.has(nodeRef)) continue;
    const dScore = sw.attribution.delta_indicator_composite;
    const dMs = sw.attribution.delta_wall_ms;
    const signScore = dScore != null && dScore > 0 ? `+${dScore}` : `${dScore ?? "—"}`;
    const msStr = dMs != null ? `${dMs > 0 ? "+" : ""}${Math.round(dMs)} ms` : "—";
    const caseNum = caseIndexMap.get(sw.case_id);
    const casePrefix = caseNum ? `On Case #${caseNum}, ` : "";
    attributions.push(
      `${casePrefix}${sw.operation.kind}(${nodeRef}) on Side ${sw.base_side.toUpperCase()}: ${signScore} indicator pts (${msStr}).`
    );
  }

  return {
    headline,
    winningReasons,
    caveats: aq.limitations ?? [],
    attributions,
  };
}
