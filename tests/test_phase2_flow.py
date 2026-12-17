"""End-to-end integration test for Phase 2: Ingestion & Workers.

Done When Criteria:
"Ingest a PDF folder, query it, and get a clear error on a model mismatch"
"""

from pathlib import Path
from unittest.mock import patch

import pytest

from engine.contracts import FingerprintMismatchError
from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.registry import NodeRegistry
from engine.store import RunStore
from nodes import register_core_nodes


def make_sample_pdf(text: str) -> bytes:
    lines = [
        b"%PDF-1.4",
        b"1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj",
        b"2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj",
        b"3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Contents 4 0 R /Resources <</Font <</F1 5 0 R>>>>>> endobj",
        f"4 0 obj <</Length {len(text) + 34}>> stream".encode(),
        b"BT /F1 12 Tf 72 712 Td (" + text.encode() + b") Tj ET",
        b"endstream",
        b"endobj",
        b"5 0 obj <</Type /Font /Subtype /Type1 /BaseFont /Helvetica>> endobj",
        b"xref",
        b"0 6",
        b"0000000000 65535 f",
        b"0000000009 00000 n",
        b"0000000054 00000 n",
        b"0000000115 00000 n",
        b"0000000227 00000 n",
        b"0000000344 00000 n",
        b"trailer <</Size 6 /Root 1 0 R>>",
        b"startxref",
        b"409",
        b"%%EOF",
    ]
    return b"\n".join(lines)


@pytest.fixture
def test_env(tmp_path: Path):
    # Setup PDF folder
    pdf_dir = tmp_path / "pdf_data"
    pdf_dir.mkdir()
    pdf_file = pdf_dir / "architecture.pdf"
    content = "Ragshell is a local-first visual RAG builder with LanceDB embedded storage."
    pdf_file.write_bytes(make_sample_pdf(content))

    # Setup database and store
    db_path = tmp_path / "store.db"
    store = RunStore(db_path)
    store.save_authorized_path(str(tmp_path), kind="directory")

    registry = NodeRegistry()
    register_core_nodes(registry)

    lancedb_dir = str(tmp_path / "lancedb_data")

    return {
        "pdf_dir": str(pdf_dir),
        "lancedb_dir": lancedb_dir,
        "store": store,
        "registry": registry,
    }


@pytest.mark.asyncio
async def test_phase2_pdf_ingest_query_and_mismatch(test_env):
    pdf_dir = test_env["pdf_dir"]
    lancedb_dir = test_env["lancedb_dir"]
    store: RunStore = test_env["store"]
    registry: NodeRegistry = test_env["registry"]
    table_name = "pdf_collection"

    # =========================================================================
    # Step 1: Ingestion Graph (Folder Loader -> Chunker -> Embedder -> LanceDB)
    # =========================================================================
    ingest_graph = GraphDefinition(
        id="pdf_ingestion_graph",
        name="PDF Ingestion Flow",
        nodes=[
            GraphNode(
                id="loader",
                type="folder_loader",
                config={"folder_path": pdf_dir, "include_extensions": [".pdf"]},
            ),
            GraphNode(
                id="chunker",
                type="recursive_chunker",
                config={"chunk_size": 200, "chunk_overlap": 20},
            ),
            GraphNode(
                id="embedder",
                type="litellm_embedder",
                config={
                    "model": "ollama/nomic-embed-text",
                    "dimension": 4,
                },
            ),
            GraphNode(
                id="store",
                type="lancedb_store",
                config={"uri": lancedb_dir, "table_name": table_name},
            ),
        ],
        edges=[
            GraphEdge(
                source_node="loader",
                source_port="documents",
                target_node="chunker",
                target_port="documents",
            ),
            GraphEdge(
                source_node="chunker",
                source_port="chunks",
                target_node="embedder",
                target_port="chunks",
            ),
            GraphEdge(
                source_node="chunker",
                source_port="chunks",
                target_node="store",
                target_port="chunks",
            ),
            GraphEdge(
                source_node="embedder",
                source_port="embeddings",
                target_node="store",
                target_port="embeddings",
            ),
        ],
    )

    # Mock LiteLLM aembedding for ingestion
    class MockEmbedResponse:
        def __init__(self, n: int, dim: int = 4):
            self.data = [{"embedding": [0.12 * (i + 1)] * dim} for i in range(n)]

    async def mock_aembedding(**kwargs):
        inputs = kwargs.get("input", [""])
        return MockEmbedResponse(len(inputs), dim=4)

    with patch("litellm.aembedding", side_effect=mock_aembedding):
        executor_ingest = Executor(graph=ingest_graph, registry=registry, store=store)
        ingest_res = await executor_ingest.acompile_and_run({})
        assert ingest_res is not None

    # Verify index record was registered in SQLite
    index_rec = store.get_index_record(table_name)
    assert index_rec is not None
    assert index_rec["embedder_model"] == "ollama/nomic-embed-text"
    assert index_rec["dimension"] == 4
    assert index_rec["status"] == "fresh"
    assert index_rec["chunk_count"] >= 1

    # =========================================================================
    # Step 2: Query Graph (Query -> Embed -> Retriever -> Prompt -> LLM -> Output)
    # Matching model: nomic-embed-text, dim 4
    # =========================================================================
    query_graph = GraphDefinition(
        id="pdf_query_graph",
        name="PDF Query Flow",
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
                config={"uri": lancedb_dir, "table_name": table_name, "top_k": 2},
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

    async def mock_llm_stream(**kwargs):
        class MockChunk:
            def __init__(self, text):
                self.choices = [
                    type("Choice", (), {"delta": type("Delta", (), {"content": text})()})()
                ]

        async def _gen():
            yield MockChunk("Ragshell with LanceDB ")
            yield MockChunk("is local-first.")

        return _gen()

    with (
        patch("litellm.aembedding", side_effect=mock_aembedding),
        patch("litellm.acompletion", side_effect=mock_llm_stream),
    ):
        executor_query = Executor(graph=query_graph, registry=registry, store=store)
        query_res = await executor_query.acompile_and_run({"query": "What is Ragshell?"})

        assert query_res is not None
        assert "Ragshell with LanceDB is local-first." in query_res.get("out__answer", "")

    # =========================================================================
    # Step 3: Query with Mismatched Embedder Model (Hard Rule 7 & D10)
    # Changing model to openai/text-embedding-3-small must BLOCK THE RUN!
    # =========================================================================
    mismatched_query_graph = GraphDefinition(
        id="pdf_mismatched_query_graph",
        name="Mismatched Model Flow",
        nodes=[
            GraphNode(id="q", type="query_input", config={}),
            GraphNode(
                id="emb",
                type="litellm_embedder",
                config={"model": "openai/text-embedding-3-small", "dimension": 4},
            ),
            GraphNode(
                id="ret",
                type="vector_retriever",
                config={"uri": lancedb_dir, "table_name": table_name, "top_k": 2},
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

    with patch("litellm.aembedding", side_effect=mock_aembedding):
        executor_mismatch = Executor(graph=mismatched_query_graph, registry=registry, store=store)
        with pytest.raises(FingerprintMismatchError) as exc_info:
            await executor_mismatch.acompile_and_run({"query": "What is Ragshell?"})

        error_message = str(exc_info.value)
        assert "Embedding model mismatch" in error_message
        assert "ollama/nomic-embed-text" in error_message
        assert "openai/text-embedding-3-small" in error_message
