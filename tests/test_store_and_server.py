"""Tests for RunStore workflow/provider persistence and FastAPI engine endpoints."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from engine.graph import GraphDefinition, GraphNode
from engine.server import create_app
from engine.store import RunStore


@pytest.fixture
def store():
    return RunStore(":memory:")


@pytest.fixture
def client(store):
    app = create_app(store=store, auth_token="test-secret-token")
    return TestClient(app)


class TestStoreWorkflowsAndProfiles:
    def test_save_and_get_workflow(self, store: RunStore):
        graph = GraphDefinition(
            id="wf1",
            name="My Workflow",
            nodes=[GraphNode(id="n1", type="query_input")],
            edges=[],
        )
        store.save_workflow(
            workflow_id="wf1",
            name="My Workflow",
            graph=graph.model_dump(mode="json"),
            mode="query",
        )
        wf = store.get_workflow("wf1")
        assert wf is not None
        assert wf["id"] == "wf1"
        assert wf["name"] == "My Workflow"
        assert wf["mode"] == "query"
        assert wf["graph"]["nodes"][0]["id"] == "n1"

    def test_list_workflows(self, store: RunStore):
        store.save_workflow("w1", "Workflow 1", {"nodes": []}, "query")
        store.save_workflow("w2", "Workflow 2", {"nodes": []}, "ingestion")
        wfs = store.list_workflows()
        assert len(wfs) == 2
        ids = {w["id"] for w in wfs}
        assert ids == {"w1", "w2"}

    def test_save_and_get_provider_profile(self, store: RunStore):
        store.save_provider_profile(
            profile_id="ollama-local",
            provider="ollama",
            base_url="http://127.0.0.1:11434",
            secret_ref="keychain:ollama",
        )
        profile = store.get_provider_profile("ollama-local")
        assert profile is not None
        assert profile["provider"] == "ollama"
        assert profile["base_url"] == "http://127.0.0.1:11434"
        assert profile["secret_ref"] == "keychain:ollama"

    def test_list_provider_profiles(self, store: RunStore):
        store.save_provider_profile("p1", "ollama")
        store.save_provider_profile("p2", "openai")
        profiles = store.list_provider_profiles()
        assert len(profiles) == 2


class TestServerEndpoints:
    def test_auth_rejection(self, client: TestClient):
        # Missing auth header
        res = client.get("/health")
        assert res.status_code == 401

        # Bad token
        res = client.get("/health", headers={"Authorization": "Bearer wrong-token"})
        assert res.status_code == 401

    def test_health(self, client: TestClient):
        res = client.get("/health", headers={"Authorization": "Bearer test-secret-token"})
        assert res.status_code == 200
        data = res.json()
        assert data["status"] == "ok"
        assert "version" in data

    def test_get_nodes(self, client: TestClient):
        res = client.get("/nodes", headers={"Authorization": "Bearer test-secret-token"})
        assert res.status_code == 200
        manifests = res.json()
        assert isinstance(manifests, list)
        assert any(m["id"] == "query_input" for m in manifests)

    def test_workflow_crud_endpoints(self, client: TestClient):
        headers = {"Authorization": "Bearer test-secret-token"}
        # Create/save workflow
        wf_payload = {
            "name": "Test Flow",
            "graph": {
                "id": "tf-1",
                "name": "Test Flow",
                "nodes": [{"id": "q", "type": "query_input"}],
                "edges": [],
            },
            "mode": "query",
        }
        res = client.put("/workflows/tf-1", json=wf_payload, headers=headers)
        assert res.status_code == 200

        # Get workflow
        res = client.get("/workflows/tf-1", headers=headers)
        assert res.status_code == 200
        assert res.json()["name"] == "Test Flow"

        # List workflows
        res = client.get("/workflows", headers=headers)
        assert res.status_code == 200
        assert len(res.json()) >= 1

        # Rename workflow cleanly (PATCH) preserves trust metadata and updates graph name
        rename_res = client.patch(
            "/workflows/tf-1",
            json={"name": "Renamed Test Flow"},
            headers=headers,
        )
        assert rename_res.status_code == 200
        renamed_body = rename_res.json()
        assert renamed_body["name"] == "Renamed Test Flow"
        assert renamed_body["trust_level"] == "trusted"

        fetched_after = client.get("/workflows/tf-1", headers=headers).json()
        assert fetched_after["name"] == "Renamed Test Flow"
        assert fetched_after["graph"]["name"] == "Renamed Test Flow"

        # Blank rename rejected and missing workflow returns 404
        assert (
            client.patch("/workflows/tf-1", json={"name": "   "}, headers=headers).status_code
            == 400
        )
        assert (
            client.patch(
                "/workflows/missing-wf", json={"name": "Valid"}, headers=headers
            ).status_code
            == 404
        )

    def test_run_endpoints(self, client: TestClient):
        headers = {"Authorization": "Bearer test-secret-token"}
        # Note: query to answer type mismatch would normally fail validation,
        # so let's use the valid test_graph from fixtures!
        import json
        from pathlib import Path

        fixture_path = Path(__file__).parent / "fixtures" / "test_graph.json"
        valid_graph = json.loads(fixture_path.read_text())

        # POST /runs
        run_payload = {
            "graph": valid_graph,
            "inputs": {"query": "Hello API!"},
        }
        res = client.post("/runs", json=run_payload, headers=headers)
        assert res.status_code == 200
        data = res.json()
        assert "run_id" in data
        run_id = data["run_id"]

        # GET /runs/{id}
        res = client.get(f"/runs/{run_id}", headers=headers)
        assert res.status_code == 200
        run_details = res.json()
        assert run_details["run"]["status"] in ("finished", "running")
        assert len(run_details["node_runs"]) >= 5

    def test_websocket_auth(self, client: TestClient):
        with pytest.raises(Exception):
            with client.websocket_connect("/runs/r1/events"):
                pass

        # Valid connection with scoped single-use WS ticket
        ticket = client.post(
            "/ws-ticket",
            json={"run_id": "r1"},
            headers={"Authorization": "Bearer test-secret-token"},
        ).json()["ticket"]
        with client.websocket_connect(f"/runs/r1/events?ws_ticket={ticket}") as ws:
            assert ws is not None


class TestRunIdempotencyAndReplay:
    @pytest.mark.asyncio
    async def test_concurrent_post_runs_idempotent_and_conflict(self):
        import asyncio
        import json
        from pathlib import Path

        import httpx

        store = RunStore(":memory:")
        app = create_app(store=store, auth_token="test-secret-token")
        headers = {"Authorization": "Bearer test-secret-token"}
        fixture_path = Path(__file__).parent / "fixtures" / "test_graph.json"
        valid_graph = json.loads(fixture_path.read_text())

        shared_run_id = "idemp-run-1"
        payload = {
            "graph": valid_graph,
            "inputs": {"query": "Idempotent query"},
            "run_id": shared_run_id,
            "wait": True,
        }

        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://127.0.0.1:8000"
            ) as aclient:
                r1, r2 = await asyncio.gather(
                    aclient.post("/runs", json=payload, headers=headers),
                    aclient.post("/runs", json=payload, headers=headers),
                )
                assert r1.status_code == 200
                assert r2.status_code == 200
                assert r1.json()["run_id"] == shared_run_id
                assert r2.json()["run_id"] == shared_run_id

                # Same run_id with different query payload must return 409 Conflict
                diff_payload = {
                    "graph": valid_graph,
                    "inputs": {"query": "Conflicting query"},
                    "run_id": shared_run_id,
                    "wait": False,
                }
                conflict = await aclient.post("/runs", json=diff_payload, headers=headers)
                assert conflict.status_code == 409

                # Same run_id with identical payload after completion remains idempotent
                repeat = await aclient.post(
                    "/runs", json={**payload, "wait": False}, headers=headers
                )
                assert repeat.status_code == 200
                assert repeat.json()["status"] == "finished"

        assert len(store.list_runs()) == 1
        store.close()

    def test_ws_atomic_seq_replay_since_seq_and_eviction_protection(self):
        import asyncio
        import json
        from pathlib import Path

        from engine.contracts import PortType
        from engine.events import RunEvent, RunEventType
        from engine.manifest import NodeCategory, NodeManifest, PortDef
        from engine.registry import NodeRegistry
        from nodes import register_core_nodes, register_stub_nodes

        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_core_nodes(reg)
        register_stub_nodes(reg)

        async def burst_node(inputs: dict, config: dict, ctx) -> dict:
            count = int(config.get("count", 5))
            if config.get("pause_ms"):
                await asyncio.sleep(int(config["pause_ms"]) / 1000.0)
            for idx in range(count):
                ctx.emit(
                    RunEvent(
                        type=RunEventType.TOKEN,
                        node_id=ctx.node_id,
                        data={"token": f"t{idx} "},
                    )
                )
            return {"answer": f"emitted-{count}"}

        reg.register(
            NodeManifest(
                id="burst_test_node",
                name="Burst Test Node",
                category=NodeCategory.LLM,
                inputs=[PortDef(name="query", type=PortType.QUERY)],
                outputs=[PortDef(name="answer", type=PortType.ANSWER)],
            ),
            burst_node,
        )
        app = create_app(store=store, registry=reg, auth_token="test-secret-token")
        headers = {"Authorization": "Bearer test-secret-token"}

        def _make_burst_graph(gid: str, count: int, pause_ms: int = 0) -> dict:
            return {
                "id": gid,
                "name": gid,
                "nodes": [
                    {"id": "q", "type": "query_input", "config": {}},
                    {
                        "id": "b",
                        "type": "burst_test_node",
                        "config": {"count": count, "pause_ms": pause_ms},
                    },
                    {"id": "o", "type": "output", "config": {}},
                ],
                "edges": [
                    {
                        "source_node": "q",
                        "source_port": "query",
                        "target_node": "b",
                        "target_port": "query",
                    },
                    {
                        "source_node": "b",
                        "source_port": "answer",
                        "target_node": "o",
                        "target_port": "answer",
                    },
                ],
            }

        burst_graph = _make_burst_graph("burst-g", 1050)

        with TestClient(app) as tclient:
            # 1. Start a live run with two subscribers receiving identical monotonic seqs
            live_id = "seq-live-1"
            t1 = tclient.post("/ws-ticket", json={"run_id": live_id}, headers=headers).json()[
                "ticket"
            ]
            t2 = tclient.post("/ws-ticket", json={"run_id": live_id}, headers=headers).json()[
                "ticket"
            ]
            fixture_path = Path(__file__).parent / "fixtures" / "test_graph.json"
            valid_graph = json.loads(fixture_path.read_text())

            with (
                tclient.websocket_connect(f"/runs/{live_id}/events?ws_ticket={t1}") as ws1,
                tclient.websocket_connect(f"/runs/{live_id}/events?ws_ticket={t2}") as ws2,
            ):
                m1 = ws1.receive_json()
                m2 = ws2.receive_json()
                assert m1["type"] == "replay_status" and m1["replay_complete"] is True
                assert m2["type"] == "replay_status" and m2["replay_complete"] is True

                res = tclient.post(
                    "/runs",
                    json={
                        "graph": valid_graph,
                        "inputs": {"query": "hello"},
                        "run_id": live_id,
                        "wait": False,
                    },
                    headers=headers,
                )
                assert res.status_code == 200

                evs1, evs2 = [], []
                for ws, bucket in ((ws1, evs1), (ws2, evs2)):
                    for _ in range(100):
                        ev = ws.receive_json()
                        bucket.append(ev)
                        if ev["type"] == "finished" and not ev.get("node_id"):
                            break

                seqs1 = [e["seq"] for e in evs1]
                seqs2 = [e["seq"] for e in evs2]
                assert seqs1 == list(range(1, len(evs1) + 1))
                assert seqs2 == seqs1

            # 2. since_seq=2 replays only strictly newer events without duplicates
            t3 = tclient.post("/ws-ticket", json={"run_id": live_id}, headers=headers).json()[
                "ticket"
            ]
            with tclient.websocket_connect(
                f"/runs/{live_id}/events?ws_ticket={t3}&since_seq=2"
            ) as ws3:
                rs = ws3.receive_json()
                assert rs["type"] == "replay_status"
                assert rs["replay_complete"] is True
                resumed = []
                for _ in range(100):
                    ev = ws3.receive_json()
                    resumed.append(ev)
                    if ev["type"] == "finished" and not ev.get("node_id"):
                        break
                assert resumed[0]["seq"] == 3
                assert [e["seq"] for e in resumed] == list(range(3, resumed[-1]["seq"] + 1))

            # 3. >1000 events triggers sliding window + incomplete replay notice
            big_id = "seq-overflow-1"
            res_big = tclient.post(
                "/runs",
                json={
                    "graph": burst_graph,
                    "inputs": {"query": "burst"},
                    "run_id": big_id,
                    "wait": True,
                },
                headers=headers,
            )
            assert res_big.status_code == 200
            details = tclient.get(f"/runs/{big_id}", headers=headers).json()
            assert details["event_stream"]["latest_seq"] >= 1050
            assert details["event_stream"]["oldest_available_seq"] > 10

            t4 = tclient.post("/ws-ticket", json={"run_id": big_id}, headers=headers).json()[
                "ticket"
            ]
            with tclient.websocket_connect(
                f"/runs/{big_id}/events?ws_ticket={t4}&since_seq=5"
            ) as ws4:
                rs = ws4.receive_json()
                assert rs["type"] == "replay_status"
                assert rs["replay_complete"] is False
                expected_oldest = details["event_stream"]["oldest_available_seq"]
                assert rs["oldest_available_seq"] == expected_oldest
                first_replayed = ws4.receive_json()
                assert first_replayed["seq"] == rs["oldest_available_seq"]

            # 4. Active run history & seq counters survive >50 subsequent runs
            protected_id = "protected-active-run"
            slow_graph = _make_burst_graph("slow-g", 2, pause_ms=20)
            t_prot = tclient.post(
                "/ws-ticket", json={"run_id": protected_id}, headers=headers
            ).json()["ticket"]
            with tclient.websocket_connect(f"/runs/{protected_id}/events?ws_ticket={t_prot}"):
                r_prot = tclient.post(
                    "/runs",
                    json={
                        "graph": slow_graph,
                        "inputs": {"query": "hold"},
                        "run_id": protected_id,
                        "wait": True,
                    },
                    headers=headers,
                )
                assert r_prot.status_code == 200
                for idx in range(55):
                    r_other = tclient.post(
                        "/runs",
                        json={
                            "graph": valid_graph,
                            "inputs": {"query": f"q{idx}"},
                            "run_id": f"sweep-{idx}",
                            "wait": True,
                        },
                        headers=headers,
                    )
                    assert r_other.status_code == 200
                assert protected_id in app.state.event_history
                assert protected_id in app.state.event_seq

        store.close()

    def test_ws_mid_run_replay_to_live_handoff_has_no_gaps_or_dupes(self):
        import asyncio
        import time

        from engine.contracts import PortType
        from engine.events import RunEvent, RunEventType
        from engine.manifest import NodeCategory, NodeManifest, PortDef
        from engine.registry import NodeRegistry
        from nodes import register_core_nodes, register_stub_nodes

        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_core_nodes(reg)
        register_stub_nodes(reg)

        async def steady_node(inputs: dict, config: dict, ctx) -> dict:
            def _emit_from_thread(start: int, end: int) -> None:
                for idx in range(start, end):
                    ctx.emit(
                        RunEvent(
                            type=RunEventType.TOKEN,
                            node_id=ctx.node_id,
                            data={"token": f"w{idx} "},
                        )
                    )
                    time.sleep(0.002)

            for idx in range(20):
                ctx.emit(
                    RunEvent(
                        type=RunEventType.TOKEN,
                        node_id=ctx.node_id,
                        data={"token": f"w{idx} "},
                    )
                )
                await asyncio.sleep(0.002)
            await asyncio.to_thread(_emit_from_thread, 20, 40)
            return {"answer": "done"}

        reg.register(
            NodeManifest(
                id="steady_test_node",
                name="Steady Test Node",
                category=NodeCategory.LLM,
                inputs=[PortDef(name="query", type=PortType.QUERY)],
                outputs=[PortDef(name="answer", type=PortType.ANSWER)],
            ),
            steady_node,
        )
        app = create_app(store=store, registry=reg, auth_token="test-secret-token")
        headers = {"Authorization": "Bearer test-secret-token"}
        steady_graph = {
            "id": "steady-g",
            "name": "Steady Graph",
            "nodes": [
                {"id": "q", "type": "query_input", "config": {}},
                {"id": "s", "type": "steady_test_node", "config": {}},
                {"id": "o", "type": "output", "config": {}},
            ],
            "edges": [
                {
                    "source_node": "q",
                    "source_port": "query",
                    "target_node": "s",
                    "target_port": "query",
                },
                {
                    "source_node": "s",
                    "source_port": "answer",
                    "target_node": "o",
                    "target_port": "answer",
                },
            ],
        }

        run_id = "handoff-run-1"
        with TestClient(app) as tclient:
            res = tclient.post(
                "/runs",
                json={
                    "graph": steady_graph,
                    "inputs": {"query": "go"},
                    "run_id": run_id,
                    "wait": False,
                },
                headers=headers,
            )
            assert res.status_code == 200
            time.sleep(0.04)  # Let some events emit before attaching mid-run WS
            ticket = tclient.post("/ws-ticket", json={"run_id": run_id}, headers=headers).json()[
                "ticket"
            ]
            with tclient.websocket_connect(f"/runs/{run_id}/events?ws_ticket={ticket}") as ws:
                rs = ws.receive_json()
                assert rs["type"] == "replay_status"
                assert rs["replay_complete"] is True
                received = []
                for _ in range(100):
                    ev = ws.receive_json()
                    received.append(ev)
                    if ev["type"] == "finished" and not ev.get("node_id"):
                        break
                seqs = [e["seq"] for e in received]
                assert len(received) >= 40
                assert all(e["type"] != "error" for e in received)
                assert seqs == list(range(1, len(received) + 1))

        store.close()

    def test_post_runs_400_logs_validation_detail(self, caplog):
        import logging

        store = RunStore(":memory:")
        app = create_app(store=store, auth_token="t")
        client = TestClient(app)
        headers = {"Authorization": "Bearer t"}
        # Unconnected output node fails required input validation with 400
        invalid_graph = {
            "id": "invalid-g",
            "name": "Invalid",
            "nodes": [
                {"id": "q", "type": "query_input", "config": {}, "position": {"x": 0, "y": 0}},
                {"id": "out", "type": "output", "config": {}, "position": {"x": 100, "y": 0}},
            ],
            "edges": [],
        }
        with caplog.at_level(logging.WARNING, logger="engine.server"):
            res = client.post(
                "/runs",
                json={"graph": invalid_graph, "inputs": {"query": "hi"}, "wait": False},
                headers=headers,
            )
        assert res.status_code == 400
        detail = res.json()["detail"]
        assert "required input port 'answer' is not connected" in detail
        assert any(
            "POST /runs rejected (400):" in rec.getMessage() and "answer" in rec.getMessage()
            for rec in caplog.records
        )
        store.close()
