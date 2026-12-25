"""TDD tests for Batch 0: userData runtime paths, legacy migration, and workflow trust gate."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient

from engine.paths import (
    DEFAULT_LANCEDB_SENTINEL,
    MIGRATION_MARKER,
    migrate_legacy_data_if_needed,
    resolve_lancedb_uri,
    resolve_runtime_paths,
)
from engine.registry import NodeRegistry
from engine.security import compute_workflow_trust_hash
from engine.server import create_app
from engine.store import RunStore
from nodes import register_core_nodes, register_stub_nodes


def _privileged_code_graph(graph_id: str = "g-code") -> dict:
    return {
        "id": graph_id,
        "name": "Code Graph",
        "nodes": [
            {"id": "q", "type": "query_input", "config": {}},
            {
                "id": "py",
                "type": "code_node",
                "config": {"code": "def run(inputs, config):\n    return {'answer': 'hi'}\n"},
            },
            {"id": "out", "type": "output", "config": {}},
        ],
        "edges": [
            {
                "source_node": "q",
                "source_port": "query",
                "target_node": "py",
                "target_port": "query",
            },
            {
                "source_node": "py",
                "source_port": "answer",
                "target_node": "out",
                "target_port": "answer",
            },
        ],
    }


def _safe_stub_graph(graph_id: str = "g-safe") -> dict:
    return {
        "id": graph_id,
        "name": "Safe Stub Graph",
        "nodes": [
            {"id": "q", "type": "query_input", "config": {}},
            {"id": "r", "type": "stub_retriever", "config": {"top_k": 2}},
            {"id": "p", "type": "stub_prompt", "config": {}},
            {"id": "l", "type": "stub_llm", "config": {}},
            {"id": "out", "type": "output", "config": {}},
        ],
        "edges": [
            {
                "source_node": "q",
                "source_port": "query",
                "target_node": "r",
                "target_port": "query",
            },
            {
                "source_node": "q",
                "source_port": "query",
                "target_node": "p",
                "target_port": "query",
            },
            {
                "source_node": "r",
                "source_port": "context",
                "target_node": "p",
                "target_port": "context",
            },
            {
                "source_node": "p",
                "source_port": "messages",
                "target_node": "l",
                "target_port": "messages",
            },
            {
                "source_node": "l",
                "source_port": "answer",
                "target_node": "out",
                "target_port": "answer",
            },
        ],
    }


def test_runtime_paths_precedence_and_lancedb_sentinel(monkeypatch, tmp_path: Path):
    data_dir = tmp_path / "app-data"
    monkeypatch.setenv("RAGSHELL_DATA_DIR", str(data_dir))
    monkeypatch.delenv("RAGSHELL_DB_PATH", raising=False)
    monkeypatch.delenv("RAGSHELL_LANCEDB_URI", raising=False)

    paths = resolve_runtime_paths()
    assert paths.data_dir == data_dir
    assert paths.db_path == data_dir / "ragshell.db"
    assert paths.lancedb_uri == data_dir / "lancedb"
    assert paths.log_dir == data_dir / "logs"

    # Explicit overrides win cleanly over RAGSHELL_DATA_DIR
    custom_db = tmp_path / "override.db"
    override_paths = resolve_runtime_paths(db_override=str(custom_db))
    assert override_paths.db_path == custom_db

    # Sentinel ".ragshell/lancedb" remaps transparently to userData LanceDB
    assert resolve_lancedb_uri(
        DEFAULT_LANCEDB_SENTINEL, default_lancedb_uri=paths.lancedb_uri
    ) == str(paths.lancedb_uri)
    assert resolve_lancedb_uri(".ragshell\\lancedb", default_lancedb_uri=paths.lancedb_uri) == str(
        paths.lancedb_uri
    )
    assert resolve_lancedb_uri("", default_lancedb_uri=paths.lancedb_uri) == str(paths.lancedb_uri)
    explicit_lance = str(tmp_path / "custom-lance")
    assert (
        resolve_lancedb_uri(explicit_lance, default_lancedb_uri=paths.lancedb_uri)
        == explicit_lance
    )


def test_legacy_data_migration_preserves_originals_and_verifies_integrity(tmp_path: Path):
    legacy_root = tmp_path / "legacy-repo"
    legacy_root.mkdir()
    legacy_db = legacy_root / "ragshell.db"
    legacy_lance = legacy_root / ".ragshell" / "lancedb"
    (legacy_lance / "knowledge.lance").mkdir(parents=True)
    (legacy_lance / "knowledge.lance" / "data.bin").write_bytes(b"vec-bytes-123")

    src_store = RunStore(legacy_db)
    src_store.save_workflow("wf-old", "Old Flow", _safe_stub_graph("wf-old"))
    src_store.close()

    user_data = tmp_path / "userData"
    target_db = user_data / "ragshell.db"
    target_lance = user_data / "lancedb"

    report = migrate_legacy_data_if_needed(
        target_db_path=target_db,
        target_lancedb_uri=target_lance,
        legacy_db_path=legacy_db,
        legacy_lancedb_uri=legacy_lance,
    )

    assert report["db_migrated"] is True
    assert report["lancedb_migrated"] is True
    assert (user_data / MIGRATION_MARKER).is_file()
    assert target_db.is_file()
    assert (target_lance / "knowledge.lance" / "data.bin").read_bytes() == b"vec-bytes-123"

    # Originals must stay untouched
    assert legacy_db.is_file()
    assert (legacy_lance / "knowledge.lance" / "data.bin").read_bytes() == b"vec-bytes-123"

    # Target DB intact & passes integrity_check + migrated workflow is grandfathered trusted
    conn = sqlite3.connect(str(target_db))
    assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    conn.close()

    dst_store = RunStore(target_db)
    wf = dst_store.get_workflow("wf-old")
    assert wf is not None
    assert wf["trust_level"] == "untrusted"
    assert wf["trust_hash"] == compute_workflow_trust_hash(wf["graph"])
    dst_store.close()

    # Second run is a clean idempotent no-op
    report2 = migrate_legacy_data_if_needed(
        target_db_path=target_db,
        target_lancedb_uri=target_lance,
        legacy_db_path=legacy_db,
        legacy_lancedb_uri=legacy_lance,
    )
    assert report2["skipped"] == "already_migrated"


def test_corrupt_legacy_db_aborts_without_partial_target(tmp_path: Path):
    legacy_db = tmp_path / "broken.db"
    legacy_db.write_bytes(b"not-a-valid-sqlite-database")
    user_data = tmp_path / "userData"
    target_db = user_data / "ragshell.db"
    target_lance = user_data / "lancedb"

    report = migrate_legacy_data_if_needed(
        target_db_path=target_db,
        target_lancedb_uri=target_lance,
        legacy_db_path=legacy_db,
        legacy_lancedb_uri=tmp_path / "missing-lance",
    )

    assert report["db_migrated"] is False
    assert report.get("error")
    assert not target_db.exists()
    assert not (user_data / MIGRATION_MARKER).exists()


def test_store_migrates_legacy_workflow_trust_and_backfills_hash(tmp_path: Path):
    db_path = tmp_path / "legacy-wf.db"
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE workflow (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            graph TEXT NOT NULL,
            mode TEXT NOT NULL DEFAULT 'query',
            updated_at TEXT NOT NULL
        );
        """
    )
    legacy_graph = _privileged_code_graph("wf-legacy")
    conn.execute(
        "INSERT INTO workflow (id, name, graph, mode, updated_at) VALUES (?, ?, ?, ?, ?)",
        (
            "wf-legacy",
            "Legacy Privileged",
            json.dumps(legacy_graph),
            "query",
            "2026-01-01T00:00:00Z",
        ),
    )
    conn.commit()
    conn.close()

    store = RunStore(db_path)
    wf = store.get_workflow("wf-legacy")
    assert wf is not None
    assert wf["trust_level"] == "trusted"
    assert wf["trust_hash"] == compute_workflow_trust_hash(legacy_graph)
    store.close()


def test_trust_hash_sensitivity_and_untrusted_gate():
    base_graph = _safe_stub_graph("g-compare")
    edited_topk = _safe_stub_graph("g-compare")
    edited_topk["nodes"][1]["config"]["top_k"] = 9
    assert compute_workflow_trust_hash(base_graph) == compute_workflow_trust_hash(edited_topk)

    priv_a = _privileged_code_graph("g-p")
    priv_b = _privileged_code_graph("g-p")
    priv_b["nodes"][1]["config"]["code"] = "def run(i, c):\n    return {'answer': 'pwn'}\n"
    assert compute_workflow_trust_hash(priv_a) != compute_workflow_trust_hash(priv_b)


def test_server_fail_closed_untrusted_gate_and_main_secret_approval():
    store = RunStore(":memory:")
    reg = NodeRegistry()
    register_core_nodes(reg)
    register_stub_nodes(reg)
    app = create_app(store=store, registry=reg, auth_token="tok", main_secret="main-sec")
    client = TestClient(app)
    bearer = {"Authorization": "Bearer tok"}
    main_headers = {"Authorization": "Bearer tok", "X-Ragshell-Main-Secret": "main-sec"}

    # 1. Safe stub inline graph executes without privileged risks
    safe_res = client.post(
        "/runs",
        json={"graph": _safe_stub_graph(), "inputs": {"query": "hi"}, "wait": True},
        headers=bearer,
    )
    assert safe_res.status_code == 200, safe_res.text

    # 2. Inline graph with code_node is blocked as untrusted (403 WORKFLOW_UNTRUSTED)
    priv_graph = _privileged_code_graph()
    blocked = client.post(
        "/runs",
        json={"graph": priv_graph, "inputs": {"query": "hi"}, "wait": True},
        headers=bearer,
    )
    assert blocked.status_code == 403
    assert blocked.json()["code"] == "WORKFLOW_UNTRUSTED"

    # 3. Imported workflow stays untrusted even if caller attempts to save trust_level="trusted"
    save_res = client.put(
        "/workflows/wf-imp",
        json={
            "name": "Imported Flow",
            "graph": priv_graph,
            "mode": "query",
            "imported": True,
            "trust_level": "trusted",
        },
        headers=bearer,
    )
    assert save_res.status_code == 200
    assert save_res.json()["trust_level"] == "untrusted"

    blocked_saved = client.post(
        "/runs",
        json={
            "graph": priv_graph,
            "workflow_id": "wf-imp",
            "inputs": {"query": "hi"},
            "wait": True,
        },
        headers=bearer,
    )
    assert blocked_saved.status_code == 403
    assert blocked_saved.json()["code"] == "WORKFLOW_UNTRUSTED"

    # 4. Renderer alone cannot approve trust without X-Ragshell-Main-Secret
    no_secret_approve = client.post("/internal/workflows/wf-imp/trust", headers=bearer)
    assert no_secret_approve.status_code == 403

    # 5. Electron Main confirms trust -> workflow runs cleanly
    ok_approve = client.post("/internal/workflows/wf-imp/trust", headers=main_headers)
    assert ok_approve.status_code == 200
    assert ok_approve.json()["trust_level"] == "trusted"

    allowed_run = client.post(
        "/runs",
        json={
            "graph": priv_graph,
            "workflow_id": "wf-imp",
            "inputs": {"query": "hi"},
            "wait": True,
        },
        headers=bearer,
    )
    assert allowed_run.status_code == 200, allowed_run.text

    # 6. Modifying security-relevant code invalidates workflow trust automatically
    modified_graph = _privileged_code_graph("g-code")
    modified_graph["nodes"][1]["config"]["code"] = (
        "def run(inputs, config):\n    return {'answer': 'tampered'}\n"
    )
    re_save = client.put(
        "/workflows/wf-imp",
        json={"name": "Imported Flow", "graph": modified_graph, "mode": "query"},
        headers=bearer,
    )
    assert re_save.status_code == 200
    assert re_save.json()["trust_level"] == "untrusted"

    blocked_tampered = client.post(
        "/runs",
        json={
            "graph": modified_graph,
            "workflow_id": "wf-imp",
            "inputs": {"query": "hi"},
            "wait": True,
        },
        headers=bearer,
    )
    assert blocked_tampered.status_code == 403

    # 7. Inline hash approval via Main secret also authorizes ephemeral canvas runs + Compare
    hash_approve_no_sec = client.post(
        "/internal/trust-hashes",
        json={"trust_hash": compute_workflow_trust_hash(modified_graph)},
        headers=bearer,
    )
    assert hash_approve_no_sec.status_code == 403

    hash_approve = client.post(
        "/internal/trust-hashes",
        json={"trust_hash": compute_workflow_trust_hash(modified_graph)},
        headers=main_headers,
    )
    assert hash_approve.status_code == 200

    # Inline run now succeeds cleanly without needing to save a workflow
    ephemeral_run = client.post(
        "/runs",
        json={"graph": modified_graph, "inputs": {"query": "hi"}, "wait": True},
        headers=bearer,
    )
    assert ephemeral_run.status_code == 200, ephemeral_run.text

    # Modified security-relevant code_node alters trust hash and is STILL caught cleanly!
    tampered_graph = {
        **modified_graph,
        "nodes": [
            {**n, "config": {"code": "def run(i, c):\n    return {'answer': 'variant-pwn'}\n"}}
            if n["id"] == "py"
            else n
            for n in modified_graph["nodes"]
        ],
    }
    blocked_tampered_override = client.post(
        "/runs",
        json={"graph": tampered_graph, "inputs": {"query": "hi"}, "wait": True},
        headers=bearer,
    )
    assert blocked_tampered_override.status_code == 403
    assert blocked_tampered_override.json()["code"] == "WORKFLOW_UNTRUSTED"
    store.close()
