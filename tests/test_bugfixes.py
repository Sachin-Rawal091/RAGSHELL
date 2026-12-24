"""Systematic debugging regression tests covering verified root causes across engine & nodes."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.registry import NodeRegistry, RunContext
from engine.server import create_app
from engine.store import RunStore
from nodes import register_core_nodes
from nodes.advanced_retrieval import (
    bm25_retriever_run,
    hybrid_retriever_run,
    mmr_retriever_run,
    reranker_run,
)
from nodes.chunker import run_recursive_chunker
from nodes.embedder import litellm_embedder_run
from nodes.vector_store import LanceDBStore, lancedb_store_run


class TestEmptyIngestionAndNoneChunkSafety:
    @pytest.mark.asyncio
    async def test_embedder_empty_chunks_skips_api_call_and_store_skips_query(
        self, tmp_path: Path, monkeypatch
    ):
        monkeypatch.setenv("RAGSHELL_ALLOWED_ROOTS", str(tmp_path))
        ctx = RunContext(run_id="r1", node_id="emb1", emit=lambda ev: None)
        called = False

        async def fail_if_called(**kwargs):
            nonlocal called
            called = True
            raise AssertionError("litellm.aembedding should not be called when chunks=[]")

        with patch("litellm.aembedding", side_effect=fail_if_called):
            emb_out = await litellm_embedder_run(
                inputs={"chunks": []},
                config={"model": "ollama/nomic-embed-text", "dimension": 4},
                ctx=ctx,
            )

        assert called is False
        assert emb_out["embeddings"]["vectors"] == []

        # Store connected to empty chunks + empty vectors should return empty context without error
        store_out = await lancedb_store_run(
            inputs={"chunks": [], "embeddings": emb_out["embeddings"]},
            config={"uri": str(tmp_path / "ldb"), "table_name": "knowledge"},
            ctx=ctx,
        )
        assert store_out == {"context": []}

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "inputs",
        [
            {"query": ""},
            {"query": "   "},
            {},
            {"chunks": [{"text": ""}, {"text": "   \n"}]},
        ],
    )
    async def test_embedder_empty_query_or_blank_chunks_skip_api_call(self, inputs):
        events = []
        ctx = RunContext(run_id="r-empty", node_id="emb-empty", emit=events.append)

        async def fail_if_called(**kwargs):
            raise AssertionError(f"litellm.aembedding should not be called for {inputs!r}")

        with patch("litellm.aembedding", side_effect=fail_if_called):
            out = await litellm_embedder_run(
                inputs=inputs,
                config={"model": "gemini/gemini-embedding-001", "dimension": 768},
                ctx=ctx,
            )

        assert out["embeddings"]["vectors"] == []
        assert any("Skipped embedding" in str(ev.data) for ev in events)

    @pytest.mark.asyncio
    async def test_advanced_retrieval_handles_none_text_and_distance(self):
        ctx = RunContext(run_id="r1", node_id="adv1", emit=lambda ev: None)
        chunks_with_nones = [
            {"id": "c1", "text": None, "_distance": None},
            {"id": "c2", "text": "Refund clause 4 within 30 days", "_distance": None},
            {"id": "c3", "text": "", "_distance": 0.2},
        ]

        bm25_res = await bm25_retriever_run(
            inputs={"query": "refund clause", "candidates": chunks_with_nones},
            config={"top_k": 3},
            ctx=ctx,
        )
        assert len(bm25_res["context"]) == 3
        assert bm25_res["context"][0]["id"] == "c2"

        mmr_res = await mmr_retriever_run(
            inputs={"query": "refund clause", "candidates": chunks_with_nones},
            config={"top_k": 2},
            ctx=ctx,
        )
        assert len(mmr_res["context"]) == 2

        rerank_res = await reranker_run(
            inputs={"query": "refund clause", "context": chunks_with_nones},
            config={"top_k": 2},
            ctx=ctx,
        )
        assert rerank_res["context"][0]["id"] == "c2"

        hybrid_res = await hybrid_retriever_run(
            inputs={"dense_context": chunks_with_nones, "sparse_context": ["plain text item"]},
            config={"top_k": 4},
            ctx=ctx,
        )
        assert len(hybrid_res["context"]) == 4

    @pytest.mark.asyncio
    async def test_chunker_guards_overlap_gte_chunk_size(self):
        from nodes.chunker import parse_chunker_config_lenient

        # Stage 1 lenient deserialization keeps old invalid overlap readable for editing
        hydrated, warnings = parse_chunker_config_lenient(
            "recursive_chunker", {"chunk_size": 50, "chunk_overlap": 80}
        )
        assert hydrated["chunk_overlap"] == 80
        assert hydrated["min_chunk_size"] == 25
        assert len(warnings) == 1 and "chunk_overlap (80)" in warnings[0]

        # Stage 3 runtime validation rejects overlap >= chunk_size instead of silently clamping
        ctx = RunContext(run_id="r1", node_id="chk1", emit=lambda ev: None)
        docs = [{"id": "d1", "text": "A " * 120, "source": "x.txt", "metadata": {}}]
        with pytest.raises(ValueError, match="chunk_overlap \\(80\\).*chunk_size \\(50\\)"):
            await run_recursive_chunker(
                inputs={"documents": docs},
                config={"chunk_size": 50, "chunk_overlap": 80},
                ctx=ctx,
            )


class TestVectorStoreAndIndexDeletion:
    @pytest.mark.asyncio
    async def test_delete_index_removes_lancedb_table_allowing_dimension_change(
        self, tmp_path: Path
    ):
        lancedb_dir = str(tmp_path / "lancedb")
        db_path = tmp_path / "test.db"
        store = RunStore(db_path)
        registry = NodeRegistry()
        register_core_nodes(registry)
        app = create_app(
            store=store, registry=registry, auth_token="tok", default_lancedb_uri=lancedb_dir
        )

        # Create 4-dim table & index record
        ldb = LanceDBStore(uri=lancedb_dir, table_name="knowledge")
        await ldb.upsert(
            [
                {
                    "id": "c1",
                    "vector": [0.1, 0.2, 0.3, 0.4],
                    "text": "hello",
                    "asset_id": "a1",
                    "source": "doc.txt",
                    "metadata": json.dumps({"page": 1}),
                }
            ]
        )
        store.save_index_record(
            "knowledge", "model-a", 4, "h1", status="fresh", document_count=1, chunk_count=1
        )

        client = TestClient(app)
        res = client.delete("/indices/knowledge", headers={"Authorization": "Bearer tok"})
        assert res.status_code == 200
        assert res.json()["success"] is True

        # Now re-upsert with a DIFFERENT vector dimension (2 instead of 4) cleanly
        await ldb.upsert(
            [
                {
                    "id": "c2",
                    "vector": [0.5, 0.6],
                    "text": "reindexed",
                    "asset_id": "a2",
                    "source": "doc2.txt",
                    "metadata": json.dumps({"page": 2}),
                }
            ]
        )
        desc = await ldb.describe()
        assert desc.dimension == 2
        assert desc.row_count == 1

    @pytest.mark.asyncio
    async def test_lancedb_upsert_replaces_incompatible_dimension_when_reindexing(
        self, tmp_path: Path
    ):
        ldb = LanceDBStore(uri=str(tmp_path / "ldb2"), table_name="coll")
        await ldb.upsert(
            [
                {
                    "id": "1",
                    "vector": [1.0, 2.0, 3.0, 4.0],
                    "text": "v4",
                    "asset_id": "a",
                    "source": "s",
                    "metadata": "{}",
                }
            ]
        )
        # Direct re-ingestion with 2-dim model without crash
        await ldb.upsert(
            [
                {
                    "id": "2",
                    "vector": [1.0, 2.0],
                    "text": "v2",
                    "asset_id": "a",
                    "source": "s",
                    "metadata": "{}",
                }
            ]
        )
        desc = await ldb.describe()
        assert desc.dimension == 2


class TestServerStreamingAndCancellation:
    def test_background_run_streams_events_and_populates_cancel_task(self):
        store = RunStore(":memory:")
        app = create_app(store=store, auth_token="tok")
        headers = {"Authorization": "Bearer tok"}

        fixture_path = Path(__file__).parent / "fixtures" / "test_graph.json"
        valid_graph = json.loads(fixture_path.read_text())

        run_id = "custom-ws-run-1"
        with TestClient(app) as client:
            ticket = client.post("/ws-ticket", json={"run_id": run_id}, headers=headers).json()[
                "ticket"
            ]
            with client.websocket_connect(f"/runs/{run_id}/events?ws_ticket={ticket}") as ws:
                res = client.post(
                    "/runs",
                    json={
                        "graph": valid_graph,
                        "inputs": {"query": "Hello Stream"},
                        "run_id": run_id,
                        "wait": False,
                    },
                    headers=headers,
                )
                assert res.status_code == 200
                assert res.json()["run_id"] == run_id

                received_events = []
                for _ in range(50):
                    ev = ws.receive_json()
                    received_events.append(ev)
                    if ev["type"] in ("finished", "error") and not ev.get("node_id"):
                        break

                received_types = [e["type"] for e in received_events]
                assert "started" in received_types, f"Events: {received_events}"
                assert "token" in received_types, f"Events: {received_events}"
                assert "finished" in received_types, f"Events: {received_events}"

    @pytest.mark.asyncio
    async def test_background_run_cancel(self):
        import httpx

        from engine.contracts import PortType
        from engine.manifest import NodeCategory, NodeManifest, PortDef

        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_core_nodes(reg)

        slow_manifest = NodeManifest(
            id="slow_blocker",
            category=NodeCategory.RETRIEVER,
            inputs=[PortDef(name="query", type=PortType.QUERY)],
            outputs=[PortDef(name="context", type=PortType.CONTEXT)],
        )

        async def slow_run(inputs, config, ctx):
            await asyncio.sleep(10)
            return {"context": []}

        reg.register(slow_manifest, slow_run)
        app = create_app(store=store, registry=reg, auth_token="tok")

        graph = GraphDefinition(
            id="slow_g",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="slow", type="slow_blocker"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="slow", target_port="query"
                )
            ],
        )

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
            headers = {"Authorization": "Bearer tok"}
            run_id = "cancel-test-1"
            start_res = await client.post(
                "/runs",
                json={
                    "graph": graph.model_dump(mode="json"),
                    "inputs": {"query": "hi"},
                    "run_id": run_id,
                    "wait": False,
                },
                headers=headers,
            )
            assert start_res.status_code == 200
            await asyncio.sleep(0.05)

            cancel_res = await client.post(f"/runs/{run_id}/cancel", headers=headers)
            assert cancel_res.status_code == 200
            assert cancel_res.json()["status"] == "cancelled"

            await asyncio.sleep(0.05)
            run_row = store.get_run(run_id)
            assert run_row is not None
            assert run_row["status"] == "cancelled"
