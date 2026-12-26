"""Unit tests verifying lean-desktop-memory optimizations (MEM-01..MEM-08)."""

from __future__ import annotations

from pathlib import Path

from engine.comparison_evaluators import BoundedTokenCache
from engine.wrapper import BoundedNodeCache
from nodes.loader import FolderLoaderConfig, _load_folder_sync


class TestBoundedTokenCache:
    def test_enforces_max_entries_and_lru_eviction(self) -> None:
        cache = BoundedTokenCache(max_entries=2, max_bytes=1024)
        cache["a"] = (frozenset({"a"}), b"1")
        cache["b"] = (frozenset({"b"}), b"2")
        # Touch 'a' so 'b' becomes least-recently used
        assert cache.get("a") is not None
        cache["c"] = (frozenset({"c"}), b"3")
        assert len(cache) == 2
        assert "a" in cache
        assert "b" not in cache
        assert "c" in cache

    def test_enforces_byte_budget_and_skips_oversized_entries(self) -> None:
        cache = BoundedTokenCache(max_entries=10, max_bytes=10)
        cache["123456"] = (frozenset({"1"}), b"1")
        assert len(cache) == 1
        # Oversized single entry is ignored without wiping existing valid entries
        cache["x" * 20] = (frozenset({"x"}), b"x")
        assert "123456" in cache
        # Adding another 6-byte entry evicts the first to stay <= 10 bytes
        cache["abcdef"] = (frozenset({"a"}), b"a")
        assert len(cache) == 1
        assert "abcdef" in cache
        assert "123456" not in cache


class TestBoundedNodeCacheCleanup:
    def test_entry_json_duplicate_map_removed(self) -> None:
        cache = BoundedNodeCache(max_entries=10, max_bytes=1024)
        assert not hasattr(cache, "entry_json")
        ok = cache.put("k1", {"answer": "ok"}, byte_size=16)
        assert ok is True
        assert cache["k1"] == {"answer": "ok"}


class TestFolderLoaderByteBudget:
    def test_max_total_bytes_caps_cumulative_folder_reads(self, tmp_path: Path) -> None:
        for idx in range(3):
            (tmp_path / f"doc_{idx}.txt").write_text("a" * 800, encoding="utf-8")

        cfg = FolderLoaderConfig(
            folder_path=str(tmp_path),
            max_file_bytes=2048,
            max_total_bytes=1700,
        )
        docs, warnings = _load_folder_sync(cfg, [tmp_path])
        assert len(docs) == 2
        assert any("max_total_bytes" in w for w in warnings)


class TestVectorProjectionAndTraceCompaction:
    def test_lancedb_query_and_fts_omit_raw_vector_arrays(self, tmp_path: Path) -> None:
        import asyncio
        import json

        from nodes.vector_store import LanceDBStore

        uri = tmp_path / "lancedb"
        store = LanceDBStore(uri=str(uri), table_name="lean_test")
        vec = [0.01 * (i + 1) for i in range(32)]
        asyncio.run(
            store.upsert(
                [
                    {
                        "id": "c1",
                        "vector": vec,
                        "text": "lean memory desktop optimization vector search",
                        "asset_id": "a1",
                        "source": "D:/doc.md",
                        "metadata": json.dumps({"asset_id": "a1", "file_name": "doc.md"}),
                    }
                ]
            )
        )
        rows = asyncio.run(store.query(vec, k=2))
        assert len(rows) == 1
        assert "vector" not in rows[0]
        assert "_distance" in rows[0]
        assert rows[0]["text"].startswith("lean memory")

        fts_rows = asyncio.run(store.search_fts("optimization", k=2))
        assert len(fts_rows) == 1
        assert "vector" not in fts_rows[0]
        assert "bm25_score" in fts_rows[0]

    def test_write_node_run_omits_bulky_vectors_even_with_pre_json(self, tmp_path: Path) -> None:
        import json

        from engine.store import RunStore

        db_path = tmp_path / "trace.db"
        store = RunStore(db_path)
        store.create_run("r1", graph_snapshot={"nodes": [], "edges": []})
        big_vec = [0.1234567] * 512
        outputs = {
            "embeddings": {"vectors": [big_vec, big_vec], "fingerprint": {"dimension": 512}},
            "context": [{"id": "c1", "text": "hello", "vector": big_vec}],
        }
        pre_json = json.dumps(outputs, separators=(",", ":"))
        store.write_node_run(
            node_run_id="nr1",
            run_id="r1",
            node_id="emb",
            cache_key="k1",
            inputs={"query": "hi"},
            outputs=outputs,
            duration_ms=1.0,
            outputs_json=pre_json,
        )
        stored = store.get_node_runs("r1")[0]
        assert len(stored["outputs"]) < 400
        parsed = json.loads(stored["outputs"])
        assert parsed["embeddings"]["vectors"] == {
            "__vectors_omitted__": True,
            "count": 2,
            "dimension": 512,
        }
        assert parsed["context"][0]["vector"] == {"__vector_omitted__": True, "dimension": 512}
        assert parsed["context"][0]["text"] == "hello"

    def test_storage_compact_endpoint_and_active_run_guard(self, tmp_path: Path) -> None:
        from fastapi.testclient import TestClient

        from engine.registry import NodeRegistry
        from engine.server import create_app
        from engine.store import RunStore

        store = RunStore(tmp_path / "compact.db", default_lancedb_uri=str(tmp_path / "ldb"))
        store.create_run("r_old", graph_snapshot={"nodes": [], "edges": []})
        store.write_node_run(
            node_run_id="nr_big",
            run_id="r_old",
            node_id="n1",
            cache_key="k",
            inputs={"text": "x" * 200_000},
            outputs={"text": "y" * 200_000},
            duration_ms=1.0,
        )
        store.purge_runs(keep_latest=0, dry_run=False)

        app = create_app(
            store=store,
            registry=NodeRegistry(),
            auth_token="cmp-tok",
            default_lancedb_uri=str(tmp_path / "ldb"),
        )
        client = TestClient(app)
        headers = {"Authorization": "Bearer cmp-tok"}

        class _Busy:
            def done(self) -> bool:
                return False

        app.state.active_tasks["active"] = _Busy()  # type: ignore[assignment]
        try:
            assert client.post("/storage/compact", headers=headers).status_code == 409
        finally:
            app.state.active_tasks.pop("active", None)

        res = client.post("/storage/compact", headers=headers)
        assert res.status_code == 200
        body = res.json()
        assert body["reclaimed_bytes"] >= 0
        assert body["after_bytes"] <= body["before_bytes"]
