"""End-to-End integration test for Phase 1 Done When criteria:
Run Query -> Embed -> Vector store -> Retriever -> Prompt -> LLM -> Output.
"""

from __future__ import annotations

import tempfile
from unittest.mock import AsyncMock, patch

import pytest

from engine.events import RunEvent, RunEventType
from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.registry import NodeRegistry
from engine.store import RunStore
from nodes import register_core_nodes
from nodes.vector_store import LanceDBStore


@pytest.mark.asyncio
async def test_phase1_end_to_end_flow():
    with tempfile.TemporaryDirectory() as tmp_dir:
        # 1. Pre-seed local LanceDB vector store with documents
        lancedb_dir = f"{tmp_dir}/lancedb"
        store = LanceDBStore(uri=lancedb_dir, table_name="knowledge")
        await store.upsert(
            [
                {
                    "id": "doc1",
                    "vector": [0.2, 0.4, 0.6],
                    "text": "Ragshell is an n8n-style local-first desktop shell for RAG.",
                    "asset_id": "h1",
                    "modality": "text",
                },
                {
                    "id": "doc2",
                    "vector": [0.8, 0.9, 0.1],
                    "text": "Unrelated documentation snippet.",
                    "asset_id": "h2",
                    "modality": "text",
                },
            ]
        )

        # 2. Define the Phase 1 Graph:
        # Query -> Embed -> Retriever -> Prompt -> LLM -> Output
        graph = GraphDefinition(
            id="phase1-e2e-rag",
            name="Phase 1 End-to-End RAG",
            nodes=[
                GraphNode(id="q", type="query_input", config={}),
                GraphNode(
                    id="emb",
                    type="litellm_embedder",
                    config={"model": "ollama/nomic-embed-text", "dimension": 3},
                ),
                GraphNode(
                    id="ret",
                    type="vector_retriever",
                    config={"uri": lancedb_dir, "table_name": "knowledge", "top_k": 1},
                ),
                GraphNode(
                    id="prompt",
                    type="prompt_template",
                    config={
                        "system_prompt": "Answer using this context:\n{context}",
                        "user_template": "Query: {query}",
                    },
                ),
                GraphNode(
                    id="llm",
                    type="litellm_llm",
                    config={"model": "ollama/llama3.1:8b", "temperature": 0.0, "streaming": True},
                ),
                GraphNode(id="out", type="output", config={}),
            ],
            edges=[
                GraphEdge(
                    source_node="q",
                    source_port="query",
                    target_node="emb",
                    target_port="query",
                ),
                GraphEdge(
                    source_node="emb",
                    source_port="embeddings",
                    target_node="ret",
                    target_port="embeddings",
                ),
                GraphEdge(
                    source_node="q",
                    source_port="query",
                    target_node="prompt",
                    target_port="query",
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
                    source_node="llm",
                    source_port="answer",
                    target_node="out",
                    target_port="answer",
                ),
            ],
        )

        # 3. Setup registry with production core nodes
        registry = NodeRegistry()
        register_core_nodes(registry)
        run_store = RunStore(":memory:")

        # 4. Mock LiteLLM calls for embedding and completion
        mock_emb_resp = AsyncMock()
        mock_emb_resp.data = [{"embedding": [0.2, 0.4, 0.6]}]

        async def fake_stream():
            for token in ["Ragshell ", "is ", "a visual ", "RAG builder."]:
                mock_chunk = AsyncMock()
                mock_chunk.choices = [AsyncMock(delta=AsyncMock(content=token))]
                yield mock_chunk

        events: list[RunEvent] = []

        with (
            patch("litellm.aembedding", new_callable=AsyncMock, return_value=mock_emb_resp),
            patch("litellm.acompletion", return_value=fake_stream()),
        ):
            executor = Executor(graph, registry, run_store, default_lancedb_uri=lancedb_dir)
            result = await executor.acompile_and_run(
                inputs={"query": "What is Ragshell?"},
                emit=events.append,
            )

            # Assert final answer reached out__answer
            assert "out__answer" in result
            assert result["out__answer"] == "Ragshell is a visual RAG builder."

            # Assert streaming tokens emitted
            token_events = [e for e in events if e.type == RunEventType.TOKEN]
            assert len(token_events) == 4
            assert "".join(e.data for e in token_events) == "Ragshell is a visual RAG builder."

            # Assert all 6 nodes executed and wrote traces to SQLite RunStore
            run_id = executor.run_id
            assert run_id is not None
            node_runs = run_store.get_node_runs(run_id)
            executed_nodes = {nr["node_id"] for nr in node_runs}
            assert executed_nodes == {"q", "emb", "ret", "prompt", "llm", "out"}
