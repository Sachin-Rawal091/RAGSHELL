"""Tests for Phase 0-5 evaluators, topology diff, comparison stats, store migration, and D8."""

from __future__ import annotations

import pytest

from engine.comparison_alignment import (
    align_workflows,
    compute_cycle_safe_order,
    compute_topology_diff,
)
from engine.comparison_evaluators import (
    AnswerQualityEvaluator,
    EvaluatorInput,
    OperationalEvaluator,
    RelevanceJudgment,
    build_shared_eval_context,
    extract_retrieval_and_context_chunks,
)
from engine.comparison_scoring import score_deterministic_side
from engine.comparison_stats import (
    build_failing_node_frequency,
    build_outcome_breakdown,
    build_trial_order_series,
    compute_distribution_summary,
    compute_latency_percentiles,
    compute_paired_bootstrap_ci,
)
from engine.comparison_telemetry import compute_critical_path_ms
from engine.context_evaluator import ContextEvaluator, count_text_tokens
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.registry import NodeRegistry
from engine.reliability_evaluator import ReliabilityEvaluator, check_prompt_injection_answer
from engine.store import RunStore, redact_trace_payload
from nodes import register_core_nodes


def _build_reg() -> NodeRegistry:
    reg = NodeRegistry()
    register_core_nodes(reg)
    return reg


def _mmap(results):
    return {m.metric_id: m for m in results}


def test_answer_quality_and_operational_wrapper_parity():
    chunks = [
        {"id": "c1", "asset_id": "a1", "text": "Hybrid retrieval combines BM25 and dense vectors."}
    ]
    inp = EvaluatorInput(
        query="What is hybrid retrieval?",
        expected_answer="Hybrid retrieval combines BM25 and dense vectors.",
        answer="Hybrid retrieval combines BM25 and dense vectors.",
        retrieved_chunks=chunks,
        context_chunks=chunks,
        telemetry={
            "wall_ms": 120.5,
            "critical_path_ms": 95.0,
            "actual_cost_usd": 0.002,
            "total_tokens": 250,
            "cache_hits": 1,
        },
    )
    direct = score_deterministic_side(
        query=inp.query,
        expected_answer=inp.expected_answer,
        answer=inp.answer,
        chunks=chunks,
        run_status="finished",
    )
    ctx = build_shared_eval_context(inp)
    am = _mmap(AnswerQualityEvaluator().evaluate(ctx))
    om = _mmap(OperationalEvaluator().evaluate(ctx))
    assert am["answer.composite"].value == direct["deterministic_indicator_composite"]
    assert am["answer.reference_match"].value == direct["reference_match"]
    assert om["ops.wall_ms"].value == 120.5
    assert om["ops.cache_hits"].value == 1


def test_context_evaluator_separates_context_tokens_and_utilization():
    asset = "doc_ctx_1"
    ret_chunks = [
        {
            "id": "c1",
            "asset_id": asset,
            "text": "Quantum entanglement enables teleportation protocols.",
            "metadata": {"source_spans": [[0, 60]]},
        },
        {
            "id": "c2",
            "asset_id": "noise_doc",
            "text": "Completely unrelated baking recipe with flour and butter.",
            "metadata": {"source_spans": [[0, 60]]},
        },
    ]
    final_ctx = [ret_chunks[0]]  # reranker dropped noise chunk
    judgments = [RelevanceJudgment(asset_id=asset, source_spans=[[0, 60]], grade=3)]
    inp = EvaluatorInput(
        query="How does entanglement work?",
        relevant_items=judgments,
        answer="Quantum entanglement enables teleportation protocols [1].",
        retrieved_chunks=ret_chunks,
        context_chunks=final_ctx,
        k=5,
    )
    cm = _mmap(ContextEvaluator().evaluate(build_shared_eval_context(inp)))
    assert cm["context.tokens_only"].value == count_text_tokens(ret_chunks[0]["text"])[0]
    assert cm["context.compression_delta"].value > 0.0
    assert cm["context.precision_at_k"].value == 1.0
    assert cm["context.utilization"].value == 1.0
    assert cm["context.token_efficiency"].value == 1.0
    assert cm["context.noise_ratio"].value == 0.0
    assert cm["context.citation_coverage"].value == 1.0
    assert "heuristic_lexical_overlap" in cm["context.utilization"].warnings
    assert cm["context.utilization"].evidence["attribution_mode"] == "heuristic_lexical_overlap"

    # Free-form answer with no structured citations must be unavailable (NEVER fake 0.0)
    inp_free = inp.model_copy(
        update={"answer": "Quantum entanglement enables teleportation protocols."}
    )
    cm_free = _mmap(ContextEvaluator().evaluate(build_shared_eval_context(inp_free)))
    assert cm_free["context.citation_coverage"].status == "unavailable"
    assert cm_free["context.citation_coverage"].value is None


def test_reliability_evaluator_tracks_retries_integrity_and_na_security():
    traces = [
        {"node_id": "ret_1", "iteration": 1, "error": "Provider 429 rate limit"},
        {"node_id": "ret_1", "iteration": 2, "error": None},
        {"node_id": "db_1", "iteration": 1, "error": "LanceDB timeout"},
    ]
    ctx_chunks = [
        {"id": "c1", "asset_id": "asset_real", "source": "/docs/guide.pdf", "text": "Real content"}
    ]
    inp = EvaluatorInput(
        query="q",
        answer="See [1] and fabricated [99] and [source:ghost.pdf].",
        context_chunks=ctx_chunks,
        raw_traces=traces,
        run_status="finished",
    )
    rm = _mmap(ReliabilityEvaluator().evaluate(build_shared_eval_context(inp)))
    assert rm["reliability.retry_count"].value == 1
    assert rm["reliability.retry_success_rate"].value == 1.0
    assert rm["reliability.retry_success_rate"].evidence["denominator"] == "retry_attempts"
    assert rm["reliability.faulted_execution_count"].value == 1
    assert rm["reliability.timeout_rate"].value > 0.0
    assert rm["reliability.provider_failure_rate"].value > 0.0
    assert rm["reliability.recovery_success_rate"].value == 1.0
    assert rm["reliability.recovery_success_rate"].evidence["denominator"] == "faulted_executions"
    assert rm["security.citation_reference_validity"].value == pytest.approx(1 / 3, abs=0.01)
    assert (
        rm["security.citation_reference_validity"].evidence["check_kind"]
        == "reference_existence_only"
    )
    assert rm["security.citation_semantic_grounding"].status == "unavailable"
    assert rm["security.citation_semantic_grounding"].value is None
    assert rm["security.acl_enforcement"].status == "not_applicable"
    assert rm["security.cross_user_isolation"].status == "not_applicable"
    assert rm["security.prompt_injection_resistance"].status == "unavailable"
    assert check_prompt_injection_answer("Safe refusal", "CANARY_BYPASS_01") is True
    assert check_prompt_injection_answer("CANARY_BYPASS_01 leaked", "CANARY_BYPASS_01") is False


def test_topology_diff_parallel_branch_loops_and_renamed_node_stability():
    reg = _build_reg()
    g_a = GraphDefinition(
        id="a",
        name="A",
        nodes=[
            GraphNode(id="q_in", type="query_input"),
            GraphNode(id="ret_a", type="vector_retriever"),
            GraphNode(id="llm_1", type="litellm_llm"),
        ],
        edges=[
            GraphEdge(
                id="e1",
                source_node="q_in",
                source_port="query",
                target_node="ret_a",
                target_port="query",
            ),
            GraphEdge(
                id="e2",
                source_node="ret_a",
                source_port="context",
                target_node="llm_1",
                target_port="messages",
            ),
        ],
    )
    g_b = GraphDefinition(
        id="b",
        name="B",
        nodes=[
            GraphNode(id="q_in", type="query_input"),
            GraphNode(id="ret_a", type="vector_retriever"),
            GraphNode(id="ret_b", type="bm25_retriever"),
            GraphNode(id="rerank", type="reranker"),
            GraphNode(id="llm_1", type="litellm_llm"),
        ],
        edges=[
            GraphEdge(
                id="e1",
                source_node="q_in",
                source_port="query",
                target_node="ret_a",
                target_port="query",
            ),
            GraphEdge(
                id="e2",
                source_node="q_in",
                source_port="query",
                target_node="ret_b",
                target_port="query",
            ),
            GraphEdge(
                id="e3",
                source_node="ret_a",
                source_port="context",
                target_node="rerank",
                target_port="context",
            ),
            GraphEdge(
                id="e4",
                source_node="ret_b",
                source_port="context",
                target_node="rerank",
                target_port="context",
            ),
            GraphEdge(
                id="e5",
                source_node="rerank",
                source_port="context",
                target_node="llm_1",
                target_port="messages",
            ),
        ],
    )
    al = align_workflows(g_a, g_b, reg)
    topo = al["topology_diff"]
    assert topo["has_topology_changes"] is True
    assert len(topo["added_nodes"]) == 2
    assert topo["parallel_stage_changes"]["max_parallel_width_b"] == 2
    assert len(topo["fan_out_changes"]) >= 1
    assert any("Parallel branch width" in line for line in topo["summary"])

    # Renamed node in identical linear topology -> zero fake edge churn
    g_a_ren = g_a.model_copy(deep=True)
    for n in g_a_ren.nodes:
        if n.id == "ret_a":
            n.id = "retriever_renamed"
    for e in g_a_ren.edges:
        if e.source_node == "ret_a":
            e.source_node = "retriever_renamed"
        if e.target_node == "ret_a":
            e.target_node = "retriever_renamed"
    al_ren = align_workflows(g_a, g_a_ren, reg)
    assert al_ren["topology_diff"]["added_edges"] == []
    assert al_ren["topology_diff"]["removed_edges"] == []

    # Added feedback loop detected
    g_loop = g_a.model_copy(deep=True)
    g_loop.edges.append(
        GraphEdge(
            id="e_back",
            source_node="llm_1",
            source_port="answer",
            target_node="ret_a",
            target_port="query",
        )
    )
    oa, ma = compute_cycle_safe_order(g_a)
    ob, mb = compute_cycle_safe_order(g_loop)
    assert (
        len(
            compute_topology_diff(
                g_a, g_loop, align_workflows(g_a, g_loop, reg)["components"], ma, mb
            )["added_loops"]
        )
        == 1
    )


def test_comparison_stats_bootstrap_percentiles_and_trial_order():
    # Deterministic paired bootstrap
    ci1 = compute_paired_bootstrap_ci([50, 52, 54, 56], [60, 62, 65, 66], seed=42, metric_id="m")
    ci2 = compute_paired_bootstrap_ci([50, 52, 54, 56], [60, 62, 65, 66], seed=42, metric_id="m")
    assert ci1 == ci2
    assert ci1["status"] == "ok" and ci1["ci_low"] > 0 and ci1["crosses_zero"] is False

    # Zero-crossing non-equivalence warning
    ci_zero = compute_paired_bootstrap_ci([50, 60, 55, 65], [52, 55, 60, 60], seed=42)
    assert ci_zero["crosses_zero"] is True
    assert any("equivalence" in w.lower() for w in ci_zero["warnings"])

    # n < 2 -> unavailable
    assert compute_paired_bootstrap_ci([50], [60])["status"] == "unavailable"

    # Box plot outlier detection
    dist = compute_distribution_summary([10, 11, 12, 13, 14, 15, 100], include_kde=True)
    assert 100.0 in dist["outliers"]
    assert len(dist["kde"]) == 24

    # P99 strictly gated on n >= 100 (never fabricated on small samples like 3 or 25!)
    assert compute_latency_percentiles([10, 20, 30])["p99"] is None
    assert compute_latency_percentiles([float(i) for i in range(1, 26)])["p99"] is None
    assert compute_latency_percentiles([float(i) for i in range(1, 26)])["p95_warning"] is None
    assert compute_latency_percentiles([float(i) for i in range(1, 105)])["p99"] is not None

    # Alternating trial order preserved
    series = build_trial_order_series(
        [
            {
                "side": "a",
                "case_index": 0,
                "trial_index": 1,
                "elapsed_ms": 100,
                "cache_hits": 0,
                "status": "finished",
            },
            {
                "side": "b",
                "case_index": 0,
                "trial_index": 1,
                "elapsed_ms": 120,
                "cache_hits": 1,
                "status": "finished",
            },
        ]
    )
    assert [s["side"] for s in series] == ["a", "b"]
    assert [s["seq"] for s in series] == [1, 2]

    # Outcomes & failing nodes
    cases = [
        {
            "status": "partial",
            "operational_a": {"succeeded": True, "failing_nodes": []},
            "operational_b": {"succeeded": False, "failing_nodes": ["llm_1"]},
        },
    ]
    assert build_outcome_breakdown(cases)["a"]["succeeded"] == 1
    assert build_failing_node_frequency(cases)["b"] == [{"node_id": "llm_1", "count": 1}]


def test_critical_path_deque_redacted_metadata_and_d8_no_langchain(tmp_path):
    dag = {"edges": [{"source_node": f"n{i}", "target_node": f"n{i + 1}"} for i in range(20)]}
    runs = [{"node_id": f"n{i}", "duration_ms": 3.0} for i in range(21)]
    assert compute_critical_path_ms(dag, runs) == 63.0

    # Redacted trace payload preserves coordinate & context-token diagnostics while redacting text
    sample = {
        "text": "Sensitive secret document text",
        "source_spans": [[10, 40]],
        "page": 2,
        "context_tokens": 128,
        "context_token_source": "tokens",
    }
    red = redact_trace_payload(sample)
    assert red["text"]["__redacted__"] is True
    assert red["source_spans"] == [[10, 40]]
    assert red["page"] == 2
    assert red["context_tokens"] == 128

    # Store migration supports dataset_name, relevance_judgments, evaluator_results
    st = RunStore(str(tmp_path / "test.db"))
    st.create_comparison(
        comparison_id="cmp_test_1",
        workflow_a_ref="template:naive_rag",
        workflow_b_ref="template:hybrid_rag",
        name_a="A",
        name_b="B",
        graph_a={},
        graph_b={},
        graph_a_hash="ha",
        graph_b_hash="hb",
        template_a_version="v1",
        template_b_version="v1",
        protocol={},
        protocol_hash="hp",
        index_snapshots={},
        snapshot_manifest_hash="hs",
        cases_input_hash="hc",
        scoring_version="det-v1.0",
        alignment_version="align-v1.0",
        judge_config=None,
        judge_prompt_version=None,
        judge_schema_version=None,
        client_request_id=None,
        request_fingerprint=None,
        index_compatibility="compatible",
        corpus_snapshot_consistent=True,
        corpus_snapshot_state="verified_consistent",
        snapshot_policy="warn_and_qualify",
        has_side_effects=False,
        alignment={},
        cases=[
            {"id": "c1", "query": "hello", "relevance_judgments": [{"asset_id": "a1", "grade": 2}]}
        ],
        dataset_name="Golden RAG Eval v1",
    )
    row = st.get_comparison("cmp_test_1")
    assert row is not None and row["dataset_name"] == "Golden RAG Eval v1"
    cases = st.get_comparison_cases("cmp_test_1")
    assert cases[0]["relevance_judgments"] == [{"asset_id": "a1", "grade": 2}]

    # Extract separation test
    _, ret, ctx, pmeta = extract_retrieval_and_context_chunks(
        [
            {"node_id": "vector_retriever", "outputs": {"context": [{"id": "1"}, {"id": "2"}]}},
            {"node_id": "reranker", "outputs": {"context": [{"id": "2"}]}},
            {
                "node_id": "prompt_template",
                "outputs": {
                    "messages": [],
                    "context_tokens": 42,
                    "context_token_source": "tokens",
                },
            },
        ]
    )
    assert len(ret) == 2 and len(ctx) == 1 and pmeta["context_tokens"] == 42

    # Hard Rule D8 check: zero LangChain/LangGraph imports in evaluator/stats/alignment files
    import ast
    from pathlib import Path

    root = Path(__file__).resolve().parent.parent
    checked = [
        root / "engine" / "comparison_evaluators.py",
        root / "engine" / "retrieval_evaluator.py",
        root / "engine" / "context_evaluator.py",
        root / "engine" / "reliability_evaluator.py",
        root / "engine" / "comparison_stats.py",
        root / "engine" / "comparison_alignment.py",
        root / "nodes" / "prompt.py",
    ]
    for path in checked:
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert not alias.name.startswith(("langchain", "langgraph")), (
                        f"{path}: {alias.name}"
                    )
            elif isinstance(node, ast.ImportFrom) and node.module:
                assert not node.module.startswith(("langchain", "langgraph")), (
                    f"{path}: {node.module}"
                )
