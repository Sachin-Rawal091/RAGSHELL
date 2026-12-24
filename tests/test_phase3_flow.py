"""End-to-end integration test for Phase 3: Inspector & Advanced Retrieval.

Done When Criteria:
"See why an answer was bad and swap in a better technique"
"""

from pathlib import Path
from unittest.mock import patch

import pytest

from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.registry import NodeRegistry
from engine.store import RunStore
from nodes import register_core_nodes
from nodes.vector_store import LanceDBStore


@pytest.fixture
def phase3_env(tmp_path: Path):
    store = RunStore(tmp_path / "p3_store.db")
    registry = NodeRegistry()
    register_core_nodes(registry)

    db_dir = str(tmp_path / "lancedb_p3")
    store.save_authorized_path(db_dir, kind="directory")
    table_name = "policy_docs"

    # Pre-index domain documents in LanceDB
    lancedb = LanceDBStore(uri=db_dir, table_name=table_name)
    rows = [
        {
            "id": "c1_general",
            "text": "General customer service guidelines and office opening hours for inquiries.",
            "vector": [0.8, 0.2, 0.1, 0.0],  # vector that aligns generally
            "asset_id": "policy_doc",
            "metadata": "{'page': 1}",
        },
        {
            "id": "c2_clause4",
            "text": (
                "Cancellation and refund policy clause 4: full refund granted strictly within "
                "30 days of purchase upon receipt of order ID."
            ),
            "vector": [0.4, 0.3, 0.2, 0.8],  # specific clause vector
            "asset_id": "policy_doc",
            "metadata": "{'page': 2}",
        },
    ]

    import asyncio

    asyncio.run(lancedb.upsert(rows))

    store.save_index_record(
        collection_name=table_name,
        embedder_model="ollama/nomic-embed-text",
        dimension=4,
        chunker_hash="hash_p3",
        status="fresh",
        chunk_count=2,
        prefix_scheme="nomic_search_v1",
    )

    return {
        "store": store,
        "registry": registry,
        "db_dir": db_dir,
        "table_name": table_name,
    }


@pytest.mark.asyncio
async def test_phase3_see_why_answer_was_bad_and_swap_technique(phase3_env):
    store: RunStore = phase3_env["store"]
    registry: NodeRegistry = phase3_env["registry"]
    db_dir = phase3_env["db_dir"]
    table_name = phase3_env["table_name"]

    user_query = "What is the refund policy clause 4 condition?"

    # =========================================================================
    # Step 1: Baseline Naive Dense Retrieval (Suboptimal answer)
    # =========================================================================
    baseline_graph = GraphDefinition(
        id="baseline_naive_flow",
        name="Baseline Naive Flow",
        nodes=[
            GraphNode(id="q", type="query_input", config={}),
            GraphNode(
                id="emb",
                type="litellm_embedder",
                config={"model": "ollama/nomic-embed-text", "dimension": 4},
            ),
            GraphNode(
                id="ret",
                type="vector_retriever",
                config={"uri": db_dir, "table_name": table_name, "top_k": 1},
            ),
            GraphNode(
                id="prompt",
                type="prompt_template",
                config={"template": "Context:\n{context}\n\nQuestion: {query}"},
            ),
            GraphNode(
                id="llm",
                type="litellm_llm",
                config={"model": "ollama/llama3.1", "temperature": 0.0},
            ),
            GraphNode(id="out", type="output", config={}),
        ],
        edges=[
            GraphEdge(
                source_node="q", source_port="query", target_node="emb", target_port="query"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="prompt", target_port="query"
            ),
            GraphEdge(
                source_node="emb",
                source_port="embeddings",
                target_node="ret",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="ret",
                source_port="context",
                target_node="prompt",
                target_port="context",
            ),
            GraphEdge(
                source_node="prompt",
                source_port="messages",
                target_node="llm",
                target_port="messages",
            ),
            GraphEdge(
                source_node="llm", source_port="answer", target_node="out", target_port="answer"
            ),
        ],
    )

    # Mock query embedder returning vector closest to c1_general
    class MockEmbed:
        data = [{"embedding": [0.85, 0.22, 0.11, 0.0]}]

    async def mock_aembedding(**kwargs):
        return MockEmbed()

    async def mock_llm_baseline(**kwargs):
        class MockChunk:
            def __init__(self, text):
                self.choices = [
                    type("Choice", (), {"delta": type("Delta", (), {"content": text})()})()
                ]

        async def _gen():
            yield MockChunk(
                "I can only provide general opening hours from the support guidelines."
            )

        return _gen()

    with (
        patch("litellm.aembedding", side_effect=mock_aembedding),
        patch("litellm.acompletion", side_effect=mock_llm_baseline),
    ):
        executor_base = Executor(graph=baseline_graph, registry=registry, store=store)
        res_base = await executor_base.acompile_and_run({"query": user_query})

    # --- Inspector: Inspect why the answer was bad ---
    # Retrieve NODE_RUN records from store
    node_runs = store.get_node_runs(executor_base.run_id)
    ret_run = next(nr for nr in node_runs if nr["node_id"] == "ret")
    ret_output = ret_run["outputs"]
    if isinstance(ret_output, str):
        import json

        ret_output = json.loads(ret_output)
    ret_context = ret_output.get("context", [])

    # The dense retriever returned c1_general (wrong passage!)
    assert len(ret_context) == 1
    assert ret_context[0]["id"] == "c1_general"
    assert "clause 4" not in ret_context[0]["text"]
    assert "general opening hours" in res_base.get("out__answer", "")

    # =========================================================================
    # Step 2: User Swaps in Better Technique (Hybrid BM25 + Reranker)
    # =========================================================================
    improved_graph = GraphDefinition(
        id="improved_hybrid_rerank_flow",
        name="Improved Hybrid Rerank Flow",
        nodes=[
            GraphNode(id="q", type="query_input", config={}),
            GraphNode(
                id="emb",
                type="litellm_embedder",
                config={"model": "ollama/nomic-embed-text", "dimension": 4},
            ),
            GraphNode(
                id="dense_ret",
                type="vector_retriever",
                config={"uri": db_dir, "table_name": table_name, "top_k": 2},
            ),
            GraphNode(
                id="bm25_ret",
                type="bm25_retriever",
                config={"top_k": 2},
            ),
            GraphNode(
                id="hybrid",
                type="hybrid_retriever",
                config={"top_k": 2, "rrf_k": 60, "dense_weight": 0.4, "sparse_weight": 0.6},
            ),
            GraphNode(
                id="rerank",
                type="reranker",
                config={"top_k": 1, "boost_exact_matches": True},
            ),
            GraphNode(
                id="prompt",
                type="prompt_template",
                config={"template": "Context:\n{context}\n\nQuestion: {query}"},
            ),
            GraphNode(
                id="llm",
                type="litellm_llm",
                config={"model": "ollama/llama3.1", "temperature": 0.0},
            ),
            GraphNode(id="out", type="output", config={}),
        ],
        edges=[
            GraphEdge(
                source_node="q", source_port="query", target_node="emb", target_port="query"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="bm25_ret", target_port="query"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="rerank", target_port="query"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="prompt", target_port="query"
            ),
            GraphEdge(
                source_node="emb",
                source_port="embeddings",
                target_node="dense_ret",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="dense_ret",
                source_port="context",
                target_node="bm25_ret",
                target_port="candidates",
            ),
            GraphEdge(
                source_node="dense_ret",
                source_port="context",
                target_node="hybrid",
                target_port="dense_context",
            ),
            GraphEdge(
                source_node="bm25_ret",
                source_port="context",
                target_node="hybrid",
                target_port="sparse_context",
            ),
            GraphEdge(
                source_node="hybrid",
                source_port="context",
                target_node="rerank",
                target_port="context",
            ),
            GraphEdge(
                source_node="rerank",
                source_port="context",
                target_node="prompt",
                target_port="context",
            ),
            GraphEdge(
                source_node="prompt",
                source_port="messages",
                target_node="llm",
                target_port="messages",
            ),
            GraphEdge(
                source_node="llm", source_port="answer", target_node="out", target_port="answer"
            ),
        ],
    )

    async def mock_llm_improved(**kwargs):
        class MockChunk:
            def __init__(self, text):
                self.choices = [
                    type("Choice", (), {"delta": type("Delta", (), {"content": text})()})()
                ]

        async def _gen():
            yield MockChunk(
                "According to clause 4, full refund is granted strictly within "
                "30 days of purchase."
            )

        return _gen()

    with (
        patch("litellm.aembedding", side_effect=mock_aembedding),
        patch("litellm.acompletion", side_effect=mock_llm_improved),
    ):
        executor_improved = Executor(graph=improved_graph, registry=registry, store=store)
        res_improved = await executor_improved.acompile_and_run({"query": user_query})

    # --- Inspector: Inspect the improved trace ---
    improved_node_runs = store.get_node_runs(executor_improved.run_id)
    rerank_run = next(nr for nr in improved_node_runs if nr["node_id"] == "rerank")
    rerank_output = rerank_run["outputs"]
    if isinstance(rerank_output, str):
        import json

        rerank_output = json.loads(rerank_output)
    final_context = rerank_output.get("context", [])

    # Verify that the swapped technique promoted the exact clause chunk!
    assert len(final_context) == 1
    assert final_context[0]["id"] == "c2_clause4"
    assert "clause 4" in final_context[0]["text"]
    assert "full refund is granted strictly within 30 days" in res_improved.get("out__answer", "")
