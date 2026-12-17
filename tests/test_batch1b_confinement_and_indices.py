"""TDD tests for Batch 1b: main-only path auth, open-handle confinement, loaders, and indices."""

from __future__ import annotations

import os
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from engine.events import RunEvent
from engine.registry import NodeRegistry, RunContext
from engine.security import canonicalize_final_handle_path, open_confined_file
from engine.server import create_app
from engine.store import RunStore
from nodes import register_core_nodes
from nodes.loader import run_file_loader, run_folder_loader
from nodes.retriever import vector_retriever_run
from nodes.vector_store import LanceDBStore, _build_filter_expr, lancedb_store_run


def test_main_only_path_authorization_persists_across_restart(tmp_path: Path):
    db_path = tmp_path / "paths.db"
    allowed_dir = tmp_path / "docs"
    allowed_dir.mkdir()

    store = RunStore(db_path)
    app = create_app(store=store, auth_token="tok", main_secret="main-sec")
    client = TestClient(app)

    # Renderer alone (Bearer without X-Ragshell-Main-Secret) cannot authorize filesystem roots
    unauth = client.post(
        "/internal/paths/authorize",
        json={"path": str(allowed_dir), "kind": "directory"},
        headers={"Authorization": "Bearer tok"},
    )
    assert unauth.status_code == 403

    ok = client.post(
        "/internal/paths/authorize",
        json={"path": str(allowed_dir), "kind": "directory"},
        headers={"Authorization": "Bearer tok", "X-Ragshell-Main-Secret": "main-sec"},
    )
    assert ok.status_code == 200
    assert Path(ok.json()["path_canon"]) == allowed_dir.resolve()
    store.close()

    # Persisted across restart
    reopened = RunStore(db_path)
    rows = reopened.list_authorized_paths()
    assert any(Path(r["path_canon"]) == allowed_dir.resolve() for r in rows)
    reopened.close()


def test_open_confined_file_verifies_handle_blocks_escape_and_oversize(tmp_path: Path):
    safe_dir = tmp_path / "safe"
    outside_dir = tmp_path / "outside"
    safe_dir.mkdir()
    outside_dir.mkdir()

    good_file = safe_dir / "note.txt"
    good_file.write_text("hello world", encoding="utf-8")
    secret_file = outside_dir / "secret.txt"
    secret_file.write_text("top secret", encoding="utf-8")

    # Valid read returns open handle & verified OS canonical path
    fh, final_path, size = open_confined_file(
        good_file, authorized_roots=[safe_dir], max_file_bytes=1024
    )
    with fh:
        assert final_path == good_file.resolve()
        assert canonicalize_final_handle_path(fh.fileno()) == good_file.resolve()
        assert size == 11
        assert fh.read() == b"hello world"

    # Outside file rejected before reading
    with pytest.raises(PermissionError):
        open_confined_file(secret_file, authorized_roots=[safe_dir], max_file_bytes=1024)

    # Oversized file rejected before loading content
    big_file = safe_dir / "big.txt"
    big_file.write_bytes(b"x" * 2048)
    with pytest.raises(ValueError, match="exceeds max_file_bytes"):
        open_confined_file(big_file, authorized_roots=[safe_dir], max_file_bytes=1024)

    # Symlink / Windows NTFS Junction pointing outside safe_dir must be rejected
    if sys.platform == "win32":
        junction = safe_dir / "escape_junction"
        proc = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(junction), str(outside_dir)],
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0:
            with pytest.raises(PermissionError):
                open_confined_file(
                    junction / "secret.txt",
                    authorized_roots=[safe_dir],
                    max_file_bytes=1024,
                )
    else:
        link_path = safe_dir / "escape_link.txt"
        os.symlink(secret_file, link_path)
        with pytest.raises(PermissionError):
            open_confined_file(link_path, authorized_roots=[safe_dir], max_file_bytes=1024)


@pytest.mark.asyncio
async def test_folder_and_file_loader_hardening_and_m09_errors(tmp_path: Path, monkeypatch):
    docs_dir = tmp_path / "docs"
    outside_dir = tmp_path / "outside"
    docs_dir.mkdir()
    outside_dir.mkdir()
    (outside_dir / "secret.txt").write_text("do not read", encoding="utf-8")
    (docs_dir / "good.txt").write_text("valid document text", encoding="utf-8")
    (docs_dir / "bad.pdf").write_bytes(b"corrupt-not-a-pdf")

    monkeypatch.setenv("RAGSHELL_ALLOWED_ROOTS", str(docs_dir))
    events: list[RunEvent] = []
    ctx = RunContext(run_id="r1", node_id="fl", emit=events.append)

    # Missing folder raises FileNotFoundError instead of silent [] (inside authorized subtree)
    with pytest.raises(FileNotFoundError):
        await run_folder_loader({}, {"folder_path": str(docs_dir / "missing_sub")}, ctx)

    # Unauthorized folder / file path raises PermissionError
    with pytest.raises(PermissionError):
        await run_folder_loader({}, {"folder_path": str(outside_dir)}, ctx)
    with pytest.raises(PermissionError):
        await run_file_loader({}, {"file_path": str(outside_dir / "secret.txt")}, ctx)

    # Mixed folder: readable doc loads AND corrupt PDF emits explicit warning
    res = await run_folder_loader({}, {"folder_path": str(docs_dir)}, ctx)
    assert len(res["documents"]) == 1
    assert res["documents"][0]["text"] == "valid document text"
    assert any(ev.data and "bad.pdf" in str(ev.data) for ev in events)

    # Folder where ALL matching files fail raises RuntimeError
    bad_only = docs_dir / "bad_only"
    bad_only.mkdir()
    (bad_only / "broken.pdf").write_bytes(b"corrupt-not-a-pdf")
    with pytest.raises(RuntimeError, match="Failed to load"):
        await run_folder_loader({}, {"folder_path": str(bad_only)}, ctx)


@pytest.mark.asyncio
async def test_m03_filter_id_bounds_and_m08_index_uri_migration(tmp_path: Path):
    # Filter column injection blocked
    with pytest.raises(ValueError, match="Invalid filter column"):
        _build_filter_expr({"title' OR '1'='1": "x"})
    assert _build_filter_expr({"asset_id": "abc"}) == "asset_id = 'abc'"

    # Legacy DB missing index_record.uri migrates -> canonical URI + status='legacy'
    db_path = tmp_path / "legacy_idx.db"
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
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
        );
        INSERT INTO index_record (
            id, workflow_id, collection_name, embedder_model,
            dimension, chunker_hash, status, updated_at
        ) VALUES
            ('knowledge', NULL, 'knowledge', 'nomic', 768, 'h1', 'fresh', '2026-01-01T00:00:00Z');
        """
    )
    conn.commit()
    conn.close()

    default_lance = tmp_path / "userData_lancedb"
    store = RunStore(db_path, default_lancedb_uri=default_lance)
    rec = store.get_index_record("knowledge")
    assert rec is not None
    assert Path(rec["uri"]) == default_lance.resolve()
    assert rec["status"] == "legacy"

    reg = NodeRegistry()
    register_core_nodes(reg)
    app = create_app(
        store=store,
        registry=reg,
        auth_token="tok",
        default_lancedb_uri=str(default_lance),
        main_secret="main-sec",
    )
    client = TestClient(app)
    headers = {"Authorization": "Bearer tok"}
    main_headers = {"Authorization": "Bearer tok", "X-Ragshell-Main-Secret": "main-sec"}

    # M-03 ID validation + workflow bounds
    assert client.get("/indices/../etc/passwd", headers=headers).status_code in (400, 404)
    assert client.delete("/indices/bad name!", headers=headers).status_code == 400
    assert (
        client.put(
            "/providers/bad id",
            json={"provider": "openai"},
            headers=headers,
        ).status_code
        == 400
    )

    oversized_nodes = [{"id": f"n{i}", "type": "query_input", "config": {}} for i in range(205)]
    oversized_wf = client.put(
        "/workflows/wf-big",
        json={"name": "Too Big", "graph": {"id": "big", "nodes": oversized_nodes, "edges": []}},
        headers=headers,
    )
    assert oversized_wf.status_code == 400

    # WIP incomplete workflow still saves cleanly
    wip_wf = client.put(
        "/workflows/wf-wip",
        json={
            "name": "WIP",
            "graph": {
                "id": "wip",
                "nodes": [{"id": "q", "type": "query_input", "config": {}}],
                "edges": [],
            },
        },
        headers=headers,
    )
    assert wip_wf.status_code == 200

    # M-08 GET /indices checks real table existence -> reports missing cleanly
    listed = client.get("/indices", headers=headers).json()
    assert listed[0]["status"] == "missing"

    # Ingest into custom authorized URI, verify canonical URI & DELETE drops from custom URI
    custom_lance = tmp_path / "custom_lance"
    custom_lance.mkdir()
    client.post(
        "/internal/paths/authorize",
        json={"path": str(custom_lance), "kind": "directory"},
        headers=main_headers,
    )

    # Unauthorized custom URI blocked by lancedb_store_run / vector_retriever_run
    ctx = RunContext(
        run_id="r-store",
        node_id="st",
        emit=lambda _: None,
        store=store,
        default_lancedb_uri=str(default_lance),
    )
    with pytest.raises(PermissionError):
        await lancedb_store_run(
            {
                "chunks": [{"asset_id": "a1", "text": "hi", "metadata": {"chunk_id": "c1"}}],
                "embeddings": {"vectors": [[0.1, 0.2]], "fingerprint": {"dimension": 2}},
            },
            {"uri": str(tmp_path / "unapproved_lance"), "table_name": "docs2"},
            ctx,
        )

    await lancedb_store_run(
        {
            "chunks": [{"asset_id": "a1", "text": "hello", "metadata": {"chunk_id": "c1"}}],
            "embeddings": {
                "vectors": [[0.1, 0.2]],
                "fingerprint": {"embedder_model": "nomic", "dimension": 2, "chunker_hash": "h2"},
            },
        },
        {"uri": str(custom_lance), "table_name": "docs_custom"},
        ctx,
    )
    saved_rec = store.get_index_record("docs_custom")
    assert saved_rec is not None
    assert Path(saved_rec["uri"]) == custom_lance.resolve()

    # DELETE /indices/docs_custom removes table at custom_lance (NOT just default_lancedb_uri!)
    del_res = client.delete("/indices/docs_custom", headers=headers)
    assert del_res.status_code == 200
    assert del_res.json()["success"] is True
    assert not LanceDBStore(uri=str(custom_lance), table_name="docs_custom")._table_exists()

    # Create orphan record pointing at custom_lance where table was removed -> retriever raises!
    store.save_index_record(
        collection_name="docs_custom",
        embedder_model="nomic",
        dimension=2,
        chunker_hash="h2",
        uri=str(custom_lance),
    )
    with pytest.raises(FileNotFoundError, match="missing"):
        await vector_retriever_run(
            {
                "embeddings": {
                    "vectors": [[0.1, 0.2]],
                    "fingerprint": {
                        "embedder_model": "nomic",
                        "dimension": 2,
                        "chunker_hash": "h2",
                    },
                }
            },
            {"uri": str(custom_lance), "table_name": "docs_custom"},
            ctx,
        )
    store.close()
