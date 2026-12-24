"""Cross-chunker Retrieval Quality Evaluator (Dimension C).

Implements the approved Cross-Chunker Judgment Contract:
  - Canonical source identity via `asset_id` + 0-based end-exclusive spans / page / ms.
  - `chunk_id` is treated strictly as an optional chunker-dependent compatibility ref.
  - Exact two-pointer sorted span overlap in O(S_r + S_g), O(1) `asset_id` bucketing.
  - Anti-inflation guarantees: duplicate/overlapping chunks never inflate Recall, MRR, or NDCG;
    each positive judgment receives credit at most once; span-union coverage caps at 1.0.
  - Explicit `level` (`chunk` vs `evidence`) and `fairness_level` metadata on every metric.
  - Never mutates inputs; LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

from engine.comparison_evaluators import (
    MISSING_JUDGMENTS_REASON,
    CaseEvalContext,
    FairnessLevel,
    MetricResult,
    NormalizedChunk,
    RelevanceJudgment,
    normalize_span_list,
)

RETRIEVAL_EVAL_VERSION = "ret-v1.1"
PRECEDENCE_POLICY = "source_coords_over_chunk_id"
DEFAULT_SPAN_RECALL_THRESHOLD = 0.30
DEFAULT_TIME_RECALL_THRESHOLD = 0.30
DUP_SPAN_CONTAINMENT_THRESHOLD = 0.90
NEW_EVIDENCE_GAIN_THRESHOLD = 0.10


def span_total_length(spans: tuple[tuple[int, int], ...]) -> int:
    """Return total character length covered by strictly sorted, non-overlapping spans."""
    return sum(e - s for s, e in spans)


def two_pointer_span_overlap(
    spans_a: tuple[tuple[int, int], ...],
    spans_b: tuple[tuple[int, int], ...],
) -> tuple[int, tuple[tuple[int, int], ...]]:
    """Compute exact intersection length and merged intersection intervals in O(|A| + |B|)."""
    i = 0
    j = 0
    overlap_chars = 0
    intersections: list[tuple[int, int]] = []
    len_a = len(spans_a)
    len_b = len(spans_b)
    while i < len_a and j < len_b:
        sa, ea = spans_a[i]
        sb, eb = spans_b[j]
        lo = sa if sa > sb else sb
        hi = ea if ea < eb else eb
        if lo < hi:
            overlap_chars += hi - lo
            intersections.append((lo, hi))
        if ea < eb:
            i += 1
        else:
            j += 1
    return overlap_chars, tuple(intersections)


def merge_span_intervals(spans: list[tuple[int, int]]) -> tuple[tuple[int, int], ...]:
    """Return sorted, non-overlapping union of `(start, end)` intervals."""
    if not spans:
        return ()
    ordered = sorted(spans)
    merged: list[tuple[int, int]] = [ordered[0]]
    for s, e in ordered[1:]:
        ps, pe = merged[-1]
        if s <= pe:
            if e > pe:
                merged[-1] = (ps, e)
        else:
            merged.append((s, e))
    return tuple(merged)


@dataclass(frozen=True, slots=True)
class IndexedJudgment:
    idx: int
    raw: RelevanceJudgment
    spans: tuple[tuple[int, int], ...] | None
    span_len: int
    time_len: int


@dataclass(slots=True)
class ChunkMatchResult:
    """Deterministic match outcome for a single retrieved chunk."""

    rank: int
    matched_judgment_idx: int | None
    grade: int
    match_basis: str | None  # "chunk_id"|"span_overlap"|"time_overlap"|"page"|"asset_id"
    overlap_chars: int
    overlap_spans: tuple[tuple[int, int], ...]
    is_duplicate: bool
    duplicate_of_rank: int | None
    unverifiable_location: bool
    contributed_new_evidence: bool


def _has_positive_location(j: RelevanceJudgment) -> bool:
    return bool(
        j.source_spans or j.page is not None or (j.start_ms is not None and j.end_ms is not None)
    )


def _match_chunk_to_judgment(
    chunk: NormalizedChunk,
    judgment: IndexedJudgment,
    span_threshold: float,
) -> tuple[str | None, int, tuple[tuple[int, int], ...], bool]:
    """Return `(match_basis, overlap_chars, overlap_spans, unverifiable_location)`.

    Strict precedence (consistent with the Cross-Chunker Judgment Contract):
      1. When ANY source coordinate (`source_spans`, `start_ms`/`end_ms`, `page`) is present,
         match exclusively by `asset_id` + coordinates (`span_overlap` > `time_overlap` > `page`).
         `chunk_id` is ignored so chunker-dependent IDs can never override canonical coordinates.
      2. Only when NO source coordinate is provided:
         - `asset_id`-only fallback (explicitly flagged non-span-verified).
         - `chunk_id`-only compatibility fallback (explicitly flagged `chunk_id_only`).
    """
    j = judgment.raw
    has_coords = _has_positive_location(j)

    if not has_coords:
        if j.chunk_id and not j.asset_id:
            if chunk.chunk_id and chunk.chunk_id == j.chunk_id:
                return "chunk_id", 0, (), False
            return None, 0, (), False
        if j.asset_id and chunk.asset_id and chunk.asset_id == j.asset_id:
            return "asset_id", 0, (), False
        # Optional chunk_id compatibility fallback ONLY if neither side could match by asset_id
        if j.chunk_id and chunk.chunk_id and chunk.chunk_id == j.chunk_id:
            return "chunk_id", 0, (), False
        return None, 0, (), False

    if not j.asset_id or not chunk.asset_id or chunk.asset_id != j.asset_id:
        return None, 0, (), False

    # Rule 2: character source_spans overlap (page-local for PDFs when judgment specifies page)
    if judgment.spans is not None:
        if j.page is not None and chunk.page is not None and chunk.page != j.page:
            return None, 0, (), False
        if chunk.source_spans is None:
            return None, 0, (), True
        overlap, inter = two_pointer_span_overlap(chunk.source_spans, judgment.spans)
        if overlap <= 0:
            return None, 0, (), False
        chunk_len = span_total_length(chunk.source_spans)
        recall_frac = overlap / judgment.span_len if judgment.span_len > 0 else 0.0
        denom = chunk_len + judgment.span_len - overlap
        iou = overlap / denom if denom > 0 else 0.0
        if recall_frac >= span_threshold or iou >= span_threshold:
            return "span_overlap", overlap, inter, False
        return None, 0, (), False

    # Rule 3: media timestamp overlap [start_ms, end_ms)
    if j.start_ms is not None and j.end_ms is not None:
        if chunk.start_ms is None or chunk.end_ms is None:
            return None, 0, (), True
        lo = max(chunk.start_ms, j.start_ms)
        hi = min(chunk.end_ms, j.end_ms)
        if lo >= hi:
            return None, 0, (), False
        ov = hi - lo
        chunk_ms = chunk.end_ms - chunk.start_ms
        rec_frac = ov / judgment.time_len if judgment.time_len > 0 else 0.0
        denom = chunk_ms + judgment.time_len - ov
        iou = ov / denom if denom > 0 else 0.0
        if rec_frac >= DEFAULT_TIME_RECALL_THRESHOLD or iou >= DEFAULT_TIME_RECALL_THRESHOLD:
            return "time_overlap", ov, (), False
        return None, 0, (), False

    # Rule 4: exact 1-indexed page match
    if j.page is not None:
        if chunk.page is None:
            return None, 0, (), True
        if chunk.page == j.page:
            return "page", 0, (), False
        return None, 0, (), False

    # Rule 5: asset_id-only document fallback (explicitly flagged non-span-verified)
    return "asset_id", 0, (), False


def _detect_duplicates(chunks: list[NormalizedChunk]) -> list[tuple[bool, int | None]]:
    """Detect exact ID, normalized `blake2b` text hash, or >=0.90 span containment duplicates."""
    seen_ids: dict[str, int] = {}
    seen_hashes: dict[bytes, int] = {}
    seen_spans_by_asset: dict[str, list[tuple[int, int | None, tuple[tuple[int, int], ...]]]] = {}
    flags: list[tuple[bool, int | None]] = []

    for ch in chunks:
        dup_of: int | None = None
        if ch.chunk_id and ch.chunk_id in seen_ids:
            dup_of = seen_ids[ch.chunk_id]
        elif ch.text and ch.text_hash in seen_hashes:
            dup_of = seen_hashes[ch.text_hash]
        elif ch.asset_id and ch.source_spans:
            ch_len = span_total_length(ch.source_spans)
            if ch_len > 0:
                for prev_rank, prev_page, prev_spans in seen_spans_by_asset.get(ch.asset_id, ()):
                    if ch.page is not None and prev_page is not None and ch.page != prev_page:
                        continue
                    ov, _ = two_pointer_span_overlap(ch.source_spans, prev_spans)
                    prev_len = span_total_length(prev_spans)
                    if ov / min(ch_len, prev_len) >= DUP_SPAN_CONTAINMENT_THRESHOLD:
                        dup_of = prev_rank
                        break

        if dup_of is not None:
            flags.append((True, dup_of))
        else:
            flags.append((False, None))
            if ch.chunk_id:
                seen_ids[ch.chunk_id] = ch.rank
            if ch.text:
                seen_hashes[ch.text_hash] = ch.rank
            if ch.asset_id and ch.source_spans:
                seen_spans_by_asset.setdefault(ch.asset_id, []).append(
                    (ch.rank, ch.page, ch.source_spans)
                )
    return flags


def _derive_fairness_level(judgments: list[IndexedJudgment]) -> tuple[FairnessLevel, list[str]]:
    if not judgments:
        return "unavailable", []
    has_span = any(j.spans is not None for j in judgments)
    has_time = any(j.raw.start_ms is not None for j in judgments)
    has_page = any(j.raw.page is not None and j.spans is None for j in judgments)
    has_asset = any(
        j.raw.asset_id and j.spans is None and j.raw.page is None and j.raw.start_ms is None
        for j in judgments
    )
    has_chunk_only = any(j.raw.chunk_id and not j.raw.asset_id for j in judgments)

    warnings: list[str] = []
    if has_chunk_only:
        warnings.append("chunk_id_only_match_not_cross_chunker_fair")
        return "chunk_id_only", warnings
    if has_asset:
        warnings.append("asset_id_only_match_cannot_guarantee_cross_chunker_fairness")
        return "asset_only", warnings
    if has_span:
        return "span_verified", warnings
    if has_time:
        return "time_verified", warnings
    if has_page:
        return "page_verified", warnings
    return "asset_only", warnings


def match_chunks_against_judgments(
    chunks: list[NormalizedChunk],
    relevant_items: list[RelevanceJudgment],
    *,
    k: int,
    span_threshold: float = DEFAULT_SPAN_RECALL_THRESHOLD,
) -> dict[str, Any]:
    """Deterministically align top-K chunks against canonical relevance judgments.

    Returns both chunk-level and evidence-level statistics with anti-inflation guarantees.
    """
    top_k = chunks[:k]
    dup_flags = _detect_duplicates(top_k)

    pos_indexed: list[IndexedJudgment] = []
    by_asset: dict[str, list[IndexedJudgment]] = {}
    by_chunk_id: dict[str, list[IndexedJudgment]] = {}
    for idx, j in enumerate(relevant_items):
        if j.grade <= 0:
            continue
        spans = normalize_span_list(j.source_spans) if j.source_spans else None
        slen = span_total_length(spans) if spans else 0
        tlen = (j.end_ms - j.start_ms) if (j.start_ms is not None and j.end_ms is not None) else 0
        ij = IndexedJudgment(idx=idx, raw=j, spans=spans, span_len=slen, time_len=tlen)
        pos_indexed.append(ij)
        if j.asset_id:
            by_asset.setdefault(j.asset_id, []).append(ij)
        # Index by chunk_id ONLY for coordinate-less judgments so chunk_id never creates
        # spurious candidates or overrides canonical source coordinates.
        if j.chunk_id and not _has_positive_location(j):
            by_chunk_id.setdefault(j.chunk_id, []).append(ij)

    fairness_level, fairness_warnings = _derive_fairness_level(pos_indexed)
    matched_judgments: set[int] = set()
    covered_spans_by_j: dict[int, list[tuple[int, int]]] = {}
    matched_assets: set[str] = set()
    chunk_matches: list[ChunkMatchResult] = []
    unverifiable_count = 0

    for rank_idx, ch in enumerate(top_k):
        is_dup, dup_of = dup_flags[rank_idx]
        # Candidate judgments strictly via O(1) bucket lookup
        candidates_map: dict[int, IndexedJudgment] = {}
        if ch.asset_id and ch.asset_id in by_asset:
            for cand in by_asset[ch.asset_id]:
                candidates_map[cand.idx] = cand
        if ch.chunk_id and ch.chunk_id in by_chunk_id:
            for cand in by_chunk_id[ch.chunk_id]:
                candidates_map[cand.idx] = cand

        best_cand: IndexedJudgment | None = None
        best_basis: str | None = None
        best_ov = -1
        best_inter: tuple[tuple[int, int], ...] = ()
        saw_unverifiable = False

        for cand in sorted(candidates_map.values(), key=lambda x: x.idx):
            basis, ov, inter, unv = _match_chunk_to_judgment(ch, cand, span_threshold)
            if unv:
                saw_unverifiable = True
            if basis is None:
                continue
            # Tie-break: highest grade -> highest overlap -> lowest judgment index
            if (
                best_cand is None
                or cand.raw.grade > best_cand.raw.grade
                or (cand.raw.grade == best_cand.raw.grade and ov > best_ov)
            ):
                best_cand = cand
                best_basis = basis
                best_ov = ov
                best_inter = inter

        if saw_unverifiable and best_cand is None:
            unverifiable_count += 1

        new_ev = False
        if best_cand is not None:
            if best_cand.raw.asset_id:
                matched_assets.add(best_cand.raw.asset_id)
            if best_cand.idx not in matched_judgments:
                new_ev = True
                matched_judgments.add(best_cand.idx)
            elif best_cand.spans is not None and best_inter and not is_dup:
                prev_union = merge_span_intervals(covered_spans_by_j.get(best_cand.idx, []))
                prev_len = span_total_length(prev_union)
                next_union = merge_span_intervals(list(prev_union) + list(best_inter))
                added = span_total_length(next_union) - prev_len
                if (
                    best_cand.span_len > 0
                    and (added / best_cand.span_len) >= NEW_EVIDENCE_GAIN_THRESHOLD
                ):
                    new_ev = True
            if best_inter:
                covered_spans_by_j.setdefault(best_cand.idx, []).extend(best_inter)

        chunk_matches.append(
            ChunkMatchResult(
                rank=rank_idx,
                matched_judgment_idx=best_cand.idx if best_cand else None,
                grade=best_cand.raw.grade if best_cand else 0,
                match_basis=best_basis,
                overlap_chars=max(0, best_ov),
                overlap_spans=best_inter,
                is_duplicate=is_dup,
                duplicate_of_rank=dup_of,
                unverifiable_location=saw_unverifiable and best_cand is None,
                contributed_new_evidence=new_ev,
            )
        )

    # Anti-inflation metric computation
    n_ret = len(top_k)
    n_pos = len(pos_indexed)
    target_assets = {j.raw.asset_id for j in pos_indexed if j.raw.asset_id}
    dup_count = sum(1 for m in chunk_matches if m.is_duplicate)
    duplicate_rate = (dup_count / n_ret) if n_ret > 0 else 0.0

    # Chunk-level Precision@K: only non-duplicate chunks contributing relevant evidence count
    distinct_rel_chunks = sum(
        1 for m in chunk_matches if m.contributed_new_evidence and not m.is_duplicate
    )
    precision_at_k = (distinct_rel_chunks / n_ret) if (n_ret > 0 and n_pos > 0) else None

    # Evidence-level Recall@K: each unique judgment credited at most once
    recall_at_k = (len(matched_judgments) / n_pos) if n_pos > 0 else None

    # True span-union evidence coverage ratio across span-annotated judgments
    span_judgments = [j for j in pos_indexed if j.spans is not None and j.span_len > 0]
    if span_judgments:
        total_j_chars = sum(j.span_len for j in span_judgments)
        covered_j_chars = sum(
            span_total_length(merge_span_intervals(covered_spans_by_j.get(j.idx, [])))
            for j in span_judgments
        )
        span_coverage = min(1.0, covered_j_chars / total_j_chars) if total_j_chars > 0 else 0.0
    else:
        span_coverage = None

    # Asset coverage
    coverage = (len(matched_assets) / len(target_assets)) if target_assets else recall_at_k

    # MRR@K & Hit Rate@K (first positive non-duplicate chunk)
    first_rel_rank = next(
        (
            m.rank + 1
            for m in chunk_matches
            if m.matched_judgment_idx is not None and not m.is_duplicate
        ),
        None,
    )
    mrr_at_k = (
        (1.0 / first_rel_rank)
        if (first_rel_rank is not None and n_pos > 0)
        else (0.0 if n_pos > 0 else None)
    )
    hit_rate_at_k = (1.0 if first_rel_rank is not None else 0.0) if n_pos > 0 else None

    # Anti-inflation NDCG@K: award graded gain ONLY once per unique matched judgment
    dcg = 0.0
    credited_ndcg_j: set[int] = set()
    for m in chunk_matches:
        if (
            m.matched_judgment_idx is not None
            and not m.is_duplicate
            and m.matched_judgment_idx not in credited_ndcg_j
        ):
            credited_ndcg_j.add(m.matched_judgment_idx)
            gain = (2**m.grade) - 1
            dcg += gain / math.log2(m.rank + 2)
    ideal_grades = sorted((j.raw.grade for j in pos_indexed), reverse=True)[:k]
    idcg = sum(((2**g) - 1) / math.log2(idx + 2) for idx, g in enumerate(ideal_grades))
    ndcg_at_k = min(1.0, dcg / idcg) if idcg > 0 else (None if n_pos == 0 else 0.0)

    return {
        "k_requested": k,
        "k_effective": n_ret,
        "n_positive_judgments": n_pos,
        "duplicate_count": dup_count,
        "duplicate_rate": round(duplicate_rate, 4),
        "precision_at_k": round(precision_at_k, 4) if precision_at_k is not None else None,
        "recall_at_k": round(recall_at_k, 4) if recall_at_k is not None else None,
        "span_coverage_ratio": round(span_coverage, 4) if span_coverage is not None else None,
        "coverage": round(coverage, 4) if coverage is not None else None,
        "mrr_at_k": round(mrr_at_k, 4) if mrr_at_k is not None else None,
        "ndcg_at_k": round(ndcg_at_k, 4) if ndcg_at_k is not None else None,
        "hit_rate_at_k": round(hit_rate_at_k, 4) if hit_rate_at_k is not None else None,
        "fairness_level": fairness_level,
        "fairness_warnings": fairness_warnings,
        "unverifiable_location_count": unverifiable_count,
        "matches": chunk_matches,
        "matched_judgment_count": len(matched_judgments),
        "distinct_relevant_chunks": distinct_rel_chunks,
    }


class RetrievalEvaluator:
    """Dimension C evaluator implementing the Cross-Chunker Judgment Contract."""

    evaluator_id = "retrieval"
    version = RETRIEVAL_EVAL_VERSION
    dimension = "retrieval"

    def evaluate(self, ctx: CaseEvalContext) -> list[MetricResult]:
        inp = ctx.inp
        res = match_chunks_against_judgments(
            ctx.retrieved,
            inp.relevant_items,
            k=inp.k,
            span_threshold=inp.span_recall_threshold,
        )
        base_ev: dict[str, Any] = {
            "coord_semantics": "0based_end_exclusive",
            "precedence_policy": PRECEDENCE_POLICY,
            "k_requested": res["k_requested"],
            "k_effective": res["k_effective"],
            "span_recall_threshold": inp.span_recall_threshold,
        }
        base_warnings: list[str] = list(res["fairness_warnings"])
        if res["k_effective"] < res["k_requested"] and res["k_effective"] > 0:
            base_warnings.append("fewer_than_k_retrieved")
        if res["unverifiable_location_count"] > 0:
            base_warnings.append(f"unverifiable_location:{res['unverifiable_location_count']}")

        out: list[MetricResult] = [
            # Chunk-independent diagnostics (ALWAYS computed honestly)
            MetricResult(
                metric_id="retrieval.chunk_count",
                version=self.version,
                level="chunk",
                fairness_level="not_required",
                value=len(ctx.retrieved),
                unit="count",
                status="ok",
                inputs_available=["retrieved_chunks"],
                evidence=base_ev,
            ),
            MetricResult(
                metric_id="retrieval.duplicate_rate",
                version=self.version,
                level="chunk",
                fairness_level="not_required",
                value=res["duplicate_rate"],
                unit="ratio",
                status="ok" if res["k_effective"] > 0 else "unavailable",
                inputs_available=["retrieved_chunks"],
                missing_reason=None if res["k_effective"] > 0 else "No retrieved chunks.",
                evidence={**base_ev, "duplicate_count": res["duplicate_count"]},
            ),
        ]

        has_pos = res["n_positive_judgments"] > 0
        fairness: FairnessLevel = res["fairness_level"]
        rel_specs: list[tuple[str, str, str]] = [
            ("retrieval.precision_at_k", "precision_at_k", "chunk"),
            ("retrieval.recall_at_k", "recall_at_k", "evidence"),
            ("retrieval.mrr_at_k", "mrr_at_k", "evidence"),
            ("retrieval.ndcg_at_k", "ndcg_at_k", "evidence"),
            ("retrieval.hit_rate_at_k", "hit_rate_at_k", "evidence"),
            ("retrieval.coverage", "coverage", "evidence"),
        ]
        if res["span_coverage_ratio"] is not None:
            rel_specs.append(("retrieval.span_coverage_ratio", "span_coverage_ratio", "evidence"))

        for metric_id, key, level in rel_specs:
            val = res[key]
            if not has_pos or val is None:
                out.append(
                    MetricResult(
                        metric_id=metric_id,
                        version=self.version,
                        level=level,  # type: ignore[arg-type]
                        fairness_level="unavailable",
                        value=None,
                        unit="ratio",
                        status="unavailable",
                        inputs_available=["retrieved_chunks"],
                        missing_reason=MISSING_JUDGMENTS_REASON,
                        evidence=base_ev,
                    )
                )
            else:
                out.append(
                    MetricResult(
                        metric_id=metric_id,
                        version=self.version,
                        level=level,  # type: ignore[arg-type]
                        fairness_level=fairness,
                        value=val,
                        unit="ratio",
                        status="ok",
                        inputs_available=["retrieved_chunks", "relevant_items"],
                        evidence={
                            **base_ev,
                            "n_positive_judgments": res["n_positive_judgments"],
                            "matched_judgment_count": res["matched_judgment_count"],
                            "distinct_relevant_chunks": res["distinct_relevant_chunks"],
                        },
                        warnings=base_warnings,
                    )
                )
        return out
