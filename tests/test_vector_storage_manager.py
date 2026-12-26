"""Tests for pluggable vector storage management, consistency, locking, and isolation."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from engine.contracts import (
    UNIDENTIFIED_ASSET_ID,
    Chunk,
    ChunkLocation,
    Modality,
    VectorStoreCapabilities,
    VectorStoreDeleteResult,
    VectorStoreDescriptor,
    VectorStoreDocumentSummary,
    VectorStoreInterface,
    VectorStoreStats,
)
from engine.registry import NodeRegistry, RunContext
from engine.server import create_app
from engine.store import RunStore
from engine.vector_store_registry import (
    register_vector_store_backend,
    unregister_vector_store_backend,
)
from nodes import register_core_nodes, register_stub_nodes
from nodes.vector_store import LanceDBStore, lancedb_store_run


def _make_app_and_client(tmp_path: Path):
    db_path = tmp_path / "test.db"
    lance_uri = tmp_path / "lancedb"
    lance_uri.mkdir(parents=True, exist_ok=True)
    store = RunStore(db_path, default_lancedb_uri=str(lance_uri))
    reg = NodeRegistry()
    register_core_nodes(reg)
    register_stub_nodes(reg)
    app = create_app(
        store=store,
        registry=reg,
        auth_token="vs-tok",
        main_secret="vs-main",
        default_lancedb_uri=str(lance_uri),
    )
    client = TestClient(app)
    headers = {"Authorization": "Bearer vs-tok"}
    return app, client, store, lance_uri, headers


def _make_chunk(
    chunk_id: str,
    asset_id: str,
    text: str,
    source: str,
    file_name: str,
) -> Chunk:
    return Chunk(
        asset_id=asset_id,
        modality=Modality.TEXT,
        location=ChunkLocation(start_char=0, end_char=len(text)),
        text=text,
        metadata={
            "chunk_id": chunk_id,
            "asset_id": asset_id,
            "source": source,
            "file_name": file_name,
        },
    )


async def _ingest_chunks(
    store: RunStore, lance_uri: Path, table: str, chunks: list[Chunk], model="test/emb", dim=4
):
    ctx = RunContext(
        run_id="r-ing",
        node_id="st_ing",
        emit=lambda ev: None,
        store=store,
        default_lancedb_uri=str(lance_uri),
    )
    vecs = [[float((i + 1) * 0.1)] * dim for i in range(len(chunks))]
    await lancedb_store_run(
        inputs={
            "chunks": chunks,
            "embeddings": {
                "vectors": vecs,
                "fingerprint": {
                    "modality": "text",
                    "embedder_model": model,
                    "dimension": dim,
                    "chunker_hash": "hash1",
                    "prefix_scheme": "",
                },
            },
        },
        config={"uri": str(lance_uri), "table_name": table},
        ctx=ctx,
    )


def test_lancedb_multi_doc_ingest_syncs_true_counts_and_keeps_duplicate_filenames_separate(
    tmp_path: Path,
):
    app, client, store, lance_uri, headers = _make_app_and_client(tmp_path)
    # Two distinct asset_ids sharing the EXACT SAME filename and source path!
    asyncio.run(
        _ingest_chunks(
            store,
            lance_uri,
            "knowledge",
            [
                _make_chunk(
                    "c1", "asset_aaa", "First version chunk 1", "D:/report.pdf", "report.pdf"
                ),
                _make_chunk(
                    "c2", "asset_aaa", "First version chunk 2", "D:/report.pdf", "report.pdf"
                ),
            ],
        )
    )
    asyncio.run(
        _ingest_chunks(
            store,
            lance_uri,
            "knowledge",
            [
                _make_chunk(
                    "c3", "asset_bbb", "Second version chunk 1", "D:/report.pdf", "report.pdf"
                ),
            ],
        )
    )

    rec = store.get_index_record("knowledge")
    assert rec is not None
    assert rec["backend"] == "lancedb"
    assert rec["document_count"] == 2
    assert rec["chunk_count"] == 3

    docs_res = client.get("/indices/knowledge/documents", headers=headers)
    assert docs_res.status_code == 200, docs_res.text
    body = docs_res.json()
    assert body["total_documents"] == 2
    assert body["total_chunks"] == 3
    assert body["drift_detected"] is False
    ids = {d["asset_id"]: d["chunk_count"] for d in body["documents"]}
    assert ids == {"asset_aaa": 2, "asset_bbb": 1}

    # Seed node cache to verify deletion clears it.
    app.state.node_cache["k1"] = {"answer": "stale"}
    app.state.node_cache_timings["k1"] = 1.0

    # Delete ONLY asset_aaa; asset_bbb with same filename must remain untouched!
    del_res = client.post(
        "/indices/knowledge/documents/delete",
        json={"asset_ids": ["asset_aaa"]},
        headers=headers,
    )
    assert del_res.status_code == 200, del_res.text
    dbody = del_res.json()
    assert dbody["success"] is True
    assert dbody["sync_status"] == "ok"
    assert dbody["deleted_chunks"] == 2
    assert dbody["remaining_chunks"] == 1
    assert dbody["remaining_documents"] == 1
    assert dbody["dropped_collection"] is False
    assert len(app.state.node_cache) == 0

    rec_after = store.get_index_record("knowledge")
    assert rec_after is not None
    assert rec_after["document_count"] == 1
    assert rec_after["chunk_count"] == 1

    # Predicate injection attempt deletes zero rows
    inj_res = client.post(
        "/indices/knowledge/documents/delete",
        json={"asset_ids": ["x' OR '1'='1"]},
        headers=headers,
    )
    assert inj_res.status_code == 200
    assert inj_res.json()["deleted_chunks"] == 0
    assert inj_res.json()["remaining_chunks"] == 1

    # Deleting the final remaining document auto-drops collection and removes SQLite record
    last_del = client.post(
        "/indices/knowledge/documents/delete",
        json={"asset_ids": ["asset_bbb"]},
        headers=headers,
    )
    assert last_del.status_code == 200
    assert last_del.json()["dropped_collection"] is True
    assert store.get_index_record("knowledge") is None


def test_unidentified_and_metadata_only_legacy_chunks_are_handled_explicitly(tmp_path: Path):
    _app, client, store, lance_uri, headers = _make_app_and_client(tmp_path)
    ls = LanceDBStore(uri=str(lance_uri), table_name="legacy_mix")
    asyncio.run(
        ls.upsert(
            [
                {
                    "id": "real_1",
                    "vector": [0.1, 0.2, 0.3, 0.4],
                    "text": "Normal chunk",
                    "asset_id": "asset_real",
                    "source": "D:/real.pdf",
                    "metadata": json.dumps({"asset_id": "asset_real", "file_name": "real.pdf"}),
                },
                {
                    "id": "meta_only_1",
                    "vector": [0.2, 0.2, 0.3, 0.4],
                    "text": "Metadata-only asset_id chunk",
                    "asset_id": "",
                    "source": "D:/old.md",
                    "metadata": json.dumps({"asset_id": "asset_meta_only", "file_name": "old.md"}),
                },
                {
                    "id": "unid_1",
                    "vector": [0.3, 0.2, 0.3, 0.4],
                    "text": "Completely unidentified legacy chunk",
                    "asset_id": "",
                    "source": "D:/orphan.txt",
                    "metadata": json.dumps({"file_name": "orphan.txt"}),
                },
            ]
        )
    )
    store.save_index_record(
        collection_name="legacy_mix",
        embedder_model="test/emb",
        dimension=4,
        chunker_hash="h",
        status="fresh",
        document_count=1,
        chunk_count=1,
        uri=str(lance_uri),
        backend="lancedb",
    )

    docs_res = client.get("/indices/legacy_mix/documents", headers=headers)
    assert docs_res.status_code == 200
    body = docs_res.json()
    assert body["drift_detected"] is True
    assert body["unidentified_chunk_count"] == 1
    by_id = {d["asset_id"]: d for d in body["documents"]}
    assert "asset_real" in by_id
    assert "asset_meta_only" in by_id
    assert UNIDENTIFIED_ASSET_ID in by_id
    assert by_id[UNIDENTIFIED_ASSET_ID]["is_unidentified"] is True
    assert by_id[UNIDENTIFIED_ASSET_ID]["chunk_count"] == 1

    # Delete ONLY unidentified legacy chunks
    del_unid = client.post(
        "/indices/legacy_mix/documents/delete",
        json={"asset_ids": [UNIDENTIFIED_ASSET_ID]},
        headers=headers,
    )
    assert del_unid.status_code == 200
    assert del_unid.json()["deleted_chunks"] == 1
    assert del_unid.json()["remaining_unidentified_chunks"] == 0
    assert del_unid.json()["remaining_documents"] == 2

    # Delete metadata-only legacy chunk
    del_meta = client.post(
        "/indices/legacy_mix/documents/delete",
        json={"asset_ids": ["asset_meta_only"]},
        headers=headers,
    )
    assert del_meta.status_code == 200
    assert del_meta.json()["deleted_chunks"] == 1
    assert del_meta.json()["remaining_documents"] == 1
    assert del_meta.json()["remaining_chunks"] == 1


def test_partial_sqlite_failure_never_claims_success_and_reconcile_recovers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    _app, client, store, lance_uri, headers = _make_app_and_client(tmp_path)
    asyncio.run(
        _ingest_chunks(
            store,
            lance_uri,
            "sync_test",
            [
                _make_chunk("s1", "a1", "doc 1", "D:/1.md", "1.md"),
                _make_chunk("s2", "a2", "doc 2", "D:/2.md", "2.md"),
            ],
        )
    )

    def _boom_counts(*_args, **_kwargs):
        raise RuntimeError("simulated sqlite lock")

    monkeypatch.setattr(store, "update_index_counts", _boom_counts)
    res = client.post(
        "/indices/sync_test/documents/delete",
        json={"asset_ids": ["a1"]},
        headers=headers,
    )
    assert res.status_code == 500
    body = res.json()
    assert body["success"] is False
    assert body["sync_status"] == "partial_failure"
    assert body["reconcile_available"] is True
    assert body["deleted_chunks"] == 1
    assert body["remaining_chunks"] == 1
    assert "simulated sqlite lock" in body["sync_error"]

    # Restore SQLite and run explicit reconciliation -> repairs drift from actual LanceDB state
    monkeypatch.undo()
    rec_res = client.post("/indices/sync_test/reconcile", headers=headers)
    assert rec_res.status_code == 200
    assert rec_res.json()["action"] == "updated_counts"
    assert rec_res.json()["document_count"] == 1
    assert rec_res.json()["chunk_count"] == 1
    assert store.get_index_record("sync_test")["chunk_count"] == 1

    # Partial failure on collection drop
    def _boom_del(*_args, **_kwargs):
        raise RuntimeError("simulated sqlite delete failure")

    monkeypatch.setattr(store, "delete_index_record", _boom_del)
    drop_res = client.delete("/indices/sync_test", headers=headers)
    assert drop_res.status_code == 500
    assert drop_res.json()["success"] is False
    assert drop_res.json()["dropped_collection"] is True
    assert drop_res.json()["sync_status"] == "partial_failure"

    monkeypatch.undo()
    rec_after = client.post("/indices/sync_test/reconcile", headers=headers)
    assert rec_after.status_code == 200
    assert rec_after.json()["action"] == "removed_missing_or_empty"
    assert store.get_index_record("sync_test") is None


def test_orphan_discovery_uri_isolation_and_clear_preserves_non_vector_data(tmp_path: Path):
    _app, client, store, lance_uri, headers = _make_app_and_client(tmp_path)
    unrelated_uri = tmp_path / "unrelated_other_db"
    unrelated_uri.mkdir()

    # Create a registered collection + an unregistered orphan at authorized default URI
    asyncio.run(
        _ingest_chunks(
            store, lance_uri, "reg_col", [_make_chunk("r1", "a_reg", "reg", "D:/r.md", "r.md")]
        )
    )
    orphan_store = LanceDBStore(uri=str(lance_uri), table_name="orphan_col")
    asyncio.run(
        orphan_store.upsert(
            [
                {
                    "id": "o1",
                    "vector": [0.1, 0.2, 0.3, 0.4],
                    "text": "orphan",
                    "asset_id": "a_orph",
                    "source": "D:/o.md",
                    "metadata": json.dumps({"asset_id": "a_orph", "file_name": "o.md"}),
                }
            ]
        )
    )

    # Create an unrelated table OUTSIDE the authorized storage URI
    external_store = LanceDBStore(uri=str(unrelated_uri), table_name="external_secret")
    asyncio.run(
        external_store.upsert(
            [
                {
                    "id": "e1",
                    "vector": [0.1, 0.2, 0.3, 0.4],
                    "text": "do not touch",
                    "asset_id": "a_ext",
                    "source": "D:/ext.md",
                    "metadata": json.dumps({"asset_id": "a_ext", "file_name": "ext.md"}),
                }
            ]
        )
    )

    # Save non-vector SQLite data that MUST survive clear-all
    store.save_workflow(
        workflow_id="wf_keep",
        name="Keep Me",
        graph={"id": "wf_keep", "name": "Keep Me", "nodes": [], "edges": []},
        mode="query",
    )
    store.create_run("run_keep", workflow_id="wf_keep", graph_snapshot={"nodes": [], "edges": []})
    store.save_provider_profile(
        profile_id="prof_keep", provider="ollama", base_url="http://127.0.0.1:11434"
    )

    # Listing with include_unregistered discovers orphan_col at default URI, NOT external_secret!
    list_res = client.get("/indices?include_unregistered=true", headers=headers)
    assert list_res.status_code == 200
    names = {i["collection_name"]: i["record_state"] for i in list_res.json()}
    assert names == {"reg_col": "registered", "orphan_col": "unregistered"}

    # Explicit unauthorized URI must be rejected (403)
    bad_clear = client.post(
        "/indices/clear",
        json={"confirm": True, "uri": str(unrelated_uri)},
        headers=headers,
    )
    assert bad_clear.status_code == 403

    # Missing confirm=true must be rejected (400)
    no_confirm = client.post("/indices/clear", json={"confirm": False}, headers=headers)
    assert no_confirm.status_code == 400

    # Clear-all wipes reg_col and orphan_col, leaves external_secret and SQLite app data untouched!
    clear_res = client.post(
        "/indices/clear",
        json={"confirm": True, "include_unregistered": True},
        headers=headers,
    )
    assert clear_res.status_code == 200, clear_res.text
    cbody = clear_res.json()
    assert cbody["success"] is True
    cleared_names = {c["collection_name"] for c in cbody["cleared_collections"]}
    assert cleared_names == {"reg_col", "orphan_col"}

    assert external_store._table_exists() is True
    assert store.get_workflow("wf_keep") is not None
    assert store.get_run("run_keep") is not None
    assert store.get_provider_profile("prof_keep") is not None


def test_concurrency_blocks_destructive_ops_while_run_or_swap_active(tmp_path: Path):
    app, client, store, lance_uri, headers = _make_app_and_client(tmp_path)
    asyncio.run(
        _ingest_chunks(
            store, lance_uri, "busy_col", [_make_chunk("b1", "a1", "hello", "D:/a.md", "a.md")]
        )
    )

    class _FakePendingTask:
        def done(self) -> bool:
            return False

    app.state.active_tasks["run_active_1"] = _FakePendingTask()  # type: ignore[assignment]
    try:
        assert (
            client.post(
                "/indices/busy_col/documents/delete",
                json={"asset_ids": ["a1"]},
                headers=headers,
            ).status_code
            == 409
        )
        assert client.delete("/indices/busy_col", headers=headers).status_code == 409
        assert (
            client.post("/indices/clear", json={"confirm": True}, headers=headers).status_code
            == 409
        )
    finally:
        app.state.active_tasks.pop("run_active_1", None)

    app.state.active_swap_starts = 1
    try:
        assert client.delete("/indices/busy_col", headers=headers).status_code == 409
    finally:
        app.state.active_swap_starts = 0

    # Once idle, deletion succeeds normally
    ok_res = client.delete("/indices/busy_col", headers=headers)
    assert ok_res.status_code == 200
    assert ok_res.json()["success"] is True


def test_pluggable_backends_and_unsupported_capabilities_return_501(tmp_path: Path):
    _app, client, store, _lance_uri, headers = _make_app_and_client(tmp_path)

    class _MinimalReadOnlyStore(VectorStoreInterface):
        async def upsert(self, rows: list[dict[str, Any]]) -> None:
            return None

        async def query(self, vector: list[float], k: int, filter: dict[str, Any] | None = None):
            return []

        async def delete(self, filter: dict[str, Any]) -> None:
            return None

        async def describe(self) -> VectorStoreDescriptor:
            return VectorStoreDescriptor(dimension=4, metric="cosine", row_count=0)

    class _MinimalBackend:
        backend_id = "minimal_ro"
        display_name = "Minimal Read-Only DB"
        capabilities = VectorStoreCapabilities(
            list_documents=False,
            delete_documents=False,
            browse_chunks=False,
            drop_collection=False,
            reconcile=False,
            requires_local_uri=False,
        )

        def validate_uri(self, raw_uri: str, *, store: Any, default_uri: str) -> str:
            return raw_uri

        def list_collections(self, uri: str) -> set[str]:
            return {"ro_col"}

        def open_store(self, uri: str, collection_name: str) -> VectorStoreInterface:
            return _MinimalReadOnlyStore()

        async def drop_collection(self, uri: str, collection_name: str) -> bool:
            return False

    class _FakeManageableStore(_MinimalReadOnlyStore):
        def __init__(self, colls: dict[str, list[dict[str, Any]]], name: str):
            self._colls = colls
            self._name = name

        async def stats(self) -> VectorStoreStats:
            rows = self._colls.get(self._name, [])
            return VectorStoreStats(
                table_exists=self._name in self._colls,
                document_count=len({r["asset_id"] for r in rows}),
                chunk_count=len(rows),
                dimension=4,
            )

        async def list_documents(self, *, query: str = "", max_scan: int = 10_000):
            rows = self._colls.get(self._name, [])
            docs = [
                VectorStoreDocumentSummary(
                    asset_id=r["asset_id"],
                    file_name=r["file_name"],
                    source=r["source"],
                    chunk_count=1,
                )
                for r in rows
            ]
            return docs, len(rows), 0, False

        async def delete_documents(self, asset_ids: list[str]) -> VectorStoreDeleteResult:
            rows = self._colls.get(self._name, [])
            kept = [r for r in rows if r["asset_id"] not in set(asset_ids)]
            deleted = len(rows) - len(kept)
            dropped = len(kept) == 0
            if dropped:
                self._colls.pop(self._name, None)
            else:
                self._colls[self._name] = kept
            st = VectorStoreStats(
                table_exists=not dropped,
                document_count=len({r["asset_id"] for r in kept}),
                chunk_count=len(kept),
                dimension=4,
            )
            return VectorStoreDeleteResult(
                deleted_chunks=deleted,
                remaining_chunks=len(kept),
                remaining_documents=st.document_count,
                dropped_collection=dropped,
                stats=st,
            )

    fake_colls: dict[str, list[dict[str, Any]]] = {
        "fake_col": [
            {"asset_id": "fa1", "file_name": "a.md", "source": "mem://a.md"},
            {"asset_id": "fa2", "file_name": "b.md", "source": "mem://b.md"},
        ]
    }

    class _FakeBackend:
        backend_id = "fake_db"
        display_name = "Fake Vector DB"
        capabilities = VectorStoreCapabilities(
            list_documents=True,
            delete_documents=True,
            browse_chunks=False,
            drop_collection=True,
            reconcile=True,
            requires_local_uri=False,
        )

        def validate_uri(self, raw_uri: str, *, store: Any, default_uri: str) -> str:
            if not raw_uri.startswith("mem://"):
                raise PermissionError("Unauthorized fake_db URI")
            return raw_uri

        def list_collections(self, uri: str) -> set[str]:
            return set(fake_colls.keys())

        def open_store(self, uri: str, collection_name: str) -> VectorStoreInterface:
            return _FakeManageableStore(fake_colls, collection_name)

        async def drop_collection(self, uri: str, collection_name: str) -> bool:
            return fake_colls.pop(collection_name, None) is not None

    register_vector_store_backend(_MinimalBackend(), replace=True)
    register_vector_store_backend(_FakeBackend(), replace=True)
    try:
        backends = {b["id"] for b in client.get("/vector-stores/backends", headers=headers).json()}
        assert {"lancedb", "minimal_ro", "fake_db"}.issubset(backends)

        store.save_index_record(
            collection_name="ro_col",
            embedder_model="x",
            dimension=4,
            chunker_hash="h",
            uri="ro://local",
            backend="minimal_ro",
        )
        assert client.get("/indices/ro_col/documents", headers=headers).status_code == 501
        assert client.get("/indices/ro_col/chunks", headers=headers).status_code == 501
        assert (
            client.post(
                "/indices/ro_col/documents/delete",
                json={"asset_ids": ["a"]},
                headers=headers,
            ).status_code
            == 501
        )
        assert client.delete("/indices/ro_col", headers=headers).status_code == 501
        assert client.post("/indices/ro_col/reconcile", headers=headers).status_code == 501

        # Unknown backend returns 400
        assert (
            client.get("/indices/nope/documents?backend=unknown_xyz", headers=headers).status_code
            == 400
        )

        # Fake backend routes completely independently of LanceDB
        store.save_index_record(
            collection_name="fake_col",
            embedder_model="x",
            dimension=4,
            chunker_hash="h",
            uri="mem://cluster1",
            document_count=2,
            chunk_count=2,
            backend="fake_db",
        )
        fd = client.get("/indices/fake_col/documents", headers=headers)
        assert fd.status_code == 200
        assert fd.json()["backend"] == "fake_db"
        assert fd.json()["total_documents"] == 2
        del_fd = client.post(
            "/indices/fake_col/documents/delete",
            json={"asset_ids": ["fa1"]},
            headers=headers,
        )
        assert del_fd.status_code == 200
        assert del_fd.json()["remaining_documents"] == 1
        assert store.get_index_record("fake_col")["document_count"] == 1
    finally:
        unregister_vector_store_backend("minimal_ro")
        unregister_vector_store_backend("fake_db")


def test_legacy_sqlite_index_record_migrates_backend_column(tmp_path: Path):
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
            status TEXT NOT NULL DEFAULT 'fresh',
            document_count INTEGER DEFAULT 0,
            chunk_count INTEGER DEFAULT 0,
            updated_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        INSERT INTO index_record VALUES (
            'knowledge', NULL, 'knowledge', 'ollama/nomic',
            768, 'h1', 'fresh', 1, 5, '2026-01-01T00:00:00+00:00'
        )
        """
    )
    conn.commit()
    conn.close()

    store = RunStore(db_path, default_lancedb_uri=str(tmp_path / "lancedb"))
    rec = store.get_index_record("knowledge")
    assert rec is not None
    assert rec["backend"] == "lancedb"
    assert rec["prefix_scheme"] == ""


def test_ensure_builtin_vector_store_backends_concurrent_cold_start():
    import concurrent.futures

    import engine.vector_store_registry as vs_reg

    saved_loaded = vs_reg._BUILTINS_LOADED
    saved_backends = dict(vs_reg._BACKENDS)
    try:
        with vs_reg._LOCK:
            vs_reg._BACKENDS.clear()
            vs_reg._BUILTINS_LOADED = False

        def _worker(_i: int):
            vs_reg.ensure_builtin_vector_store_backends()
            return vs_reg.get_vector_store_backend("lancedb").backend_id

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(_worker, range(16)))
        assert results == ["lancedb"] * 16
        assert vs_reg._BUILTINS_LOADED is True
    finally:
        with vs_reg._LOCK:
            vs_reg._BACKENDS.clear()
            vs_reg._BACKENDS.update(saved_backends)
            vs_reg._BUILTINS_LOADED = saved_loaded


def test_missing_local_uri_is_not_created_and_delete_returns_404_while_reconcile_cleans(
    tmp_path: Path,
):
    _app, client, store, _lance_uri, headers = _make_app_and_client(tmp_path)
    missing_dir = tmp_path / "does_not_exist_lancedb"
    assert not missing_dir.exists()
    store.save_authorized_path(str(missing_dir), kind="directory")
    store.save_index_record(
        collection_name="ghost_col",
        embedder_model="test/emb",
        dimension=4,
        chunker_hash="h1",
        status="fresh",
        document_count=1,
        chunk_count=3,
        uri=str(missing_dir),
        backend="lancedb",
    )

    del_res = client.post(
        "/indices/ghost_col/documents/delete",
        json={"asset_ids": ["a1"]},
        headers=headers,
    )
    assert del_res.status_code == 404, del_res.text
    assert not missing_dir.exists()
    assert store.get_index_record("ghost_col") is not None

    rec_res = client.post("/indices/ghost_col/reconcile", headers=headers)
    assert rec_res.status_code == 200, rec_res.text
    assert rec_res.json()["action"] == "removed_missing_or_empty"
    assert not missing_dir.exists()
    assert store.get_index_record("ghost_col") is None


def test_legacy_status_preserved_after_delete_and_reconcile(tmp_path: Path):
    _app, client, store, lance_uri, headers = _make_app_and_client(tmp_path)
    ls = LanceDBStore(uri=str(lance_uri), table_name="legacy_keep")
    asyncio.run(
        ls.upsert(
            [
                {
                    "id": "lk1",
                    "vector": [0.1, 0.2, 0.3, 0.4],
                    "text": "first",
                    "asset_id": "asset_1",
                    "source": "D:/1.md",
                    "metadata": json.dumps({"asset_id": "asset_1", "file_name": "1.md"}),
                },
                {
                    "id": "lk2",
                    "vector": [0.2, 0.2, 0.3, 0.4],
                    "text": "second",
                    "asset_id": "asset_2",
                    "source": "D:/2.md",
                    "metadata": json.dumps({"asset_id": "asset_2", "file_name": "2.md"}),
                },
            ]
        )
    )
    store.save_index_record(
        collection_name="legacy_keep",
        embedder_model="unknown",
        dimension=4,
        chunker_hash="legacy",
        status="legacy",
        document_count=2,
        chunk_count=2,
        uri=str(lance_uri),
        backend="lancedb",
    )

    del_res = client.post(
        "/indices/legacy_keep/documents/delete",
        json={"asset_ids": ["asset_1"]},
        headers=headers,
    )
    assert del_res.status_code == 200, del_res.text
    assert store.get_index_record("legacy_keep")["status"] == "legacy"

    rec_res = client.post("/indices/legacy_keep/reconcile", headers=headers)
    assert rec_res.status_code == 200, rec_res.text
    assert store.get_index_record("legacy_keep")["status"] == "legacy"


def test_uri_scoped_clear_ignores_unrelated_unauthorized_uri_record(tmp_path: Path):
    _app, client, store, lance_uri, headers = _make_app_and_client(tmp_path)
    asyncio.run(
        _ingest_chunks(
            store, lance_uri, "scoped_col", [_make_chunk("s1", "a1", "ok", "D:/a.md", "a.md")]
        )
    )
    unauth_dir = tmp_path / "unauth_external"
    store.save_index_record(
        collection_name="other_unauth_col",
        embedder_model="test/emb",
        dimension=4,
        chunker_hash="h",
        status="fresh",
        document_count=1,
        chunk_count=1,
        uri=str(unauth_dir),
        backend="lancedb",
    )

    res = client.post(
        "/indices/clear",
        json={"confirm": True, "uri": str(lance_uri), "include_unregistered": True},
        headers=headers,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["success"] is True
    assert {c["collection_name"] for c in body["cleared_collections"]} == {"scoped_col"}
    assert store.get_index_record("scoped_col") is None
    assert store.get_index_record("other_unauth_col") is not None


def test_cross_backend_orphan_discovery_and_clear_do_not_pass_lancedb_uri(tmp_path: Path):
    _app, client, store, lance_uri, headers = _make_app_and_client(tmp_path)
    seen_uris: list[str] = []

    class _OtherLocalBackend:
        backend_id = "other_local"
        display_name = "Other Local DB"
        capabilities = VectorStoreCapabilities(
            list_documents=True,
            delete_documents=True,
            browse_chunks=False,
            drop_collection=True,
            reconcile=True,
            requires_local_uri=True,
        )

        def validate_uri(self, raw_uri: str, *, store: Any, default_uri: str) -> str:
            seen_uris.append(raw_uri)
            return raw_uri

        def list_collections(self, uri: str) -> set[str]:
            seen_uris.append(uri)
            return {"other_orphan"}

        def open_store(self, uri: str, collection_name: str):
            raise AssertionError("Should not open other_local store for LanceDB URI")

        async def drop_collection(self, uri: str, collection_name: str) -> bool:
            seen_uris.append(uri)
            return True

    register_vector_store_backend(_OtherLocalBackend(), replace=True)
    try:
        list_res = client.get("/indices?include_unregistered=true", headers=headers)
        assert list_res.status_code == 200, list_res.text
        assert str(lance_uri) not in seen_uris
        assert "other_orphan" not in {i["collection_name"] for i in list_res.json()}

        clear_res = client.post(
            "/indices/clear",
            json={"confirm": True, "include_unregistered": True},
            headers=headers,
        )
        assert clear_res.status_code == 200, clear_res.text
        assert str(lance_uri) not in seen_uris
    finally:
        unregister_vector_store_backend("other_local")


def test_omit_vectors_from_trace_handles_tuples_and_compact_database_reports_busy(tmp_path: Path):
    from engine.store import _omit_vectors_from_trace

    sample = ({"id": "1", "vector": tuple(0.1 for _ in range(32))},)
    cleaned = _omit_vectors_from_trace(sample)
    assert isinstance(cleaned, list)
    assert cleaned[0]["vector"] == {"__vector_omitted__": True, "dimension": 32}

    mem_store = RunStore(":memory:")
    mem_stats = mem_store.compact_database()
    assert mem_stats["checkpoint_busy"] is False
    assert mem_stats["before_bytes"] == 0
    assert mem_stats["after_bytes"] == 0

    file_store = RunStore(tmp_path / "compact.db", default_lancedb_uri=str(tmp_path / "lancedb"))
    file_stats = file_store.compact_database()
    assert isinstance(file_stats["checkpoint_busy"], bool)
    assert file_stats["reclaimed_bytes"] >= 0


def test_delete_column_values_in_batches_chunks_over_200_ids():
    calls: list[str] = []

    class _FakeTable:
        def delete(self, predicate: str) -> None:
            calls.append(predicate)

    ids = [f"id_{i}" for i in range(250)]
    LanceDBStore._delete_column_values_in_batches(_FakeTable(), "asset_id", ids, batch_size=200)
    assert len(calls) == 2
    assert calls[0].startswith("asset_id IN ('id_0',")
    assert "'id_199'" in calls[0]
    assert "'id_200'" not in calls[0]
    assert calls[1].startswith("asset_id IN ('id_200',")
    assert "'id_249'" in calls[1]
