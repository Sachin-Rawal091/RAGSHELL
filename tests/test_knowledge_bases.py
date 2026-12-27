"""Tests for the Three-Layer Knowledge Base Architecture (pipelines, KBs, manifests, guards)."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from engine.contracts import Chunk, ChunkLocation, FingerprintMismatchError, Modality
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.kb_locks import get_kb_mutation_lock
from engine.registry import NodeRegistry, RunContext
from engine.server import create_app
from engine.store import RunStore
from engine.validation import GraphValidationError, validate_graph
from engine.workflow_compare import evaluate_index_and_corpus_consistency
from nodes import register_core_nodes, register_stub_nodes
from nodes.advanced_retrieval import bm25_retriever_run
from nodes.chunker import build_chunker_config_payload, compute_chunker_hash
from nodes.retriever import vector_retriever_run
from nodes.vector_store import (
    KnowledgeBaseSyncError,
    LanceDBStore,
    lancedb_store_run,
)


def _make_app(tmp_path: Path):
    db_path = tmp_path / "kb_test.db"
    lance_uri = tmp_path / "lancedb"
    lance_uri.mkdir(parents=True, exist_ok=True)
    store = RunStore(db_path, default_lancedb_uri=str(lance_uri))
    reg = NodeRegistry()
    register_core_nodes(reg)
    register_stub_nodes(reg)
    app = create_app(
        store=store,
        registry=reg,
        auth_token="kb-tok",
        main_secret="kb-main",
        default_lancedb_uri=str(lance_uri),
    )
    client = TestClient(app)
    headers = {"Authorization": "Bearer kb-tok"}
    return app, client, store, reg, lance_uri, headers


def _chunk_payload(
    *,
    chunk_id: str,
    asset_id: str,
    text: str,
    file_name: str = "doc.pdf",
    chunk_size: int = 500,
    chunk_overlap: int = 50,
    method: str = "recursive",
) -> tuple[Chunk, dict[str, Any], str]:
    cfg = build_chunker_config_payload(
        method=method,  # type: ignore[arg-type]
        chunk_size=chunk_size,
        chunk_overlap=chunk_overlap,
        separators=["\n\n", "\n", " ", ""],
        keep_separator="end",
        overlap_mode="word_tail",
        length_unit="characters",
        tiktoken_encoding="cl100k_base",
        min_chunk_size=25,
    )
    chash = compute_chunker_hash(
        method=method,  # type: ignore[arg-type]
        chunk_size=chunk_size,
        chunk_overlap=chunk_overlap,
        separators=["\n\n", "\n", " ", ""],
        keep_separator="end",
        overlap_mode="word_tail",
        length_unit="characters",
        tiktoken_encoding="cl100k_base",
        min_chunk_size=25,
    )
    chunk = Chunk(
        asset_id=asset_id,
        modality=Modality.TEXT,
        location=ChunkLocation(start_char=0, end_char=len(text)),
        text=text,
        metadata={
            "chunk_id": chunk_id,
            "asset_id": asset_id,
            "source": f"D:/{file_name}",
            "file_name": file_name,
            "chunker_hash": chash,
            "chunker_config": cfg,
        },
    )
    return chunk, cfg, chash


async def _ingest(
    store: RunStore,
    lance_uri: Path,
    table: str,
    chunks: list[Chunk],
    *,
    workflow_id: str | None = "pipe_a",
    run_id: str = "run_1",
    model: str = "ollama/nomic-embed-text",
    dim: int = 4,
    prefix_scheme: str = "nomic_search_v1",
    chunker_hash: str = "",
) -> dict[str, Any]:
    ctx = RunContext(
        run_id=run_id,
        node_id="st_1",
        emit=lambda _ev: None,
        store=store,
        default_lancedb_uri=str(lance_uri),
        workflow_id=workflow_id,
    )
    chash = chunker_hash or str((chunks[0].metadata or {}).get("chunker_hash") or "")
    vecs = [[float((i + 1) * 0.25)] * dim for i in range(len(chunks))]
    return await lancedb_store_run(
        inputs={
            "chunks": chunks,
            "embeddings": {
                "vectors": vecs,
                "fingerprint": {
                    "modality": "text",
                    "embedder_model": model,
                    "dimension": dim,
                    "chunker_hash": chash,
                    "prefix_scheme": prefix_scheme,
                },
            },
        },
        config={"uri": str(lance_uri), "table_name": table},
        ctx=ctx,
    )


def test_per_revision_pipeline_provenance_and_meaningful_revisions(tmp_path: Path):
    _app, client, store, _reg, lance_uri, headers = _make_app(tmp_path)
    c1, _cfg1, h1 = _chunk_payload(chunk_id="c1", asset_id="asset_1", text="StandardIQ alpha")
    c2, _cfg2, _h2 = _chunk_payload(chunk_id="c2", asset_id="asset_2", text="StandardIQ beta")

    # Pipeline A creates rev 1
    asyncio.run(
        _ingest(store, lance_uri, "standardiq_v1", [c1], workflow_id="pipe_a", run_id="r1")
    )
    kb = store.get_knowledge_base_by_binding("lancedb", str(lance_uri), "standardiq_v1")
    assert kb is not None
    assert kb["active_revision"] == 1

    # Exact duplicate re-ingest does NOT create a noisy revision bump
    asyncio.run(
        _ingest(store, lance_uri, "standardiq_v1", [c1], workflow_id="pipe_a", run_id="r1_dup")
    )
    kb_same = store.get_knowledge_base(kb["id"])
    assert kb_same is not None and kb_same["active_revision"] == 1

    # Pipeline B adds a second doc -> rev 2 with its own ingestion_pipeline_id!
    asyncio.run(
        _ingest(store, lance_uri, "standardiq_v1", [c2], workflow_id="pipe_b", run_id="r2")
    )
    detail = client.get(f"/knowledge-bases/{kb['id']}", headers=headers)
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["active_revision"] == 2
    revs = {r["revision"]: r for r in body["revisions"]}
    assert revs[1]["ingestion_pipeline_id"] == "pipe_a"
    assert revs[1]["chunking"]["chunk_size"] == 500
    assert revs[2]["ingestion_pipeline_id"] == "pipe_b"
    assert revs[2]["document_count"] == 2
    assert revs[1]["manifest_hash"] != revs[2]["manifest_hash"]

    # Deleting a document bumps rev 3 with change_reason="delete_documents"
    del_res = client.post(
        "/indices/standardiq_v1/documents/delete",
        json={"asset_ids": ["asset_1"]},
        headers=headers,
    )
    assert del_res.status_code == 200, del_res.text
    revs_after = {r["revision"]: r for r in store.list_knowledge_base_revisions(kb["id"])}
    assert revs_after[3]["change_reason"] == "delete_documents"
    assert revs_after[3]["document_count"] == 1


def test_embedding_and_chunking_compatibility_enforced_on_ingest(tmp_path: Path):
    _app, _client, store, _reg, lance_uri, _headers = _make_app(tmp_path)
    c500, _cfg500, h500 = _chunk_payload(
        chunk_id="c500", asset_id="a1", text="chunk 500", chunk_size=500
    )
    c1000, _cfg1000, h1000 = _chunk_payload(
        chunk_id="c1000", asset_id="a2", text="chunk 1000", chunk_size=1000
    )
    asyncio.run(_ingest(store, lance_uri, "strict_kb", [c500], chunker_hash=h500))

    # Same dimension (4), different embedder model -> MUST reject
    with pytest.raises(FingerprintMismatchError, match="model mismatch"):
        asyncio.run(
            _ingest(
                store,
                lance_uri,
                "strict_kb",
                [c500],
                model="openai/text-embedding-3-small",
                dim=4,
                chunker_hash=h500,
            )
        )

    # Same dimension (4), same model, different prefix_scheme -> MUST reject
    with pytest.raises(FingerprintMismatchError, match="prefix scheme mismatch"):
        asyncio.run(
            _ingest(
                store,
                lance_uri,
                "strict_kb",
                [c500],
                prefix_scheme="",
                chunker_hash=h500,
            )
        )

    # Same embedder/dim/prefix, different chunk_size (500 vs 1000) -> MUST reject
    with pytest.raises(ValueError, match="Chunking configuration mismatch"):
        asyncio.run(_ingest(store, lance_uri, "strict_kb", [c1000], chunker_hash=h1000))


def test_legacy_kb_registered_metadata_only_and_protected_from_overwrite(tmp_path: Path):
    _app, client, store, _reg, lance_uri, headers = _make_app(tmp_path)
    ls = LanceDBStore(uri=str(lance_uri), table_name="legacy_kb")
    asyncio.run(
        ls.upsert(
            [
                {
                    "id": "leg_1",
                    "vector": [0.1, 0.2, 0.3, 0.4],
                    "text": "Pre-existing legacy data",
                    "asset_id": "leg_asset",
                    "source": "D:/old.pdf",
                    "metadata": '{"asset_id":"leg_asset","file_name":"old.pdf"}',
                }
            ]
        )
    )
    store.save_index_record(
        collection_name="legacy_kb",
        embedder_model="unknown",
        dimension=4,
        chunker_hash="",
        status="legacy",
        document_count=1,
        chunk_count=1,
        uri=str(lance_uri),
        backend="lancedb",
    )

    kbs = client.get("/knowledge-bases", headers=headers).json()
    leg = next(k for k in kbs if k["collection_name"] == "legacy_kb")
    assert leg["is_legacy"] is True
    assert leg["created_by_pipeline_id"] is None
    assert leg["latest_manifest"]["change_reason"] == "legacy_import"
    assert leg["latest_manifest"]["chunking"]["parameters_unknown"] is True
    assert leg["latest_manifest"]["embedding"]["model"] is None

    # Attempting to ingest into legacy KB with unknown historical model MUST fail
    new_c, _cfg, _h = _chunk_payload(chunk_id="n1", asset_id="new_a", text="new chunk")
    with pytest.raises(FingerprintMismatchError, match="legacy index"):
        asyncio.run(_ingest(store, lance_uri, "legacy_kb", [new_c]))

    # Legacy vector data untouched
    assert asyncio.run(ls.stats()).chunk_count == 1


def test_frozen_kb_blocks_mutations_but_allows_queries(tmp_path: Path):
    _app, client, store, _reg, lance_uri, headers = _make_app(tmp_path)
    c1, _cfg, _h = _chunk_payload(chunk_id="f1", asset_id="af1", text="frozen searchable text")
    asyncio.run(_ingest(store, lance_uri, "frozen_kb", [c1]))
    kb = store.get_knowledge_base_by_binding("lancedb", str(lance_uri), "frozen_kb")
    assert kb is not None

    frz = client.post(
        f"/knowledge-bases/{kb['id']}/freeze", json={"frozen": True}, headers=headers
    )
    assert frz.status_code == 200 and frz.json()["frozen"] is True

    # Mutations MUST fail
    with pytest.raises(PermissionError, match="frozen"):
        asyncio.run(_ingest(store, lance_uri, "frozen_kb", [c1]))
    assert (
        client.post(
            "/indices/frozen_kb/documents/delete", json={"asset_ids": ["af1"]}, headers=headers
        ).status_code
        == 409
    )
    assert client.delete("/indices/frozen_kb", headers=headers).status_code == 409
    clear_res = client.post("/indices/clear", json={"confirm": True}, headers=headers)
    assert clear_res.status_code == 500
    assert "frozen" in clear_res.json()["partial_failures"][0]["error"].lower()

    # Queries (dense + BM25) MUST still succeed on frozen KB!
    q_ctx = RunContext(
        run_id="r_q",
        node_id="vr",
        emit=lambda _ev: None,
        store=store,
        default_lancedb_uri=str(lance_uri),
    )
    dense_res = asyncio.run(
        vector_retriever_run(
            inputs={
                "embeddings": {
                    "vectors": [[0.25, 0.25, 0.25, 0.25]],
                    "fingerprint": {
                        "embedder_model": "ollama/nomic-embed-text",
                        "dimension": 4,
                        "prefix_scheme": "nomic_search_v1",
                    },
                }
            },
            config={"knowledge_base_id": kb["id"], "top_k": 2},
            ctx=q_ctx,
        )
    )
    assert len(dense_res["context"]) == 1
    bm25_res = asyncio.run(
        bm25_retriever_run(
            inputs={"query": "frozen searchable"},
            config={"knowledge_base_id": kb["id"], "top_k": 2},
            ctx=q_ctx,
        )
    )
    assert len(bm25_res["context"]) == 1

    # Unfreeze restores writes
    unfrz = client.post(
        f"/knowledge-bases/{kb['id']}/freeze", json={"frozen": False}, headers=headers
    )
    assert unfrz.status_code == 200 and unfrz.json()["frozen"] is False
    del_ok = client.delete("/indices/frozen_kb", headers=headers)
    assert del_ok.status_code == 200


def test_query_workflows_strictly_read_only_single_kb_and_missing_kb_errors(tmp_path: Path):
    _app, _client, store, reg, lance_uri, _headers = _make_app(tmp_path)

    # 1. Mixed KB between vector_retriever and bm25_retriever rejected in mode="query"
    mixed_graph = GraphDefinition(
        id="mixed_kb_test",
        nodes=[
            GraphNode(id="q", type="query_input"),
            GraphNode(id="emb", type="litellm_embedder"),
            GraphNode(
                id="vr",
                type="vector_retriever",
                config={"table_name": "kb_one"},
            ),
            GraphNode(
                id="bm",
                type="bm25_retriever",
                config={"table_name": "kb_two"},
            ),
            GraphNode(id="rrf", type="hybrid_retriever"),
        ],
        edges=[
            GraphEdge(
                source_node="q", source_port="query", target_node="emb", target_port="query"
            ),
            GraphEdge(source_node="q", source_port="query", target_node="bm", target_port="query"),
            GraphEdge(
                source_node="emb",
                source_port="embeddings",
                target_node="vr",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="vr",
                source_port="context",
                target_node="rrf",
                target_port="dense_context",
            ),
            GraphEdge(
                source_node="bm",
                source_port="context",
                target_node="rrf",
                target_port="sparse_context",
            ),
        ],
    )
    with pytest.raises(GraphValidationError, match="single Knowledge Base"):
        validate_graph(mixed_graph, reg, mode="query")

    # 2. Wired chunks write sink rejected in mode="query"
    write_in_query = GraphDefinition(
        id="write_in_query_test",
        nodes=[
            GraphNode(id="ld", type="folder_loader"),
            GraphNode(id="ck", type="recursive_chunker"),
            GraphNode(id="emb", type="litellm_embedder"),
            GraphNode(id="st", type="lancedb_store", config={"table_name": "kb_one"}),
        ],
        edges=[
            GraphEdge(
                source_node="ld",
                source_port="documents",
                target_node="ck",
                target_port="documents",
            ),
            GraphEdge(
                source_node="ck", source_port="chunks", target_node="emb", target_port="chunks"
            ),
            GraphEdge(
                source_node="ck", source_port="chunks", target_node="st", target_port="chunks"
            ),
            GraphEdge(
                source_node="emb",
                source_port="embeddings",
                target_node="st",
                target_port="embeddings",
            ),
        ],
    )
    with pytest.raises(GraphValidationError, match="strictly read-only"):
        validate_graph(write_in_query, reg, mode="query")

    # 3. Missing KB raises FileNotFoundError for BOTH vector_retriever and bm25_retriever
    ctx = RunContext(
        run_id="r_miss",
        node_id="ret",
        emit=lambda _ev: None,
        store=store,
        default_lancedb_uri=str(lance_uri),
    )
    with pytest.raises(FileNotFoundError, match="does not exist"):
        asyncio.run(
            vector_retriever_run(
                inputs={"embeddings": {"vectors": [[0.1, 0.2]]}},
                config={"knowledge_base_id": "nope_kb"},
                ctx=ctx,
            )
        )
    with pytest.raises(FileNotFoundError, match="missing"):
        asyncio.run(
            bm25_retriever_run(
                inputs={"query": "anything"},
                config={"table_name": "missing_tbl"},
                ctx=ctx,
            )
        )


def test_partial_ingestion_failure_marks_needs_reconcile_and_recovers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    _app, client, store, _reg, lance_uri, headers = _make_app(tmp_path)
    c1, _cfg, _h = _chunk_payload(chunk_id="p1", asset_id="ap1", text="partial one")
    c2, _cfg2, _h2 = _chunk_payload(chunk_id="p2", asset_id="ap2", text="partial two")

    asyncio.run(_ingest(store, lance_uri, "sync_kb", [c1], workflow_id="pipe_a"))
    kb = store.get_knowledge_base_by_binding("lancedb", str(lance_uri), "sync_kb")
    assert kb is not None

    # A. SQLite revision write fails AFTER LanceDB upsert
    def _boom_rev(*_args, **_kwargs):
        raise RuntimeError("disk full during revision write")

    monkeypatch.setattr(store, "record_knowledge_base_revision", _boom_rev)
    with pytest.raises(KnowledgeBaseSyncError) as exc_info:
        asyncio.run(_ingest(store, lance_uri, "sync_kb", [c2], workflow_id="pipe_b"))
    assert exc_info.value.actual_chunk_count == 2
    assert store.get_knowledge_base(kb["id"])["sync_status"] == "needs_reconcile"

    # Reconcile recovers revision history and clears needs_reconcile
    monkeypatch.undo()
    rec_res = client.post(f"/knowledge-bases/{kb['id']}/reconcile", headers=headers)
    assert rec_res.status_code == 200, rec_res.text
    assert rec_res.json()["chunk_count"] == 2
    kb_after = store.get_knowledge_base(kb["id"])
    assert kb_after is not None and kb_after["sync_status"] == "ok"
    assert kb_after["active_revision"] == 2

    # B. LanceDB upsert raises partway -> reports actual storage state, never intended count
    async def _boom_upsert(self, _rows):
        raise RuntimeError("simulated mid-upsert crash")

    monkeypatch.setattr(LanceDBStore, "upsert", _boom_upsert)
    c3, _cfg3, _h3 = _chunk_payload(chunk_id="p3", asset_id="ap3", text="never committed")
    with pytest.raises(KnowledgeBaseSyncError) as exc2:
        asyncio.run(_ingest(store, lance_uri, "sync_kb", [c3], workflow_id="pipe_c"))
    assert exc2.value.actual_chunk_count == 2
    assert store.get_knowledge_base(kb["id"])["sync_status"] == "needs_reconcile"


def test_comparison_tracks_bm25_and_classifies_scope_and_cross_backend_ids(tmp_path: Path):
    _app, _client, store, _reg, lance_uri, _headers = _make_app(tmp_path)
    c1, _cfg, _h = _chunk_payload(chunk_id="cm1", asset_id="acm1", text="alpha doc")
    c2, _cfg2, _h2 = _chunk_payload(chunk_id="cm2", asset_id="acm2", text="beta doc")
    asyncio.run(_ingest(store, lance_uri, "kb_alpha", [c1], workflow_id="pipe_a"))
    asyncio.run(_ingest(store, lance_uri, "kb_beta", [c2], workflow_id="pipe_b"))

    g_same_a = GraphDefinition(
        id="cmp_a",
        nodes=[
            GraphNode(id="vr", type="vector_retriever", config={"table_name": "kb_alpha"}),
        ],
        edges=[],
    )
    g_same_b = GraphDefinition(
        id="cmp_b_same",
        nodes=[
            GraphNode(id="bm", type="bm25_retriever", config={"table_name": "kb_alpha"}),
        ],
        edges=[],
    )
    same_eval = evaluate_index_and_corpus_consistency(g_same_a, g_same_b, store, str(lance_uri))
    assert same_eval["comparison_scope"] == "workflow_only"
    assert same_eval["corpus_snapshot_consistent"] is True

    g_diff_b = GraphDefinition(
        id="cmp_b_diff",
        nodes=[
            GraphNode(id="bm", type="bm25_retriever", config={"table_name": "kb_beta"}),
        ],
        edges=[],
    )
    diff_eval = evaluate_index_and_corpus_consistency(g_same_a, g_diff_b, store, str(lance_uri))
    assert diff_eval["comparison_scope"] == "indexing_experiment"
    assert diff_eval["corpus_snapshot_consistent"] is False
    assert diff_eval["corpus_snapshot_state"] == "distinct_corpora"

    # Cross-backend same collection_name creates distinct logical KBs
    other_uri = str(tmp_path / "other_uri")
    kb1 = store.ensure_knowledge_base("lancedb", str(lance_uri), "shared_name")
    kb2 = store.ensure_knowledge_base("chroma", other_uri, "shared_name")
    assert kb1["id"] != kb2["id"]

    # Lock key sanity inside async loop
    async def _check_same_lock():
        return get_kb_mutation_lock("lancedb", str(lance_uri), "kb_alpha") is get_kb_mutation_lock(
            "LANCEDB", str(lance_uri), "kb_alpha"
        )

    assert asyncio.run(_check_same_lock()) is True

    # Asymmetric KB presence classifies as indexing_experiment
    g_no_kb = GraphDefinition(
        id="cmp_no_kb", nodes=[GraphNode(id="q", type="query_input")], edges=[]
    )
    asym = evaluate_index_and_corpus_consistency(g_same_a, g_no_kb, store, str(lance_uri))
    assert asym["comparison_scope"] == "indexing_experiment"


def test_review_fixes_frozen_reconcile_missing_vector_and_read_only_fts(tmp_path: Path):
    _app, client, store, reg, lance_uri, headers = _make_app(tmp_path)

    # 1. vector_retriever raises FileNotFoundError on missing table with NO index_record
    ctx = RunContext(
        run_id="r_miss_vr",
        node_id="vr",
        emit=lambda _ev: None,
        store=store,
        default_lancedb_uri=str(lance_uri),
    )
    with pytest.raises(FileNotFoundError, match="missing"):
        asyncio.run(
            vector_retriever_run(
                inputs={"embeddings": {"vectors": [[0.1, 0.2, 0.3, 0.4]]}},
                config={"table_name": "never_ingested_tbl"},
                ctx=ctx,
            )
        )

    # 2. bm25_retriever refuses lazy FTS creation on read-only queries
    raw_store = LanceDBStore(uri=str(lance_uri), table_name="no_fts_tbl")
    import lancedb

    db = lancedb.connect(str(lance_uri))
    db.create_table(
        "no_fts_tbl",
        data=[
            {
                "id": "r1",
                "vector": [0.1, 0.2, 0.3, 0.4],
                "text": "hello world",
                "asset_id": "a1",
                "source": "x.txt",
                "metadata": "{}",
            }
        ],
    )
    with pytest.raises(RuntimeError, match="does not have an FTS index"):
        asyncio.run(
            bm25_retriever_run(
                inputs={"query": "hello"},
                config={"table_name": "no_fts_tbl"},
                ctx=ctx,
            )
        )
    assert raw_store._open_existing_table_sync() is not None

    # 3. Reconcile on frozen KB refuses destructive drop when rows/dir disappear
    c1, _cfg, _h = _chunk_payload(chunk_id="frz1", asset_id="a_frz", text="frozen keep")
    asyncio.run(_ingest(store, lance_uri, "frz_rec_kb", [c1]))
    kb = store.get_knowledge_base_by_binding("lancedb", str(lance_uri), "frz_rec_kb")
    assert kb is not None
    client.post(f"/knowledge-bases/{kb['id']}/freeze", json={"frozen": True}, headers=headers)
    asyncio.run(LanceDBStore(uri=str(lance_uri), table_name="frz_rec_kb").drop_table())

    rec_res = client.post(f"/knowledge-bases/{kb['id']}/reconcile", headers=headers)
    assert rec_res.status_code == 409, rec_res.text
    assert store.get_knowledge_base(kb["id"]) is not None
    assert len(store.list_knowledge_base_revisions(kb["id"])) == 1


def test_review_fixes_validation_equiv_bypass_and_empty_chunker_blocked(tmp_path: Path):
    _app, _client, store, reg, lance_uri, _headers = _make_app(tmp_path)
    c1, _cfg, _h = _chunk_payload(chunk_id="v1", asset_id="av1", text="valid doc")
    asyncio.run(_ingest(store, lance_uri, "kb_equiv", [c1]))
    kb = store.get_knowledge_base_by_binding("lancedb", str(lance_uri), "kb_equiv")
    assert kb is not None

    # Single-KB workflow where vector_retriever uses knowledge_base_id and bm25 uses table_name
    equiv_graph = GraphDefinition(
        id="equiv_ok",
        nodes=[
            GraphNode(id="q", type="query_input"),
            GraphNode(id="emb", type="litellm_embedder"),
            GraphNode(
                id="vr",
                type="vector_retriever",
                config={"knowledge_base_id": kb["id"]},
            ),
            GraphNode(
                id="bm",
                type="bm25_retriever",
                config={"table_name": "kb_equiv"},
            ),
            GraphNode(id="rrf", type="hybrid_retriever"),
            GraphNode(
                id="ignored",
                type="bm25_retriever",
                config={"table_name": "other_kb", "__bypass__": True},
            ),
        ],
        edges=[
            GraphEdge(
                source_node="q", source_port="query", target_node="emb", target_port="query"
            ),
            GraphEdge(source_node="q", source_port="query", target_node="bm", target_port="query"),
            GraphEdge(
                source_node="q", source_port="query", target_node="ignored", target_port="query"
            ),
            GraphEdge(
                source_node="emb",
                source_port="embeddings",
                target_node="vr",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="vr",
                source_port="context",
                target_node="rrf",
                target_port="dense_context",
            ),
            GraphEdge(
                source_node="bm",
                source_port="context",
                target_node="rrf",
                target_port="sparse_context",
            ),
        ],
    )
    validate_graph(
        equiv_graph,
        reg,
        mode="query",
        store=store,
        default_lancedb_uri=str(lance_uri),
    )

    # Empty chunker_hash on ingest into a KB with a locked chunker_hash must raise
    c_no_hash = Chunk(
        asset_id="a_nh",
        modality=Modality.TEXT,
        location=ChunkLocation(start_char=0, end_char=5),
        text="nohash",
        metadata={"chunk_id": "nh1", "asset_id": "a_nh", "file_name": "x.txt"},
    )
    with pytest.raises(ValueError, match="did not supply a chunker_hash"):
        asyncio.run(_ingest(store, lance_uri, "kb_equiv", [c_no_hash], chunker_hash=""))


def test_review_fixes_reconcile_recovers_chunker_config_and_cross_backend_target(tmp_path: Path):
    _app, client, store, _reg, lance_uri, headers = _make_app(tmp_path)
    c1, cfg1, _h1 = _chunk_payload(
        chunk_id="rc1", asset_id="arc1", text="recover me", chunk_size=777
    )
    asyncio.run(_ingest(store, lance_uri, "recover_kb", [c1]))
    kb = store.get_knowledge_base_by_binding("lancedb", str(lance_uri), "recover_kb")
    assert kb is not None

    # Simulate missing revision history (first ingest succeeded in LanceDB + index_record only)
    with store._lock:
        store._conn.execute("DELETE FROM knowledge_base_revision WHERE kb_id = ?", (kb["id"],))
        store._conn.execute(
            "UPDATE knowledge_base SET active_revision = 0 WHERE id = ?", (kb["id"],)
        )
        store._conn.commit()

    rec_res = client.post(f"/knowledge-bases/{kb['id']}/reconcile", headers=headers)
    assert rec_res.status_code == 200, rec_res.text
    latest = store.get_latest_knowledge_base_revision(kb["id"])
    assert latest is not None
    assert latest["chunking"]["chunk_size"] == cfg1["chunk_size"]
    assert latest["chunking"].get("legacy") is not True
    assert latest["embedding"].get("legacy") is not True

    # Explicit backend/uri on reconcile must NOT silently redirect to a different KB's index_record
    other_uri = tmp_path / "other_dir"
    other_uri.mkdir()
    store.save_authorized_path(str(other_uri), kind="directory")
    miss_res = client.post(
        f"/indices/recover_kb/reconcile?backend=lancedb&uri={other_uri}",
        headers=headers,
    )
    assert miss_res.status_code == 200, miss_res.text
    # Original index_record MUST remain intact!
    assert store.get_index_record("recover_kb") is not None
