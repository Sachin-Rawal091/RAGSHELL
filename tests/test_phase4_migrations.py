"""Tests for Phase 4 Section 0 hardening: SQLite migrations, Host guards, timing & iterations."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient

from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.registry import NodeRegistry
from engine.server import create_app
from engine.store import RunStore
from nodes import register_stub_nodes


class TestPhase4MigrationsAndHardening:
    def test_legacy_phase3_sqlite_migrates_without_data_loss(self, tmp_path: Path):
        db_path = tmp_path / "legacy.db"
        conn = sqlite3.connect(str(db_path))
        conn.executescript(
            """
            CREATE TABLE run (
                id TEXT PRIMARY KEY,
                workflow_id TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                started_at TEXT,
                finished_at TEXT,
                graph_snapshot TEXT
            );
            CREATE TABLE node_run (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL REFERENCES run(id),
                node_id TEXT NOT NULL,
                cache_key TEXT,
                inputs TEXT,
                outputs TEXT,
                duration_ms REAL,
                error TEXT
            );
            CREATE TABLE workflow (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                graph TEXT NOT NULL,
                mode TEXT NOT NULL DEFAULT 'query',
                updated_at TEXT NOT NULL
            );
            """
        )
        conn.execute(
            "INSERT INTO workflow (id, name, graph, mode, updated_at) "
            "VALUES ('wf-legacy', 'Legacy Flow', '{}', 'query', '2026-12-01T00:00:00Z')"
        )
        conn.execute(
            "INSERT INTO run (id, workflow_id, status, started_at, graph_snapshot) "
            "VALUES ('r-legacy', 'wf-legacy', 'finished', '2026-12-01T00:00:00Z', '{}')"
        )
        conn.execute(
            "INSERT INTO node_run (id, run_id, node_id, cache_key, inputs, outputs, duration_ms) "
            "VALUES ('nr-1', 'r-legacy', 'llm', 'ck1', '{}', '{\"answer\":\"hi\"}', 12.5)"
        )
        conn.commit()
        conn.close()

        store = RunStore(db_path)
        try:
            wf = store.get_workflow("wf-legacy")
            assert wf is not None and wf["name"] == "Legacy Flow"

            run_row = store.get_run("r-legacy")
            assert run_row is not None
            assert run_row["variant_id"] is None
            assert run_row["compare_group_id"] is None

            node_runs = store.get_node_runs("r-legacy")
            assert len(node_runs) == 1
            assert node_runs[0]["iteration"] == 1
            assert node_runs[0]["cache_hit"] == 0
            assert node_runs[0]["original_duration_ms"] is None

            # Verify post-migration indexes exist
            indexes = {r[1] for r in store._conn.execute("PRAGMA index_list(node_run)").fetchall()}
            assert "idx_node_run_run_node_iter" in indexes
        finally:
            store.close()

    def test_host_header_and_ws_origin_security_guards(self):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_stub_nodes(reg)
        app = create_app(store=store, registry=reg, auth_token="sec-tok")
        client = TestClient(app)

        # Valid loopback Host passes
        ok_res = client.get("/health", headers={"Authorization": "Bearer sec-tok"})
        assert ok_res.status_code == 200

        ok_local = client.get(
            "/health",
            headers={"Authorization": "Bearer sec-tok", "Host": "127.0.0.1:9999"},
        )
        assert ok_local.status_code == 200

        # Non-loopback Host header (DNS rebinding) rejected with 403
        bad_res = client.get(
            "/health",
            headers={"Authorization": "Bearer sec-tok", "Host": "evil.attacker.com:8000"},
        )
        assert bad_res.status_code == 403

        # Production mode (allow_test_hosts=False) rejects TestClient's default 'testserver' Host
        prod_app = create_app(
            store=RunStore(":memory:"),
            registry=reg,
            auth_token="sec-tok",
            allow_test_hosts=False,
        )
        prod_client = TestClient(prod_app)
        assert (
            prod_client.get("/health", headers={"Authorization": "Bearer sec-tok"}).status_code
            == 403
        )
        assert (
            prod_client.get(
                "/health",
                headers={"Authorization": "Bearer sec-tok", "Host": "127.0.0.1:9999"},
            ).status_code
            == 200
        )
        prod_app.state.store.close()

        # WebSocket rejects external Origin header even with a valid ticket
        bad_ticket = client.post(
            "/ws-ticket",
            json={"run_id": "r1"},
            headers={"Authorization": "Bearer sec-tok"},
        ).json()["ticket"]
        try:
            with client.websocket_connect(
                f"/runs/r1/events?ws_ticket={bad_ticket}",
                headers={"Origin": "https://evil.example.com"},
            ):
                raise AssertionError("Expected external WS origin to be rejected")
        except Exception:
            pass
        store.close()

    def test_original_duration_ms_and_iteration_recorded_on_cache_hit(self):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_stub_nodes(reg)
        graph = GraphDefinition(
            id="g-timings",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="r", type="stub_retriever"),
                GraphNode(id="p", type="stub_prompt"),
                GraphNode(id="l", type="stub_llm"),
                GraphNode(id="o", type="output"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="r", target_port="query"
                ),
                GraphEdge(
                    source_node="q", source_port="query", target_node="p", target_port="query"
                ),
                GraphEdge(
                    source_node="r", source_port="context", target_node="p", target_port="context"
                ),
                GraphEdge(
                    source_node="p",
                    source_port="messages",
                    target_node="l",
                    target_port="messages",
                ),
                GraphEdge(
                    source_node="l", source_port="answer", target_node="o", target_port="answer"
                ),
            ],
        )
        cache: dict = {}
        timings: dict[str, float] = {}

        Executor(graph, reg, store, cache=cache, cache_timings=timings).compile_and_run(
            {"query": "hello"}, run_id="r1"
        )
        r1_rows = {row["node_id"]: row for row in store.get_node_runs("r1")}
        assert r1_rows["r"]["cache_hit"] == 0
        assert r1_rows["r"]["iteration"] == 1
        assert r1_rows["r"]["original_duration_ms"] == r1_rows["r"]["duration_ms"]

        Executor(graph, reg, store, cache=cache, cache_timings=timings).compile_and_run(
            {"query": "hello"}, run_id="r2"
        )
        r2_rows = {row["node_id"]: row for row in store.get_node_runs("r2")}
        assert r2_rows["r"]["cache_hit"] == 1
        assert r2_rows["r"]["duration_ms"] == 0.0
        assert r2_rows["r"]["original_duration_ms"] == r1_rows["r"]["duration_ms"]
        assert json.loads(r2_rows["r"]["outputs"])["context"]
        store.close()
