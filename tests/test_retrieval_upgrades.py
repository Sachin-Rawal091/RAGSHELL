"""Regression tests for Rev. 4 Retrieval Pipeline & Query Transform Upgrade (Stages 1-4)."""

from __future__ import annotations

import sqlite3
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from engine.contracts import FingerprintMismatchError, PortType
from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import NodeRegistry, RunContext
from engine.store import RunStore
from engine.templates import (
    get_agentic_rag_template,
    get_hybrid_rerank_template,
    get_hyde_rag_template,
)
from engine.validation import validate_graph
from nodes import advanced_retrieval as adv
from nodes import embedder as emb_mod
from nodes.advanced_retrieval import (
    BM25_RETRIEVER_MANIFEST,
    QueryTransformConfig,
    _check_term_preservation,
    bm25_retriever_run,
    query_transform_run,
)
from nodes.control_flow import LOOP_NODE_MANIFEST, loop_node_run
from nodes.embedder import litellm_embedder_run
from nodes.retriever import vector_retriever_run
from nodes.vector_store import LanceDBStore, lancedb_store_run


def _default_registry() -> NodeRegistry:
    from nodes import register_core_nodes

    reg = NodeRegistry()
    register_core_nodes(reg)
    return reg


# ---------------------------------------------------------------------------
# Stage 1: Query transform fixes, loop safety, and agentic_rag prompt wiring
# ---------------------------------------------------------------------------


class TestStage1QueryTransformAndLoop:
    def test_normalize_technique_defaults_to_rewrite(self) -> None:
        assert QueryTransformConfig(technique=None).technique == "rewrite"  # type: ignore[arg-type]
        assert QueryTransformConfig(technique="").technique == "rewrite"  # type: ignore[arg-type]
        assert QueryTransformConfig().technique == "rewrite"
        assert QueryTransformConfig(technique="expansion").technique == "expand"  # type: ignore[arg-type]
        assert QueryTransformConfig(technique="step-back").technique == "step_back"  # type: ignore[arg-type]

    @pytest.mark.asyncio
    async def test_multi_paragraph_passthrough_skips_validation(self) -> None:
        ctx = RunContext(run_id="r-mp", node_id="qt", emit=lambda _ev: None)
        multi = "Paragraph one about billing rules.\n\nParagraph two about refunds."
        res = await query_transform_run(
            {"query": multi}, {"technique": "rewrite", "execution_mode": "heuristic"}, ctx
        )
        assert res["query"] == multi

    @pytest.mark.asyncio
    async def test_expand_preserves_multi_paragraph_query(self) -> None:
        ctx = RunContext(run_id="r-mp-exp", node_id="qt", emit=lambda _ev: None)
        multi = "Paragraph one about billing rules.\n\nParagraph two about refunds."
        res = await query_transform_run(
            {"query": multi},
            {
                "technique": "expand",
                "execution_mode": "heuristic",
                "expansion_terms": ["policy", "credit"],
            },
            ctx,
        )
        assert res["query"] == f"{multi} policy credit"

    @pytest.mark.parametrize(
        ("orig", "transformed", "expected_ok"),
        [
            ("not supported on Windows", "supported on Windows", False),
            ("Postgres 15 vs 16", "Postgres 15", False),
            ("Python 2 to 3", "Python", False),
            ("feature isn't enabled", "feature is enabled", False),
            ("users can't delete rows", "users can delete rows", False),
            ("users can\u2019t delete rows", "users can delete rows", False),
            ("service isn\u2019t running", "service is running", False),
            ("without cache fallback", "cache fallback", False),
            ("डेटा नहीं मिला", "डेटा मिला", False),
            ("बिना अनुमति के लॉगिन", "अनुमति के लॉगिन", False),
            ("रीबूट मत करो", "रीबूट करो", False),
            ("डेटाबेस बैकअप नीति", "मौसम पूर्वानुमान रिपोर्ट", False),
            (
                "Postgres 15 vs 16 not on Windows",
                "Postgres 15 vs 16 not supported on Windows",
                True,
            ),
            ("users can\u2019t delete rows", "users can't delete database rows", True),
        ],
    )
    def test_term_preservation_catches_numbers_negations_and_hindi_drift(
        self, orig: str, transformed: str, expected_ok: bool
    ) -> None:
        ok, _dropped = _check_term_preservation(orig, transformed)
        assert ok is expected_ok

    @pytest.mark.asyncio
    @pytest.mark.parametrize("exc", [TimeoutError("timed out"), ValueError("refusal")])
    async def test_auto_mode_llm_error_falls_back_while_llm_mode_raises(
        self, monkeypatch: pytest.MonkeyPatch, exc: Exception
    ) -> None:
        async def _boom(**_kwargs: Any) -> str:
            raise exc

        monkeypatch.setattr(adv, "execute_litellm_completion", _boom)
        monkeypatch.setenv("RAGSHELL_QUERY_TRANSFORM_PROFILE", "ollama_local")
        monkeypatch.setenv("RAGSHELL_QUERY_TRANSFORM_MODEL", "ollama/llama3.1:8b")

        events: list[Any] = []
        ctx = RunContext(run_id="r-err", node_id="qt", emit=events.append)

        # auto mode falls back cleanly to original query
        res = await query_transform_run(
            {"query": "refund policy"},
            {"technique": "rewrite", "execution_mode": "auto"},
            ctx,
        )
        assert res["query"] == "refund policy"
        assert any(
            isinstance(ev.data, dict) and ev.data.get("engine") == "llm_fallback_original"
            for ev in events
        )

        # strict llm mode still raises
        with pytest.raises(type(exc)):
            await query_transform_run(
                {"query": "refund policy"},
                {"technique": "rewrite", "execution_mode": "llm"},
                ctx,
            )

    def test_loop_stops_on_repeated_retry_query_and_forwards_context(self) -> None:
        reg = NodeRegistry()

        async def _q_in(
            inp: dict[str, Any], _cfg: dict[str, Any], _ctx: RunContext
        ) -> dict[str, Any]:
            return {"query": inp.get("query", "")}

        async def _mock_ret(
            inp: dict[str, Any], _cfg: dict[str, Any], _ctx: RunContext
        ) -> dict[str, Any]:
            return {
                "context": [
                    {"id": "c-weak-1", "text": f"weak hit for {inp['query']}", "_distance": 0.9}
                ]
            }

        async def _noop_qt(
            inp: dict[str, Any], _cfg: dict[str, Any], _ctx: RunContext
        ) -> dict[str, Any]:
            return {"query": inp.get("query", "")}

        reg.register(
            NodeManifest(
                id="q_in",
                category=NodeCategory.IO,
                inputs=[],
                outputs=[PortDef(name="query", type=PortType.QUERY)],
            ),
            _q_in,
        )
        reg.register(
            NodeManifest(
                id="mock_ret",
                category=NodeCategory.RETRIEVER,
                inputs=[PortDef(name="query", type=PortType.QUERY)],
                outputs=[PortDef(name="context", type=PortType.CONTEXT)],
                cacheable=False,
            ),
            _mock_ret,
        )
        reg.register(
            LOOP_NODE_MANIFEST,
            loop_node_run,
        )
        reg.register(
            NodeManifest(
                id="noop_qt",
                category=NodeCategory.IO,
                inputs=[PortDef(name="query", type=PortType.QUERY)],
                outputs=[PortDef(name="query", type=PortType.QUERY)],
                cacheable=False,
            ),
            _noop_qt,
        )
        captured: dict[str, Any] = {}

        async def _sink(
            inp: dict[str, Any], _cfg: dict[str, Any], _ctx: RunContext
        ) -> dict[str, Any]:
            captured["context"] = inp.get("context")
            captured["query"] = inp.get("query")
            return {"answer": f"answered: {inp.get('query')}"}

        reg.register(
            NodeManifest(
                id="sink_out",
                category=NodeCategory.IO,
                inputs=[
                    PortDef(name="context", type=PortType.CONTEXT),
                    PortDef(name="query", type=PortType.QUERY),
                ],
                outputs=[PortDef(name="answer", type=PortType.ANSWER)],
            ),
            _sink,
        )

        graph = GraphDefinition(
            id="g-loop-repeat",
            name="Loop Repeat Stop",
            nodes=[
                GraphNode(id="q", type="q_in", config={}),
                GraphNode(id="ret", type="mock_ret", config={}),
                GraphNode(
                    id="loop",
                    type="loop_node",
                    config={
                        "max_iterations": 5,
                        "min_context_count": 3,
                        "max_distance_threshold": 0.5,
                    },
                ),
                GraphNode(id="qt", type="noop_qt", config={}),
                GraphNode(id="out", type="sink_out", config={}),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="ret", target_port="query"
                ),
                GraphEdge(
                    source_node="q", source_port="query", target_node="loop", target_port="query"
                ),
                GraphEdge(
                    source_node="ret",
                    source_port="context",
                    target_node="loop",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="retry_query",
                    target_node="qt",
                    target_port="query",
                ),
                GraphEdge(
                    source_node="qt", source_port="query", target_node="ret", target_port="query"
                ),
                GraphEdge(
                    source_node="qt", source_port="query", target_node="loop", target_port="query"
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="final_context",
                    target_node="out",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="final_query",
                    target_node="out",
                    target_port="query",
                ),
            ],
        )

        with RunStore(":memory:") as store:
            res = Executor(graph, reg, store).compile_and_run({"query": "stuck"}, run_id="r-rep")
            assert res["out__answer"] == "answered: stuck"
            assert captured["query"] == "stuck"
            assert len(captured["context"]) == 1
            assert captured["context"][0]["id"] == "c-weak-1"
            loop_runs = [r for r in store.get_node_runs("r-rep") if r["node_id"] == "loop"]
            # Stops after 1 repeat (iteration 2), never stalls or runs iterations 3..5.
            assert len(loop_runs) == 2

    def test_agentic_rag_template_wiring(self) -> None:
        graph = get_agentic_rag_template()
        validate_graph(graph, _default_registry())
        qt = next(n for n in graph.nodes if n.id == "qt")
        assert qt.config["technique"] == "rewrite"
        prompt_q_edges = [
            e for e in graph.edges if e.target_node == "prompt" and e.target_port == "query"
        ]
        assert len(prompt_q_edges) == 1
        assert prompt_q_edges[0].source_node == "q"
        assert prompt_q_edges[0].source_port == "query"


# ---------------------------------------------------------------------------
# Stage 2: Cosine metric, native LanceDB FTS, and hybrid_rerank template
# ---------------------------------------------------------------------------


class TestStage2CosineAndFTS:
    @pytest.mark.asyncio
    async def test_lancedb_query_uses_cosine_metric_by_default(self, tmp_path: Path) -> None:
        uri = str(tmp_path / "lancedb")
        store = LanceDBStore(uri=uri, table_name="cos_tbl")
        await store.upsert(
            [
                {
                    "id": "ortho",
                    "vector": [0.0, 1.0, 0.0],
                    "text": "orthogonal vector",
                    "asset_id": "a1",
                    "source": "doc.txt",
                    "metadata": "{}",
                }
            ]
        )
        rows = await store.query([1.0, 0.0, 0.0], k=1)
        assert len(rows) == 1
        # Cosine distance for orthogonal unit vectors is 1.0 (L2 would be 2.0).
        assert abs(float(rows[0]["_distance"]) - 1.0) < 1e-4

    @pytest.mark.asyncio
    async def test_bm25_table_mode_fts_and_precedence_warning(self, tmp_path: Path) -> None:
        assert BM25_RETRIEVER_MANIFEST.cacheable is False
        uri = str(tmp_path / "lancedb")
        store = LanceDBStore(uri=uri, table_name="fts_tbl")
        await store.upsert(
            [
                {
                    "id": "c1",
                    "vector": [1.0, 0.0],
                    "text": "general overview of cloud billing",
                    "asset_id": "a1",
                    "source": "doc1.txt",
                    "metadata": "{}",
                },
                {
                    "id": "c2",
                    "vector": [0.0, 1.0],
                    "text": "exact error code ZX9917 means quota exceeded",
                    "asset_id": "a2",
                    "source": "doc2.txt",
                    "metadata": "{}",
                },
            ]
        )

        events: list[Any] = []
        ctx = RunContext(
            run_id="r-fts",
            node_id="bm25",
            emit=events.append,
            default_lancedb_uri=uri,
        )
        res = await bm25_retriever_run(
            {
                "query": "ZX9917",
                "candidates": [{"id": "ignored", "text": "no match here"}],
            },
            {"uri": uri, "table_name": "fts_tbl", "top_k": 5},
            ctx,
        )
        assert len(res["context"]) >= 1
        assert res["context"][0]["id"] == "c2"
        assert res["context"][0]["bm25_score"] > 0
        assert any("ignoring wired candidates" in str(ev.data) for ev in events)

    def test_hybrid_rerank_template_uses_full_table_bm25(self) -> None:
        graph = get_hybrid_rerank_template()
        validate_graph(graph, _default_registry())
        dense_ret = next(n for n in graph.nodes if n.id == "dense_ret")
        bm25_ret = next(n for n in graph.nodes if n.id == "bm25_ret")
        assert dense_ret.config["top_k"] == 30
        assert bm25_ret.config["table_name"] == "knowledge"
        assert not any(
            e.source_node == "dense_ret" and e.target_node == "bm25_ret" for e in graph.edges
        )


# ---------------------------------------------------------------------------
# Stage 3: Nomic prefixes & end-to-end prefix_scheme guard
# ---------------------------------------------------------------------------


class TestStage3NomicPrefixesAndGuard:
    def test_sqlite_additive_prefix_scheme_migration_and_roundtrip(self, tmp_path: Path) -> None:
        db_path = tmp_path / "legacy.db"
        conn = sqlite3.connect(db_path)
        conn.execute(
            """
            CREATE TABLE index_record (
                id TEXT PRIMARY KEY,
                workflow_id TEXT,
                collection_name TEXT NOT NULL UNIQUE,
                embedder_model TEXT NOT NULL,
                dimension INTEGER NOT NULL,
                chunker_hash TEXT NOT NULL,
                uri TEXT,
                status TEXT NOT NULL DEFAULT 'fresh',
                document_count INTEGER DEFAULT 0,
                chunk_count INTEGER DEFAULT 0,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            INSERT INTO index_record (
                id, workflow_id, collection_name, embedder_model, dimension,
                chunker_hash, uri, status, document_count, chunk_count, updated_at
            ) VALUES ('legacy_idx', NULL, 'legacy_idx', 'ollama/nomic-embed-text', 768,
                      'c1', ?, 'fresh', 2, 10, '2026-01-01T00:00:00+00:00')
            """,
            (str(tmp_path / "lancedb"),),
        )
        conn.commit()
        conn.close()

        with RunStore(db_path) as store:
            rec = store.get_index_record("legacy_idx")
            assert rec is not None
            assert rec["prefix_scheme"] == ""
            assert rec["chunk_count"] == 10

            store.save_index_record(
                collection_name="new_idx",
                embedder_model="ollama/nomic-embed-text",
                dimension=768,
                chunker_hash="c2",
                prefix_scheme="nomic_search_v1",
            )
            rec2 = store.get_index_record("new_idx")
            assert rec2 is not None
            assert rec2["prefix_scheme"] == "nomic_search_v1"

    @pytest.mark.asyncio
    async def test_retriever_and_lancedb_store_block_prefix_mismatch(self, tmp_path: Path) -> None:
        uri = str(tmp_path / "lancedb")
        store_obj = LanceDBStore(uri=uri, table_name="pref_tbl")
        await store_obj.upsert(
            [
                {
                    "id": "r1",
                    "vector": [1.0, 0.0],
                    "text": "hello world",
                    "asset_id": "a1",
                    "source": "a.txt",
                    "metadata": "{}",
                }
            ]
        )

        with RunStore(":memory:", default_lancedb_uri=uri) as db:
            db.save_index_record(
                collection_name="pref_tbl",
                embedder_model="ollama/nomic-embed-text",
                dimension=2,
                chunker_hash="h1",
                uri=uri,
                prefix_scheme="",  # legacy unprefixed index
            )
            ctx = RunContext(
                run_id="r-pref",
                node_id="n1",
                emit=lambda _ev: None,
                store=db,
                default_lancedb_uri=uri,
            )
            query_payload = {
                "embeddings": {
                    "vectors": [[1.0, 0.0]],
                    "fingerprint": {
                        "modality": "text",
                        "embedder_model": "ollama/nomic-embed-text",
                        "dimension": 2,
                        "chunker_hash": "h1",
                        "prefix_scheme": "nomic_search_v1",
                    },
                }
            }
            with pytest.raises(FingerprintMismatchError, match="prefix"):
                await vector_retriever_run(
                    query_payload, {"uri": uri, "table_name": "pref_tbl", "top_k": 2}, ctx
                )
            with pytest.raises(FingerprintMismatchError, match="prefix"):
                await lancedb_store_run(
                    query_payload, {"uri": uri, "table_name": "pref_tbl", "top_k": 2}, ctx
                )

            # Partial re-ingest refusal on existing mismatched table
            ingest_payload = {
                "chunks": [{"asset_id": "a2", "text": "new doc", "metadata": {"chunk_id": "r2"}}],
                "embeddings": query_payload["embeddings"],
            }
            with pytest.raises(FingerprintMismatchError, match="Delete index"):
                await lancedb_store_run(
                    ingest_payload, {"uri": uri, "table_name": "pref_tbl"}, ctx
                )

    @pytest.mark.asyncio
    async def test_ingest_blocks_mixing_models_with_same_prefix_and_dim(
        self, tmp_path: Path
    ) -> None:
        uri = str(tmp_path / "lancedb")
        with RunStore(":memory:", default_lancedb_uri=uri) as db:
            ctx = RunContext(
                run_id="r-mix",
                node_id="st",
                emit=lambda _ev: None,
                store=db,
                default_lancedb_uri=uri,
            )
            first_ingest = {
                "chunks": [{"asset_id": "a1", "text": "doc one", "metadata": {"chunk_id": "c1"}}],
                "embeddings": {
                    "vectors": [[1.0, 0.0]],
                    "fingerprint": {
                        "modality": "text",
                        "embedder_model": "openai/text-embedding-3-small",
                        "dimension": 2,
                        "chunker_hash": "h1",
                        "prefix_scheme": "",
                    },
                },
            }
            await lancedb_store_run(first_ingest, {"uri": uri, "table_name": "mix_tbl"}, ctx)

            second_model_same_dim_and_prefix = {
                "chunks": [{"asset_id": "a2", "text": "doc two", "metadata": {"chunk_id": "c2"}}],
                "embeddings": {
                    "vectors": [[0.0, 1.0]],
                    "fingerprint": {
                        "modality": "text",
                        "embedder_model": "gemini/gemini-embedding-001",
                        "dimension": 2,
                        "chunker_hash": "h1",
                        "prefix_scheme": "",
                    },
                },
            }
            with pytest.raises(FingerprintMismatchError, match="model mismatch"):
                await lancedb_store_run(
                    second_model_same_dim_and_prefix,
                    {"uri": uri, "table_name": "mix_tbl"},
                    ctx,
                )

            different_dim = {
                "chunks": [
                    {"asset_id": "a3", "text": "doc three", "metadata": {"chunk_id": "c3"}}
                ],
                "embeddings": {
                    "vectors": [[0.0, 1.0, 0.5]],
                    "fingerprint": {
                        "modality": "text",
                        "embedder_model": "openai/text-embedding-3-small",
                        "dimension": 3,
                        "chunker_hash": "h1",
                        "prefix_scheme": "",
                    },
                },
            }
            with pytest.raises(FingerprintMismatchError, match="dimension mismatch"):
                await lancedb_store_run(different_dim, {"uri": uri, "table_name": "mix_tbl"}, ctx)

    @pytest.mark.asyncio
    async def test_ingest_refuses_orphan_table_with_no_index_record(self, tmp_path: Path) -> None:
        uri = str(tmp_path / "lancedb")
        orphan_tbl = LanceDBStore(uri=uri, table_name="orphan_tbl")
        await orphan_tbl.upsert(
            [
                {
                    "id": "old1",
                    "vector": [1.0, 0.0],
                    "text": "legacy orphan row",
                    "asset_id": "a0",
                    "source": "old.txt",
                    "metadata": "{}",
                }
            ]
        )
        with RunStore(":memory:", default_lancedb_uri=uri) as db:
            assert db.get_index_record("orphan_tbl") is None
            ctx = RunContext(
                run_id="r-orph",
                node_id="st",
                emit=lambda _ev: None,
                store=db,
                default_lancedb_uri=uri,
            )
            ingest_payload = {
                "chunks": [{"asset_id": "a1", "text": "new row", "metadata": {"chunk_id": "n1"}}],
                "embeddings": {
                    "vectors": [[0.0, 1.0]],
                    "fingerprint": {
                        "modality": "text",
                        "embedder_model": "ollama/nomic-embed-text",
                        "dimension": 2,
                        "chunker_hash": "h1",
                        "prefix_scheme": "nomic_search_v1",
                    },
                },
            }
            # Must treat missing record as unprefixed "" and raise FingerprintMismatchError
            with pytest.raises(FingerprintMismatchError, match="prefix_scheme"):
                await lancedb_store_run(
                    ingest_payload, {"uri": uri, "table_name": "orphan_tbl"}, ctx
                )

    @pytest.mark.asyncio
    async def test_embedder_nomic_prefixes_and_override(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        recorded_inputs: list[list[str]] = []

        async def _fake_aembedding(**kwargs: Any) -> Any:
            recorded_inputs.append(list(kwargs["input"]))
            return SimpleNamespace(
                data=[{"embedding": [0.1, 0.2]} for _ in kwargs["input"]],
                usage=None,
            )

        fake_litellm = SimpleNamespace(aembedding=_fake_aembedding)
        monkeypatch.setattr(emb_mod, "_get_litellm", lambda: fake_litellm)

        ctx = RunContext(run_id="r-emb", node_id="emb", emit=lambda _ev: None)

        # 1. Nomic query input
        res_q = await litellm_embedder_run(
            {"query": "what is Ragshell"},
            {"model": "ollama/nomic-embed-text", "dimension": 2},
            ctx,
        )
        assert recorded_inputs[-1] == ["search_query: what is Ragshell"]
        assert res_q["embeddings"]["fingerprint"]["prefix_scheme"] == "nomic_search_v1"

        # 2. Nomic chunk input (must not mutate caller dict)
        chunk = {"text": "Ragshell is local-first."}
        res_c = await litellm_embedder_run(
            {"chunks": [chunk]},
            {"model": "ollama/nomic-embed-text", "dimension": 2},
            ctx,
        )
        assert recorded_inputs[-1] == ["search_document: Ragshell is local-first."]
        assert chunk["text"] == "Ragshell is local-first."
        assert res_c["embeddings"]["fingerprint"]["prefix_scheme"] == "nomic_search_v1"

        # 3. Already prefixed -> no double prefix
        await litellm_embedder_run(
            {"query": "search_query: already prefixed"},
            {"model": "ollama/nomic-embed-text", "dimension": 2},
            ctx,
        )
        assert recorded_inputs[-1] == ["search_query: already prefixed"]

        # 4. Explicit override for HyDE A/B testing
        await litellm_embedder_run(
            {"query": "hypothetical passage"},
            {
                "model": "ollama/nomic-embed-text",
                "dimension": 2,
                "nomic_prefix_role": "document",
            },
            ctx,
        )
        assert recorded_inputs[-1] == ["search_document: hypothetical passage"]

        # 5. Non-Nomic model left completely untouched
        res_oa = await litellm_embedder_run(
            {"query": "plain query"},
            {"model": "openai/text-embedding-3-small", "dimension": 2},
            ctx,
        )
        assert recorded_inputs[-1] == ["plain query"]
        assert res_oa["embeddings"]["fingerprint"]["prefix_scheme"] == ""


# ---------------------------------------------------------------------------
# Stage 4: Dual-query hyde_rag template (no 3rd port needed)
# ---------------------------------------------------------------------------


class TestStage4DualQueryHyDE:
    def test_hyde_rag_template_validates_and_wires_distinct_ports(self) -> None:
        graph = get_hyde_rag_template()
        validate_graph(graph, _default_registry())

        # No two edges share the same (target_node, target_port).
        seen_targets: set[tuple[str, str]] = set()
        for edge in graph.edges:
            key = (edge.target_node, edge.target_port)
            assert key not in seen_targets, f"Duplicate target port {key}"
            seen_targets.add(key)

        dense_edge = next(
            e
            for e in graph.edges
            if e.target_node == "hybrid" and e.target_port == "dense_context"
        )
        sparse_edge = next(
            e
            for e in graph.edges
            if e.target_node == "hybrid" and e.target_port == "sparse_context"
        )
        assert dense_edge.source_node == "ret_orig"
        assert sparse_edge.source_node == "ret_hyde"

        prompt_q = next(
            e for e in graph.edges if e.target_node == "prompt" and e.target_port == "query"
        )
        assert prompt_q.source_node == "q"
