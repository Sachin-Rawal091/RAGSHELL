"""Batch 3 TDD regression tests: SQLite exact FK rebuild, orphan cleanup, crash recovery,
dry-run purge, compare-group cascade delete, retention opt-in, and trace payload modes.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.registry import NodeRegistry
from engine.server import create_app
from engine.store import RunStore
from nodes import register_stub_nodes


def _headers(token: str = "test-tok") -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "Host": "127.0.0.1:8000"}


def _simple_qa_graph(name: str = "QA") -> GraphDefinition:
    return GraphDefinition(
        id="wf-b3",
        name=name,
        nodes=[
            GraphNode(id="q", type="query_input", config={}),
            GraphNode(id="ret", type="stub_retriever", config={}),
            GraphNode(id="prompt", type="stub_prompt", config={}),
            GraphNode(
                id="llm",
                type="stub_llm",
                config={"prefix": "Private system prompt phrase XYZ"},
            ),
            GraphNode(id="out", type="output", config={}),
        ],
        edges=[
            GraphEdge(
                source_node="q",
                source_port="query",
                target_node="ret",
                target_port="query",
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


class TestBatch3SqliteForeignKeysAndCleanup:
    def test_exact_fk_rebuild_cleans_seeded_orphan_and_backs_up_db(
        self, tmp_path: Path, caplog: pytest.LogCaptureFixture
    ):
        db_path = tmp_path / "legacy_orphan.db"
        conn = sqlite3.connect(str(db_path))
        conn.executescript(
            """
            CREATE TABLE run (
                id TEXT PRIMARY KEY,
                workflow_id TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                started_at TEXT,
                finished_at TEXT,
                graph_snapshot TEXT,
                variant_id TEXT,
                compare_group_id TEXT
            );
            CREATE TABLE node_run (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL REFERENCES run(id),
                node_id TEXT NOT NULL,
                cache_key TEXT,
                inputs TEXT,
                outputs TEXT,
                duration_ms REAL,
                error TEXT,
                iteration INTEGER NOT NULL DEFAULT 2,
                cache_hit INTEGER NOT NULL DEFAULT 1,
                original_duration_ms REAL
            );
            """
        )
        conn.execute(
            "INSERT INTO run (id, workflow_id, status, started_at, graph_snapshot) "
            "VALUES ('r-valid', 'wf-1', 'finished', '2026-12-01T00:00:00Z', '{}')"
        )
        conn.execute(
            "INSERT INTO node_run "
            "(id, run_id, node_id, cache_key, inputs, outputs, duration_ms, iteration, "
            "cache_hit, original_duration_ms) "
            "VALUES ('nr-valid', 'r-valid', 'llm', 'ck1', '{}', '{\"answer\":\"ok\"}', "
            "1.5, 3, 1, 42.0)"
        )
        conn.execute(
            "INSERT INTO node_run "
            "(id, run_id, node_id, cache_key, inputs, outputs, duration_ms, iteration, "
            "cache_hit, original_duration_ms) "
            "VALUES ('nr-orphan', 'r-missing', 'llm', 'ck-bad', '{}', '{}', 5.0, 1, 0, 5.0)"
        )
        conn.commit()
        conn.close()

        with caplog.at_level(logging.WARNING):
            store = RunStore(db_path)

        try:
            bak_path = db_path.with_name(f"{db_path.name}.pre-fk.bak")
            assert bak_path.exists()

            # Pre-migration backup preserves original pre-cleanup orphan row
            bak_conn = sqlite3.connect(str(bak_path))
            try:
                bak_count = bak_conn.execute("SELECT COUNT(*) FROM node_run").fetchone()[0]
                assert bak_count == 2
            finally:
                bak_conn.close()

            assert store._conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
            assert store._conn.execute("PRAGMA foreign_key_check").fetchall() == []

            ddl_row = store._conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='node_run'"
            ).fetchone()
            assert ddl_row is not None
            assert "ON DELETE CASCADE" in ddl_row[0].upper()

            valid_rows = store.get_node_runs("r-valid")
            assert len(valid_rows) == 1
            assert valid_rows[0]["iteration"] == 3
            assert valid_rows[0]["cache_hit"] == 1
            assert valid_rows[0]["original_duration_ms"] == 42.0
            assert store.get_node_runs("r-missing") == []

            indexes = {r[1] for r in store._conn.execute("PRAGMA index_list(node_run)").fetchall()}
            assert "idx_node_run_run_id" in indexes
            assert "idx_node_run_run_node_iter" in indexes

            # FK enforcement must reject orphaned child insertion
            with pytest.raises(sqlite3.IntegrityError):
                store._conn.execute(
                    "INSERT INTO node_run (id, run_id, node_id) VALUES ('nr-bad2', 'nope', 'llm')"
                )

            # Deleting parent run must cascade to node_run
            del_res = store.delete_run("r-valid")
            assert del_res["deleted"] is True
            assert store.get_node_runs("r-valid") == []
        finally:
            store.close()

    def test_crash_recovery_compare_cascade_and_dry_run_purge(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ):
        db_path = tmp_path / "runs.db"
        store = RunStore(db_path)
        reg = NodeRegistry()
        register_stub_nodes(reg)

        store.create_run("r-stale", graph_snapshot={"id": "g"})
        store.create_run("r-old-1", graph_snapshot={"id": "g"})
        store.write_node_run(
            node_run_id="nr-o1",
            run_id="r-old-1",
            node_id="llm",
            cache_key="k1",
            inputs={"prompt": "old"},
            outputs={"answer": "old answer"},
            duration_ms=10.0,
        )
        store.finish_run("r-old-1", status="finished")

        store.create_run("r-old-2", graph_snapshot={"id": "g"})
        store.finish_run("r-old-2", status="finished")

        store.create_run("cmp-1_a", graph_snapshot={"id": "g"}, compare_group_id="cmp-1")
        store.write_node_run(
            node_run_id="nr-ca",
            run_id="cmp-1_a",
            node_id="llm",
            cache_key="ka",
            inputs={},
            outputs={"answer": "A"},
        )
        store.finish_run("cmp-1_a", status="finished")

        store.create_run("cmp-1_b", graph_snapshot={"id": "g"}, compare_group_id="cmp-1")
        store.write_node_run(
            node_run_id="nr-cb",
            run_id="cmp-1_b",
            node_id="llm",
            cache_key="kb",
            inputs={},
            outputs={"answer": "B"},
        )
        store.finish_run("cmp-1_b", status="finished")

        # Retention defaults OFF -> nothing pruned
        monkeypatch.delenv("RAGSHELL_RETENTION_DAYS", raising=False)
        monkeypatch.delenv("RAGSHELL_MAX_RUNS", raising=False)
        assert store.apply_retention_policy() == []

        app = create_app(store=store, registry=reg, auth_token="test-tok")
        with TestClient(app) as client:
            stale_row = store.get_run("r-stale")
            assert stale_row is not None
            assert stale_row["status"] == "interrupted"

            # Dry run must preview candidates without deleting anything
            dry_resp = client.post(
                "/runs/purge",
                json={"dry_run": True, "keep_latest": 2},
                headers=_headers(),
            )
            assert dry_resp.status_code == 200
            dry_body = dry_resp.json()
            assert dry_body["dry_run"] is True
            assert dry_body["deleted_count"] == 0
            assert dry_body["candidate_count"] >= 2
            assert store.get_run("r-old-1") is not None

            # Delete one run in a compare group -> deletes whole compare group + child node_runs
            del_resp = client.delete("/runs/cmp-1_a", headers=_headers())
            assert del_resp.status_code == 200
            assert store.get_run("cmp-1_a") is None
            assert store.get_run("cmp-1_b") is None
            assert store.get_node_runs("cmp-1_a") == []
            assert store.get_node_runs("cmp-1_b") == []

            # Confirm actual purge
            purge_resp = client.post(
                "/runs/purge",
                json={"dry_run": False, "keep_latest": 1},
                headers=_headers(),
            )
            assert purge_resp.status_code == 200
            purge_body = purge_resp.json()
            assert purge_body["dry_run"] is False
            assert purge_body["deleted_count"] >= 2

        with caplog.at_level(logging.INFO):
            monkeypatch.setenv("RAGSHELL_MAX_RUNS", "0")
            assert store.apply_retention_policy() == []
            store.create_run("r-extra-1", graph_snapshot={})
            store.finish_run("r-extra-1", status="finished")
            store.create_run("r-extra-2", graph_snapshot={})
            store.finish_run("r-extra-2", status="finished")
            monkeypatch.setenv("RAGSHELL_MAX_RUNS", "1")
            pruned = store.apply_retention_policy()
            assert len(pruned) >= 1
            assert "Retention pruned" in caplog.text
        store.close()


class TestBatch3TracePayloadModes:
    @pytest.mark.parametrize("mode", ["redacted", "off"])
    def test_redacted_and_off_modes_strip_text_but_preserve_compare_diff(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
    ):
        monkeypatch.setenv("RAGSHELL_STORE_TRACE_PAYLOADS", mode)
        store = RunStore(tmp_path / f"trace_{mode}.db")
        reg = NodeRegistry()
        register_stub_nodes(reg)

        secret_query = "CONFIDENTIAL_QUERY_STRING_9988"
        app = create_app(store=store, registry=reg, auth_token="test-tok")
        with TestClient(app) as client:
            resp = client.post(
                "/compare",
                json={
                    "graph": _simple_qa_graph().model_dump(mode="json"),
                    "inputs": {"query": secret_query},
                    "variant_a_name": "Alpha",
                    "variant_b_name": "Beta",
                    "bypass_cache": True,
                    "wait": True,
                },
                headers=_headers(),
            )
            assert resp.status_code == 200, resp.text
            payload = resp.json()
            assert payload["status"] == "finished"
            assert payload["diff"]["answer_a"]
            assert payload["diff"]["answer_b"]
            assert payload["diff"]["summary"]["shared_count"] >= 2

            # GET /compare/{id} must also preserve non-empty compare diff in memory
            get_resp = client.get(f"/compare/{payload['compare_group_id']}", headers=_headers())
            assert get_resp.status_code == 200
            assert get_resp.json()["diff"]["answer_a"]
            assert get_resp.json()["diff"]["summary"]["shared_count"] >= 2

            # SQLite at rest must NEVER contain raw secret query/prompt/answer text
            raw_rows = store.get_node_runs(payload["run_a_id"])
            assert len(raw_rows) >= 2
            joined_db = json.dumps(raw_rows)
            assert secret_query not in joined_db
            assert "Private system prompt phrase XYZ" not in joined_db
            assert "Relevant passage for" not in joined_db
            if mode == "off":
                assert all(r["inputs"] is None and r["outputs"] is None for r in raw_rows)
                run_row = store.get_run(payload["run_a_id"])
                assert run_row is not None and run_row["graph_snapshot"] is None
            else:
                redacted_llm = next(r for r in raw_rows if r["node_id"] == "llm")
                parsed_out = json.loads(redacted_llm["outputs"])
                assert parsed_out["answer"]["__redacted__"] is True
                assert "sha256" in parsed_out["answer"]
                assert parsed_out["answer"]["bytes"] > 0
                redacted_ret = next(r for r in raw_rows if r["node_id"] == "ret")
                parsed_ret = json.loads(redacted_ret["outputs"])
                assert parsed_ret["context"][0]["text"]["__redacted__"] is True
                assert parsed_ret["context"][0]["score"] == 0.95
        store.close()
