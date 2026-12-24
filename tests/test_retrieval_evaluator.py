"""Comprehensive tests for Cross-Chunker Judgment Contract & RetrievalEvaluator."""

from __future__ import annotations

import copy

import pytest
from pydantic import ValidationError

from engine.comparison_evaluators import (
    MISSING_JUDGMENTS_REASON,
    EvaluatorInput,
    RelevanceJudgment,
    build_shared_eval_context,
)
from engine.retrieval_evaluator import (
    RetrievalEvaluator,
    match_chunks_against_judgments,
    two_pointer_span_overlap,
)


def _metric_map(results):
    return {m.metric_id: m for m in results}


def test_different_chunk_boundaries_match_identical_evidence_fairly():
    asset = "a1b2c3d4e5f60718"
    judgments = [
        RelevanceJudgment(asset_id=asset, source_spans=[[500, 900]], grade=3),
    ]
    # Workflow A: 500-char chunk fully inside [500, 900) -> 100% recall
    chunks_a = [
        {
            "id": "chunk_a_500",
            "asset_id": asset,
            "text": "alpha beta evidence text",
            "metadata": {"source_spans": [[500, 900]]},
        }
    ]
    # Workflow B: 1000-char chunk spanning [200, 1200) -> contains [500, 900) completely
    chunks_b = [
        {
            "id": "chunk_b_1000",
            "asset_id": asset,
            "text": "prefix alpha beta evidence text suffix",
            "metadata": {"source_spans": [[200, 1200]]},
        }
    ]
    ev = RetrievalEvaluator()
    ma = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(query="q", relevant_items=judgments, retrieved_chunks=chunks_a, k=5)
            )
        )
    )
    mb = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(query="q", relevant_items=judgments, retrieved_chunks=chunks_b, k=5)
            )
        )
    )

    assert ma["retrieval.recall_at_k"].value == 1.0
    assert mb["retrieval.recall_at_k"].value == 1.0
    assert ma["retrieval.precision_at_k"].value == 1.0
    assert mb["retrieval.precision_at_k"].value == 1.0
    assert ma["retrieval.mrr_at_k"].value == 1.0
    assert mb["retrieval.mrr_at_k"].value == 1.0
    assert ma["retrieval.recall_at_k"].fairness_level == "span_verified"
    assert mb["retrieval.recall_at_k"].fairness_level == "span_verified"
    assert ma["retrieval.recall_at_k"].level == "evidence"
    assert ma["retrieval.precision_at_k"].level == "chunk"


def test_multiple_overlapping_chunks_do_not_inflate_recall_mrr_or_ndcg():
    asset = "asset00000000001"
    judgments = [
        RelevanceJudgment(asset_id=asset, source_spans=[[100, 500]], grade=3),
        RelevanceJudgment(asset_id=asset, source_spans=[[2000, 2400]], grade=2),
    ]
    # Three chunks all overlapping the SAME [100, 500) span (judgment #0); judgment #1 is missed!
    chunks = [
        {"id": "c1", "asset_id": asset, "text": "one", "metadata": {"source_spans": [[100, 480]]}},
        {"id": "c2", "asset_id": asset, "text": "two", "metadata": {"source_spans": [[110, 490]]}},
        {
            "id": "c3",
            "asset_id": asset,
            "text": "three",
            "metadata": {"source_spans": [[120, 500]]},
        },
    ]
    ev = RetrievalEvaluator()
    res = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(query="q", relevant_items=judgments, retrieved_chunks=chunks, k=3)
            )
        )
    )

    # Only 1 of 2 judgments covered -> Recall MUST be 0.5 (never inflated to 1.0 or 1.5!)
    assert res["retrieval.recall_at_k"].value == 0.5
    # Duplicate/redundant overlapping hits MUST NOT inflate NDCG above 1 judgment's gain / IDCG
    assert res["retrieval.ndcg_at_k"].value < 1.0
    assert res["retrieval.hit_rate_at_k"].value == 1.0
    assert res["retrieval.mrr_at_k"].value == 1.0
    assert res["retrieval.duplicate_rate"].value > 0.0


def test_partial_source_span_overlap_threshold_and_two_pointer():
    ov, inter = two_pointer_span_overlap(((0, 100), (200, 300)), ((50, 250),))
    assert ov == 100
    assert inter == ((50, 100), (200, 250))

    asset = "asset00000000002"
    judgments = [RelevanceJudgment(asset_id=asset, source_spans=[[0, 1000]], grade=2)]
    # 10% overlap -> below 0.30 threshold -> miss
    low = [
        {
            "id": "lo",
            "asset_id": asset,
            "text": "tiny",
            "metadata": {"source_spans": [[900, 1500]]},
        }
    ]
    # 35% overlap -> above 0.30 threshold -> hit
    high = [
        {
            "id": "hi",
            "asset_id": asset,
            "text": "enough",
            "metadata": {"source_spans": [[650, 1200]]},
        }
    ]
    ev = RetrievalEvaluator()
    ml = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(query="q", relevant_items=judgments, retrieved_chunks=low, k=5)
            )
        )
    )
    mh = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(query="q", relevant_items=judgments, retrieved_chunks=high, k=5)
            )
        )
    )
    assert ml["retrieval.recall_at_k"].value == 0.0
    assert mh["retrieval.recall_at_k"].value == 1.0
    assert mh["retrieval.span_coverage_ratio"].value == pytest.approx(0.35, abs=0.01)


def test_invalid_relevance_judgments_and_missing_chunk_locations():
    with pytest.raises(ValidationError):
        RelevanceJudgment()  # missing both asset_id and chunk_id
    with pytest.raises(ValidationError):
        RelevanceJudgment(asset_id="a1", source_spans=[[50, 50]])  # empty/inverted
    with pytest.raises(ValidationError):
        RelevanceJudgment(asset_id="a1", source_spans=[[100, 200], [150, 300]])  # overlapping
    with pytest.raises(ValidationError):
        RelevanceJudgment(asset_id="a1", source_spans=[[0, 10]], page=0)  # page must be 1-based
    with pytest.raises(ValidationError):
        RelevanceJudgment(asset_id="a1", start_ms=500, end_ms=400)

    # Chunk missing location when judgment requires source_spans -> unverifiable warning, no guess
    judgments = [RelevanceJudgment(asset_id="a1", source_spans=[[0, 100]], grade=2)]
    chunks = [{"id": "c_noloc", "asset_id": "a1", "text": "no spans"}]
    ev = RetrievalEvaluator()
    m = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(query="q", relevant_items=judgments, retrieved_chunks=chunks, k=5)
            )
        )
    )
    assert m["retrieval.recall_at_k"].value == 0.0
    assert any("unverifiable_location" in w for w in m["retrieval.recall_at_k"].warnings)


def test_graded_ndcg_distinguishes_ranking_quality():
    asset = "asset00000000003"
    judgments = [
        RelevanceJudgment(asset_id=asset, source_spans=[[0, 100]], grade=3),
        RelevanceJudgment(asset_id=asset, source_spans=[[200, 300]], grade=1),
        RelevanceJudgment(asset_id=asset, source_spans=[[400, 500]], grade=0),  # irrelevant!
    ]
    ideal_chunks = [
        {"id": "best", "asset_id": asset, "text": "g3", "metadata": {"source_spans": [[0, 100]]}},
        {"id": "ok", "asset_id": asset, "text": "g1", "metadata": {"source_spans": [[200, 300]]}},
    ]
    reversed_chunks = list(reversed(ideal_chunks))
    ev = RetrievalEvaluator()
    m_ideal = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(
                    query="q", relevant_items=judgments, retrieved_chunks=ideal_chunks, k=2
                )
            )
        )
    )
    m_rev = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(
                    query="q", relevant_items=judgments, retrieved_chunks=reversed_chunks, k=2
                )
            )
        )
    )
    assert m_ideal["retrieval.ndcg_at_k"].value == 1.0
    assert m_rev["retrieval.ndcg_at_k"].value < m_ideal["retrieval.ndcg_at_k"].value


def test_missing_judgments_report_unavailable_and_diagnostics_still_compute():
    chunks = [
        {"id": "d1", "asset_id": "a1", "text": "duplicate passage text"},
        {"id": "d2", "asset_id": "a1", "text": "duplicate passage text"},
        {"id": "u1", "asset_id": "a2", "text": "unique passage text"},
    ]
    ev = RetrievalEvaluator()
    m = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(query="q", relevant_items=[], retrieved_chunks=chunks, k=5)
            )
        )
    )
    for mid in (
        "retrieval.precision_at_k",
        "retrieval.recall_at_k",
        "retrieval.mrr_at_k",
        "retrieval.ndcg_at_k",
        "retrieval.hit_rate_at_k",
        "retrieval.coverage",
    ):
        assert m[mid].status == "unavailable"
        assert m[mid].value is None
        assert m[mid].missing_reason == MISSING_JUDGMENTS_REASON
    # Independent diagnostics STILL compute honestly
    assert m["retrieval.chunk_count"].value == 3
    assert m["retrieval.chunk_count"].status == "ok"
    assert m["retrieval.duplicate_rate"].value == pytest.approx(1 / 3, abs=0.01)


def test_multiple_assets_and_asset_only_warning_and_non_mutation():
    judgments = [
        RelevanceJudgment(asset_id="asset_A", grade=2),
        RelevanceJudgment(asset_id="asset_B", grade=2),
    ]
    chunks = [
        {"id": "x1", "asset_id": "asset_A", "text": "from A", "metadata": {"extra": [1, 2]}},
    ]
    before = copy.deepcopy(chunks)
    ctx = build_shared_eval_context(
        EvaluatorInput(query="q", relevant_items=judgments, retrieved_chunks=chunks, k=5)
    )
    ev = RetrievalEvaluator()
    m = _metric_map(ev.evaluate(ctx))
    assert m["retrieval.coverage"].value == 0.5
    assert m["retrieval.coverage"].fairness_level == "asset_only"
    assert any("asset_id_only_match" in w for w in m["retrieval.coverage"].warnings)
    # Non-mutation guarantee
    assert chunks == before
    # Direct match helper sanity check
    res = match_chunks_against_judgments(ctx.retrieved, judgments, k=5)
    assert res["matched_judgment_count"] == 1


def test_source_coordinates_take_precedence_over_chunk_id():
    # Judgment specifies BOTH asset_id+source_spans ([0, 100)) AND a misleading chunk_id!
    judgments = [
        RelevanceJudgment(
            asset_id="asset_prec",
            chunk_id="c_wrong",
            source_spans=[[0, 100]],
            grade=3,
        )
    ]
    chunks = [
        # Wrong span [500, 600) even though chunk_id matches c_wrong -> MUST NOT MATCH!
        {
            "id": "c_wrong",
            "asset_id": "asset_prec",
            "text": "wrong span",
            "metadata": {"source_spans": [[500, 600]]},
        },
        # Correct span [0, 100) even though chunk_id differs -> MUST MATCH via span_overlap!
        {
            "id": "c_right",
            "asset_id": "asset_prec",
            "text": "right span",
            "metadata": {"source_spans": [[0, 100]]},
        },
    ]
    ev = RetrievalEvaluator()
    m = _metric_map(
        ev.evaluate(
            build_shared_eval_context(
                EvaluatorInput(query="q", relevant_items=judgments, retrieved_chunks=chunks, k=2)
            )
        )
    )
    assert m["retrieval.recall_at_k"].value == 1.0
    assert (
        m["retrieval.mrr_at_k"].value == 0.5
    )  # matched rank #2 (c_right), NOT rank #1 (c_wrong)!
    assert m["retrieval.recall_at_k"].fairness_level == "span_verified"
    assert (
        m["retrieval.recall_at_k"].evidence["precedence_policy"] == "source_coords_over_chunk_id"
    )
