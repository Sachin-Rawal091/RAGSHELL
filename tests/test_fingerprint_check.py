"""Tests for Hard Rule 7 and Decision D10: Embedding Fingerprint Mismatch Check."""

from pathlib import Path

import pytest

from engine.contracts import FingerprintMismatchError
from engine.registry import RunContext
from engine.store import RunStore
from nodes.retriever import vector_retriever_run
from nodes.vector_store import lancedb_store_run


@pytest.fixture
def store(tmp_path: Path) -> RunStore:
    s = RunStore(tmp_path / "test_store.db")
    s.save_authorized_path(str(tmp_path), kind="directory")
    return s


class TestEmbeddingFingerprintGuard:
    @pytest.mark.asyncio
    async def test_ingestion_records_fingerprint(self, store: RunStore, tmp_path: Path):
        db_dir = str(tmp_path / "lancedb_fp")
        table_name = "test_fp_collection"
        ctx = RunContext(run_id="run-ingest", node_id="store-1", emit=lambda ev: None, store=store)

        chunks = [
            {
                "asset_id": "doc1",
                "text": "First chunk text",
                "metadata": {"chunk_id": "c1", "chunker_hash": "hash_123"},
            },
            {
                "asset_id": "doc1",
                "text": "Second chunk text",
                "metadata": {"chunk_id": "c2", "chunker_hash": "hash_123"},
            },
        ]
        embeddings_data = {
            "vectors": [[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]],
            "fingerprint": {
                "modality": "text",
                "embedder_model": "ollama/nomic-embed-text",
                "dimension": 3,
                "chunker_hash": "hash_123",
            },
        }

        # Run vector store in ingestion mode
        config = {"uri": db_dir, "table_name": table_name}
        await lancedb_store_run({"chunks": chunks, "embeddings": embeddings_data}, config, ctx)

        # Verify index record was written to SQLite
        record = store.get_index_record(table_name)
        assert record is not None
        assert record["embedder_model"] == "ollama/nomic-embed-text"
        assert record["dimension"] == 3
        assert record["chunker_hash"] == "hash_123"
        assert record["status"] == "fresh"
        assert record["chunk_count"] == 2

    @pytest.mark.asyncio
    async def test_matching_query_passes(self, store: RunStore, tmp_path: Path):
        db_dir = str(tmp_path / "lancedb_fp")
        table_name = "test_matching_coll"
        ctx = RunContext(run_id="run-query", node_id="ret-1", emit=lambda ev: None, store=store)

        # Ingest first
        store.save_index_record(
            collection_name=table_name,
            embedder_model="ollama/nomic-embed-text",
            dimension=3,
            chunker_hash="hash_123",
            status="fresh",
        )

        # Query with matching model and dimension
        query_embeddings = {
            "vectors": [[0.15, 0.25, 0.35]],
            "fingerprint": {
                "modality": "text",
                "embedder_model": "ollama/nomic-embed-text",
                "dimension": 3,
                "chunker_hash": "hash_123",
            },
        }

        config = {"uri": db_dir, "table_name": table_name, "top_k": 2}
        res = await vector_retriever_run({"embeddings": query_embeddings}, config, ctx)
        assert "context" in res

    @pytest.mark.asyncio
    async def test_model_mismatch_blocks_run(self, store: RunStore, tmp_path: Path):
        db_dir = str(tmp_path / "lancedb_fp")
        table_name = "test_mismatch_coll"
        ctx = RunContext(run_id="run-query", node_id="ret-1", emit=lambda ev: None, store=store)

        # Stored index was generated with nomic-embed-text
        store.save_index_record(
            collection_name=table_name,
            embedder_model="ollama/nomic-embed-text",
            dimension=768,
            chunker_hash="hash_123",
            status="fresh",
        )

        # Query uses text-embedding-3-small (different model name)
        query_embeddings = {
            "vectors": [[0.1] * 768],
            "fingerprint": {
                "modality": "text",
                "embedder_model": "openai/text-embedding-3-small",
                "dimension": 768,
                "chunker_hash": "hash_123",
            },
        }

        config = {"uri": db_dir, "table_name": table_name, "top_k": 2}

        # Hard Rule 7: must block with FingerprintMismatchError
        with pytest.raises(FingerprintMismatchError) as exc_info:
            await vector_retriever_run({"embeddings": query_embeddings}, config, ctx)

        assert "Embedding model mismatch" in str(exc_info.value)
        assert "ollama/nomic-embed-text" in str(exc_info.value)
        assert "openai/text-embedding-3-small" in str(exc_info.value)

    @pytest.mark.asyncio
    async def test_dimension_mismatch_blocks_run(self, store: RunStore, tmp_path: Path):
        db_dir = str(tmp_path / "lancedb_fp")
        table_name = "test_dim_mismatch"
        ctx = RunContext(run_id="run-query", node_id="ret-1", emit=lambda ev: None, store=store)

        store.save_index_record(
            collection_name=table_name,
            embedder_model="test-embedder",
            dimension=384,
            chunker_hash="hash_123",
            status="fresh",
        )

        # Query vector has dimension 768
        query_embeddings = {
            "vectors": [[0.1] * 768],
            "fingerprint": {
                "modality": "text",
                "embedder_model": "test-embedder",
                "dimension": 768,
                "chunker_hash": "hash_123",
            },
        }

        config = {"uri": db_dir, "table_name": table_name, "top_k": 2}

        with pytest.raises(FingerprintMismatchError) as exc_info:
            await vector_retriever_run({"embeddings": query_embeddings}, config, ctx)

        assert "dimension mismatch" in str(exc_info.value).lower()
        assert "384" in str(exc_info.value)
        assert "768" in str(exc_info.value)
