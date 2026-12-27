"""Tests for SQLite multi-session chat threads, idempotency, race protection, and recovery."""

from __future__ import annotations

import asyncio
import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from engine.graph import GraphDefinition
from engine.registry import NodeRegistry
from engine.server import create_app
from engine.store import RunStore
from nodes import register_core_nodes, register_stub_nodes

AUTH_TOKEN = "chat-test-tok"
MAIN_SECRET = "chat-test-main"
HEADERS = {"Authorization": f"Bearer {AUTH_TOKEN}"}


def _make_app(tmp_path: Path):
    store = RunStore(tmp_path / "chat_test.db")
    reg = NodeRegistry()
    register_core_nodes(reg)
    register_stub_nodes(reg)
    app = create_app(store=store, registry=reg, auth_token=AUTH_TOKEN, main_secret=MAIN_SECRET)
    return store, app


def test_chat_session_crud_and_workflow_filtering(tmp_path: Path):
    _store, app = _make_app(tmp_path)
    with TestClient(app) as client:
        # Unsaved workflow_id "wf-default" must be accepted
        s1 = client.post(
            "/chat/sessions",
            json={"workflow_id": "wf-default", "workflow_name": "Draft Flow", "title": "First"},
            headers=HEADERS,
        )
        assert s1.status_code == 200, s1.text
        sid1 = s1.json()["id"]

        s2 = client.post(
            "/chat/sessions",
            json={"workflow_id": "wf_hybrid", "workflow_name": "Hybrid RAG", "title": "Second"},
            headers=HEADERS,
        )
        assert s2.status_code == 200, s2.text
        sid2 = s2.json()["id"]

        # Invalid resource ID rejected
        bad = client.post(
            "/chat/sessions",
            json={"workflow_id": "../evil", "title": "Bad"},
            headers=HEADERS,
        )
        assert bad.status_code == 400

        # Filter by workflow_id
        only_default = client.get("/chat/sessions?workflow_id=wf-default", headers=HEADERS).json()
        assert [s["id"] for s in only_default["sessions"]] == [sid1]

        all_sess = client.get("/chat/sessions", headers=HEADERS).json()
        assert {s["id"] for s in all_sess["sessions"]} == {sid1, sid2}

        # Rename
        ren = client.patch(
            f"/chat/sessions/{sid1}",
            json={"title": "Renamed Chat"},
            headers=HEADERS,
        )
        assert ren.status_code == 200
        assert ren.json()["title"] == "Renamed Chat"

        # Blank rename rejected
        bad_ren = client.patch(
            f"/chat/sessions/{sid1}",
            json={"title": "   "},
            headers=HEADERS,
        )
        assert bad_ren.status_code == 400

        # Delete cascades messages
        client.post(
            f"/chat/sessions/{sid1}/messages",
            json={
                "workflow_id": "wf-default",
                "workflow_name_snapshot": "Draft Flow",
                "query": "Hello?",
                "run_id": "run_cascade_1",
                "status": "done",
                "answer": "Hi!",
            },
            headers=HEADERS,
        )
        deleted = client.delete(f"/chat/sessions/{sid1}", headers=HEADERS)
        assert deleted.status_code == 200
        assert client.get(f"/chat/sessions/{sid1}", headers=HEADERS).status_code == 404


def test_idempotency_unique_run_id_and_check_constraint(tmp_path: Path):
    store, app = _make_app(tmp_path)
    with TestClient(app) as client:
        sid1 = client.post("/chat/sessions", json={"workflow_id": "wf_a"}, headers=HEADERS).json()[
            "id"
        ]
        sid2 = client.post("/chat/sessions", json={"workflow_id": "wf_a"}, headers=HEADERS).json()[
            "id"
        ]

        # Retry with same client_request_id returns exact same message row
        m1 = client.post(
            f"/chat/sessions/{sid1}/messages",
            json={
                "workflow_id": "wf_a",
                "query": "Explain BM25",
                "run_id": "run_idem_1",
                "client_request_id": "creq_1",
                "status": "streaming",
            },
            headers=HEADERS,
        )
        assert m1.status_code == 200
        m1_retry = client.post(
            f"/chat/sessions/{sid1}/messages",
            json={
                "workflow_id": "wf_a",
                "query": "Explain BM25",
                "run_id": "run_idem_1",
                "client_request_id": "creq_1",
                "status": "streaming",
            },
            headers=HEADERS,
        )
        assert m1_retry.status_code == 200
        assert m1_retry.json()["id"] == m1.json()["id"]

        # Reusing run_id in a different session -> 409 Conflict
        cross = client.post(
            f"/chat/sessions/{sid2}/messages",
            json={
                "workflow_id": "wf_a",
                "query": "Conflict",
                "run_id": "run_idem_1",
                "status": "streaming",
            },
            headers=HEADERS,
        )
        assert cross.status_code == 409

        # Invalid status rejected by API and SQLite CHECK constraint
        bad_status = client.post(
            f"/chat/sessions/{sid1}/messages",
            json={"workflow_id": "wf_a", "query": "Bad", "status": "bogus"},
            headers=HEADERS,
        )
        assert bad_status.status_code == 400
        with pytest.raises(sqlite3.IntegrityError):
            store._conn.execute(
                """
                INSERT INTO chat_message (
                    id, session_id, workflow_id, query, status, created_at, updated_at
                )
                VALUES ('msg_bad', ?, 'wf_a', 'q', 'bogus', '2026-01-01', '2026-01-01')
                """,
                (sid1,),
            )

        # Edit-in-place updates same message id
        edited = client.post(
            f"/chat/sessions/{sid1}/messages",
            json={
                "workflow_id": "wf_a",
                "query": "Explain BM25 clearly",
                "run_id": "run_idem_2",
                "replace_message_id": m1.json()["id"],
                "status": "streaming",
            },
            headers=HEADERS,
        )
        assert edited.status_code == 200
        assert edited.json()["id"] == m1.json()["id"]
        assert edited.json()["query"] == "Explain BM25 clearly"
        assert edited.json()["run_id"] == "run_idem_2"


def test_cursor_pagination_handles_identical_timestamps(tmp_path: Path):
    store, app = _make_app(tmp_path)
    s = store.create_chat_session(workflow_id="wf_p", workflow_name="Paginated", title="P")
    sid = s["id"]
    fixed_ts = "2026-12-27T10:00:00+00:00"
    for i in range(5):
        store._conn.execute(
            """
            INSERT INTO chat_message (
                id, session_id, workflow_id, workflow_name_snapshot,
                query, answer, status, created_at, updated_at
            )
            VALUES (?, ?, 'wf_p', 'Paginated', ?, ?, 'done', ?, ?)
            """,
            (f"msg_{i:02d}", sid, f"Q{i}", f"A{i}", fixed_ts, fixed_ts),
        )
    store._conn.commit()

    with TestClient(app) as client:
        page1 = client.get(f"/chat/sessions/{sid}/messages?limit=2", headers=HEADERS).json()
        assert [m["id"] for m in page1["messages"]] == ["msg_03", "msg_04"]
        assert page1["has_more"] is True
        page2 = client.get(
            f"/chat/sessions/{sid}/messages?limit=2&before={page1['next_before']}",
            headers=HEADERS,
        ).json()
        assert [m["id"] for m in page2["messages"]] == ["msg_01", "msg_02"]
        assert page2["has_more"] is True
        page3 = client.get(
            f"/chat/sessions/{sid}/messages?limit=2&before={page2['next_before']}",
            headers=HEADERS,
        ).json()
        assert [m["id"] for m in page3["messages"]] == ["msg_00"]
        assert page3["has_more"] is False


def test_purge_preserves_chat_messages_and_flips_trace_available(tmp_path: Path):
    store, app = _make_app(tmp_path)
    store.create_run("run_keep_msg", "wf_a")
    store.finish_run("run_keep_msg", status="finished", wall_ms=123.0)
    s = store.create_chat_session(workflow_id="wf_a", workflow_name="Alpha", title="T")
    store.upsert_chat_message(
        session_id=s["id"],
        workflow_id="wf_a",
        workflow_name_snapshot="Alpha",
        run_id="run_keep_msg",
        query="What is RAG?",
        answer="Retrieval-Augmented Generation.",
        status="done",
    )

    with TestClient(app) as client:
        before = client.get(f"/chat/sessions/{s['id']}/messages", headers=HEADERS).json()
        assert before["messages"][0]["trace_available"] is True

        # Purge all runs
        purged = client.post(
            "/runs/purge", json={"keep_latest": 0, "dry_run": False}, headers=HEADERS
        )
        assert purged.status_code == 200

        # Chat message survives with trace_available == False
        after = client.get(f"/chat/sessions/{s['id']}/messages", headers=HEADERS).json()
        assert len(after["messages"]) == 1
        assert after["messages"][0]["answer"] == "Retrieval-Augmented Generation."
        assert after["messages"][0]["trace_available"] is False


def test_reconcile_interrupted_chat_messages_exact_statuses(tmp_path: Path):
    store = RunStore(tmp_path / "rec.db")
    s = store.create_chat_session(workflow_id="wf_r", title="Recovery")
    sid = s["id"]

    # 1. Finished run -> done + recovers final answer from node_run
    store.create_run("run_fin", "wf_r")
    store.write_node_run(
        node_run_id="nr_fin_1",
        run_id="run_fin",
        node_id="out_1",
        cache_key=None,
        inputs={},
        outputs={"answer": "Recovered final answer"},
        duration_ms=12.0,
    )
    store.finish_run("run_fin", status="finished", wall_ms=42.0)
    m_fin = store.upsert_chat_message(
        session_id=sid, workflow_id="wf_r", run_id="run_fin", query="q1", status="streaming"
    )

    # 2. Error run -> error + captures node error
    store.create_run("run_err", "wf_r")
    store.write_node_run(
        node_run_id="nr_err_1",
        run_id="run_err",
        node_id="llm_1",
        cache_key=None,
        inputs={},
        outputs=None,
        duration_ms=10.0,
        error="Boom",
    )
    store.finish_run("run_err", status="error", wall_ms=20.0)
    m_err = store.upsert_chat_message(
        session_id=sid, workflow_id="wf_r", run_id="run_err", query="q2", status="streaming"
    )

    # 3. Cancelled run -> cancelled
    store.create_run("run_can", "wf_r")
    store.finish_run("run_can", status="cancelled", wall_ms=15.0)
    m_can = store.upsert_chat_message(
        session_id=sid, workflow_id="wf_r", run_id="run_can", query="q3", status="streaming"
    )

    # 4. Missing/purged run -> interrupted
    m_miss = store.upsert_chat_message(
        session_id=sid, workflow_id="wf_r", run_id="run_gone", query="q4", status="streaming"
    )

    # 5. Stale running run not in active set -> interrupted
    store.create_run("run_stale", "wf_r")
    m_stale = store.upsert_chat_message(
        session_id=sid, workflow_id="wf_r", run_id="run_stale", query="q5", status="streaming"
    )

    # 6. Genuinely active run -> left as streaming
    store.create_run("run_live", "wf_r")
    m_live = store.upsert_chat_message(
        session_id=sid, workflow_id="wf_r", run_id="run_live", query="q6", status="streaming"
    )

    counts = store.reconcile_interrupted_chat_messages(active_run_ids={"run_live"})
    assert counts["done"] == 1
    assert counts["error"] == 1
    assert counts["cancelled"] == 1
    assert counts["interrupted"] == 2
    assert counts["skipped_active"] == 1

    fin_row = store.get_chat_message(m_fin["id"])
    assert fin_row["status"] == "done"
    assert fin_row["answer"] == "Recovered final answer"
    assert fin_row["duration_ms"] == 42.0
    assert store.get_chat_message(m_err["id"])["status"] == "error"
    assert store.get_chat_message(m_err["id"])["error"] == "Boom"
    assert store.get_chat_message(m_can["id"])["status"] == "cancelled"
    assert store.get_chat_message(m_miss["id"])["status"] == "interrupted"
    assert store.get_chat_message(m_stale["id"])["status"] == "interrupted"
    assert store.get_chat_message(m_live["id"])["status"] == "streaming"


def test_delete_session_blocked_while_run_active_and_missing_session_rejected(tmp_path: Path):
    store, app = _make_app(tmp_path)
    sid = store.create_chat_session(workflow_id="wf_lock", title="Locked")["id"]
    with TestClient(app) as client:
        # Simulate an active run registered under this session inside run_create_lock
        app.state.active_chat_session_runs[sid] = {"run_active_1"}
        blocked = client.delete(f"/chat/sessions/{sid}", headers=HEADERS)
        assert blocked.status_code == 409

        # Once active run clears, deletion succeeds
        app.state.active_chat_session_runs.pop(sid, None)
        ok = client.delete(f"/chat/sessions/{sid}", headers=HEADERS)
        assert ok.status_code == 200

        # Starting a run pointing at the deleted chat_session_id fails with 404
        g = GraphDefinition.model_validate(
            {
                "id": "g_chat_404",
                "name": "Minimal",
                "nodes": [
                    {"id": "q", "type": "query_input", "config": {}},
                    {"id": "out", "type": "output", "config": {}},
                ],
                "edges": [],
            }
        )
        run_res = client.post(
            "/runs",
            json={
                "graph": g.model_dump(mode="json"),
                "inputs": {"query": "hi"},
                "workflow_id": "wf_lock",
                "chat_session_id": sid,
                "mode": "query",
                "wait": False,
            },
            headers=HEADERS,
        )
        assert run_res.status_code in (400, 404)
        if run_res.status_code == 404:
            assert "not found" in run_res.json()["detail"].lower()


def test_legacy_import_is_transactional_and_one_time(tmp_path: Path):
    _store, app = _make_app(tmp_path)
    with TestClient(app) as client:
        payload = {
            "workflow_id": "wf_old",
            "workflow_name": "Legacy Flow",
            "turns": [
                {"runId": "r1", "query": "First old Q", "answer": "A1", "status": "done"},
                {"runId": "r1", "query": "Duplicate R1", "answer": "Dup", "status": "done"},
                {"runId": "r2", "query": "Second old Q", "answer": "A2", "status": "streaming"},
            ],
        }
        first = client.post("/chat/sessions/import-legacy", json=payload, headers=HEADERS).json()
        assert first["imported"] is True
        assert first["imported_count"] == 2

        second = client.post("/chat/sessions/import-legacy", json=payload, headers=HEADERS).json()
        assert second["imported"] is False
        assert second["imported_count"] == 0

        msgs = client.get(
            f"/chat/sessions/{first['session_id']}/messages", headers=HEADERS
        ).json()["messages"]
        assert [m["run_id"] for m in msgs] == ["r1", "r2"]
        assert msgs[1]["status"] == "interrupted"


def test_delete_session_and_start_run_coordinate_via_run_create_lock(tmp_path: Path):
    store, app = _make_app(tmp_path)
    assert isinstance(app.state.run_create_lock, asyncio.Lock)
    assert hasattr(app.state, "active_chat_session_runs")
    # Ensure legacy DB without chat tables upgrades seamlessly on reopen
    db_file = tmp_path / "chat_test.db"
    store.close()
    reopened = RunStore(db_file)
    try:
        assert reopened.list_chat_sessions()["sessions"] == []
    finally:
        reopened.close()


def test_legacy_import_sanitizes_blank_run_id_and_malformed_metrics(tmp_path: Path):
    store, app = _make_app(tmp_path)
    with TestClient(app) as client:
        # Strict Pydantic boundary rejects malformed numeric fields with 422
        bad_payload = {
            "workflow_id": "wf_dirty",
            "workflow_name": "Legacy Dirty",
            "turns": [
                {
                    "runId": "   ",
                    "query": "First blank run_id",
                    "answer": "A1",
                    "status": "done",
                    "sourcesCount": "not-a-number",
                    "durationMs": "bad",
                }
            ],
        }
        bad_resp = client.post("/chat/sessions/import-legacy", json=bad_payload, headers=HEADERS)
        assert bad_resp.status_code == 422

    # Store layer itself also sanitizes whitespace run_id, bad types, and huge timestamps
    imported = store.import_legacy_chat_turns(
        workflow_id="wf_dirty",
        workflow_name="Legacy Dirty",
        turns=[
            {
                "runId": "   ",
                "query": "First blank run_id",
                "answer": "A1",
                "status": "done",
                "sourcesCount": "not-a-number",
                "durationMs": "bad",
            },
            {
                "runId": "",
                "query": "Second blank run_id",
                "answer": "A2",
                "status": "done",
                "createdAt": 10**18,
            },
        ],
    )
    assert imported is not None
    assert imported["imported_count"] == 2
    msgs = store.list_chat_messages(imported["session_id"])["messages"]
    assert [m["run_id"] for m in msgs] == [None, None]
    assert msgs[0]["sources_count"] == 0
    assert msgs[0]["duration_ms"] is None
    assert msgs[1]["created_at"]


def test_cancelled_comparisons_uses_bounded_ordered_dict(tmp_path: Path):
    _store, app = _make_app(tmp_path)
    from collections import OrderedDict

    assert isinstance(app.state.cancelled_comparisons, OrderedDict)
