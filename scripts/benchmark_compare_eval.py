"""Baseline & regression benchmark harness for Ragshell comparison evaluators.

Usage:
    uv run python scripts/benchmark_compare_eval.py
"""

from __future__ import annotations

import cProfile
import io
import pstats
import time
import tracemalloc

from engine.comparison_evaluators import (
    AnswerQualityEvaluator,
    EvaluatorInput,
    OperationalEvaluator,
    RelevanceJudgment,
    build_shared_eval_context,
)
from engine.comparison_telemetry import compute_critical_path_ms


def _build_synthetic_inputs(
    n_cases: int = 25, n_chunks: int = 20, n_judgments: int = 10
) -> list[EvaluatorInput]:
    inputs: list[EvaluatorInput] = []
    for c in range(n_cases):
        asset_id = f"asset_{c % 5:04d}abcdef"
        chunks = [
            {
                "id": f"c_{c}_{i}",
                "asset_id": asset_id if i % 2 == 0 else f"asset_{(c + 1) % 5:04d}abcdef",
                "text": (
                    f"Passage {i} for case {c} describing hybrid retrieval, reranking, "
                    "vector similarity search, and BM25 lexical fusion with RRF scoring."
                ),
                "metadata": {
                    "asset_id": asset_id if i % 2 == 0 else f"asset_{(c + 1) % 5:04d}abcdef",
                    "source_spans": [[i * 500, i * 500 + 480]],
                    "page": (i // 3) + 1,
                },
                "score": round(max(0.05, 1.0 - i * 0.04), 3),
            }
            for i in range(n_chunks)
        ]
        judgments = [
            RelevanceJudgment(
                asset_id=asset_id,
                source_spans=[[j * 500 + 20, j * 500 + 420]],
                page=(j // 3) + 1,
                grade=(j % 3) + 1,
            )
            for j in range(n_judgments)
        ]
        inputs.append(
            EvaluatorInput(
                case_index=c,
                query=f"How does hybrid retrieval improve case {c}?",
                expected_answer=(
                    "Hybrid retrieval combines dense vectors and BM25 using RRF fusion."
                ),
                relevant_items=judgments,
                answer=(
                    "Hybrid retrieval fuses dense vector search and BM25 using RRF "
                    "for better recall."
                ),
                retrieved_chunks=chunks,
                context_chunks=chunks[:8],
                telemetry={
                    "wall_ms": 140.0 + c,
                    "critical_path_ms": 110.0,
                    "actual_cost_usd": 0.001,
                    "total_tokens": 350,
                    "cache_hits": 0,
                },
                k=10,
            )
        )
    return inputs


def run_benchmark() -> None:
    inputs = _build_synthetic_inputs()
    evaluators: list = [AnswerQualityEvaluator(), OperationalEvaluator()]
    try:
        from engine.retrieval_evaluator import RetrievalEvaluator

        evaluators.append(RetrievalEvaluator())
    except ImportError:
        pass
    try:
        from engine.context_evaluator import ContextEvaluator

        evaluators.append(ContextEvaluator())
    except ImportError:
        pass
    try:
        from engine.reliability_evaluator import ReliabilityEvaluator

        evaluators.append(ReliabilityEvaluator())
    except ImportError:
        pass

    dag = {"edges": [{"source_node": f"n{i}", "target_node": f"n{i + 1}"} for i in range(50)]}
    node_runs = [{"node_id": f"n{i}", "duration_ms": 2.5} for i in range(51)]

    tracemalloc.start()
    pr = cProfile.Profile()
    t0 = time.perf_counter()
    pr.enable()

    token_cache: dict = {}
    metric_count = 0
    for inp in inputs:
        ctx = build_shared_eval_context(inp, token_cache=token_cache)
        for ev in evaluators:
            metric_count += len(ev.evaluate(ctx))
    cp_ms = compute_critical_path_ms(dag, node_runs)

    pr.disable()
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    print(
        f"Evaluated {len(inputs)} cases x {len(evaluators)} evaluators "
        f"({metric_count} metrics) in {elapsed_ms:.2f} ms | "
        f"peak={peak / 1024:.1f} KiB | cp={cp_ms:.1f} ms"
    )
    buf = io.StringIO()
    pstats.Stats(pr, stream=buf).sort_stats("tottime").print_stats(12)
    print(buf.getvalue())


if __name__ == "__main__":
    run_benchmark()
