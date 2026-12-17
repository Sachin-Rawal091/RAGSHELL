"""Tests for persistent node cache, NODE_RUN cache-hit logging, and Re-run from node."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from engine.contracts import PortType
from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode, compute_downstream_nodes
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import NodeRegistry
from engine.server import create_app
from engine.store import RunStore
from nodes import register_stub_nodes


def _load_fixture_graph() -> GraphDefinition:
    fixture = Path(__file__).parent / "fixtures" / "test_graph.json"
    return GraphDefinition.model_validate(json.loads(fixture.read_text(encoding="utf-8")))


class TestCacheAndPartialRerun:
    def test_compute_downstream_nodes_and_missing_error(self):
        graph = GraphDefinition(
            id="g-branch",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="a", type="query_transform"),
                GraphNode(id="b", type="query_transform"),
                GraphNode(id="merge", type="hybrid_retriever"),
                GraphNode(id="out", type="output"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="a", target_port="query"
                ),
                GraphEdge(
                    source_node="q", source_port="query", target_node="b", target_port="query"
                ),
                GraphEdge(
                    source_node="a", source_port="query", target_node="merge", target_port="query"
                ),
                GraphEdge(
                    source_node="merge",
                    source_port="context",
                    target_node="out",
                    target_port="answer",
                ),
            ],
        )

        assert compute_downstream_nodes(graph, "a") == {"a", "merge", "out"}
        assert compute_downstream_nodes(graph, "b") == {"b"}
        assert compute_downstream_nodes(graph, "q") == {"q", "a", "b", "merge", "out"}

        with pytest.raises(ValueError, match="not found"):
            compute_downstream_nodes(graph, "nonexistent")

    def test_cache_hit_writes_node_run_and_bypass_reruns_downstream_only(self):
        counts = {"a": 0, "b": 0, "c": 0}
        reg = NodeRegistry()

        async def run_a(inputs, config, ctx):
            counts["a"] += 1
            return {"query": f"A:{inputs.get('query', '')}"}

        async def run_b(inputs, config, ctx):
            counts["b"] += 1
            return {"query": f"B({counts['b']}):{inputs.get('query', '')}"}

        async def run_c(inputs, config, ctx):
            counts["c"] += 1
            return {"answer": f"C:{inputs.get('query', '')}"}

        reg.register(
            NodeManifest(
                id="na",
                category=NodeCategory.IO,
                inputs=[PortDef(name="query", type=PortType.QUERY, required=False)],
                outputs=[PortDef(name="query", type=PortType.QUERY)],
            ),
            run_a,
        )
        reg.register(
            NodeManifest(
                id="nb",
                category=NodeCategory.PROMPT,
                inputs=[PortDef(name="query", type=PortType.QUERY)],
                outputs=[PortDef(name="query", type=PortType.QUERY)],
            ),
            run_b,
        )
        reg.register(
            NodeManifest(
                id="nc",
                category=NodeCategory.IO,
                inputs=[PortDef(name="query", type=PortType.QUERY)],
                outputs=[PortDef(name="answer", type=PortType.ANSWER)],
            ),
            run_c,
        )

        graph = GraphDefinition(
            id="g-cache",
            nodes=[
                GraphNode(id="a", type="na"),
                GraphNode(id="b", type="nb"),
                GraphNode(id="c", type="nc"),
            ],
            edges=[
                GraphEdge(
                    source_node="a", source_port="query", target_node="b", target_port="query"
                ),
                GraphEdge(
                    source_node="b", source_port="query", target_node="c", target_port="query"
                ),
            ],
        )

        store = RunStore(":memory:")
        cache: dict[str, dict] = {}

        # Run 1 populates cache
        Executor(graph, reg, store, cache=cache).compile_and_run({"query": "hello"}, run_id="r1")
        assert counts == {"a": 1, "b": 1, "c": 1}

        # Run 2 hits cache for all 3 AND still writes complete NODE_RUN trace rows
        Executor(graph, reg, store, cache=cache).compile_and_run({"query": "hello"}, run_id="r2")
        assert counts == {"a": 1, "b": 1, "c": 1}
        r2_rows = store.get_node_runs("r2")
        assert len(r2_rows) == 3
        assert all(row["duration_ms"] == 0.0 for row in r2_rows)
        assert "B(1):A:hello" in r2_rows[-1]["outputs"]

        # Run 3: re-run from "b" reuses cached "a", re-executes "b" and "c"
        bypass = compute_downstream_nodes(graph, "b")
        Executor(graph, reg, store, cache=cache, bypass_cache_nodes=bypass).compile_and_run(
            {"query": "hello"}, run_id="r3"
        )
        assert counts == {"a": 1, "b": 2, "c": 2}
        r3_rows = {row["node_id"]: row for row in store.get_node_runs("r3")}
        assert r3_rows["a"]["duration_ms"] == 0.0
        assert "B(2):A:hello" in r3_rows["c"]["outputs"]

    def test_server_persistent_cache_from_node_id_and_index_invalidation(self):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_stub_nodes(reg)
        app = create_app(store=store, registry=reg, auth_token="cache-token")
        client = TestClient(app)
        headers = {"Authorization": "Bearer cache-token"}

        graph_dict = _load_fixture_graph().model_dump(mode="json")

        # Run 1
        res1 = client.post(
            "/runs",
            json={"graph": graph_dict, "inputs": {"query": "How does cache work?"}, "wait": True},
            headers=headers,
        )
        assert res1.status_code == 200
        assert len(app.state.node_cache) == 5

        # Run 2 reuses cache cleanly across HTTP calls
        res2 = client.post(
            "/runs",
            json={"graph": graph_dict, "inputs": {"query": "How does cache work?"}, "wait": True},
            headers=headers,
        )
        assert res2.status_code == 200
        r2_id = res2.json()["run_id"]
        details2 = client.get(f"/runs/{r2_id}", headers=headers).json()
        assert len(details2["node_runs"]) == 5
        assert all(nr["duration_ms"] == 0.0 for nr in details2["node_runs"])

        # Re-run from "llm": upstream (q, ret, prompt) remain cached while llm/out re-run
        res3 = client.post(
            "/runs",
            json={
                "graph": graph_dict,
                "inputs": {"query": "How does cache work?"},
                "from_node_id": "llm",
                "wait": True,
            },
            headers=headers,
        )
        assert res3.status_code == 200
        r3_id = res3.json()["run_id"]
        details3 = client.get(f"/runs/{r3_id}", headers=headers).json()
        by_node = {nr["node_id"]: nr for nr in details3["node_runs"]}
        assert by_node["q"]["duration_ms"] == 0.0
        assert by_node["ret"]["duration_ms"] == 0.0
        assert by_node["prompt"]["duration_ms"] == 0.0

        # Invalid from_node_id returns 400
        bad = client.post(
            "/runs",
            json={
                "graph": graph_dict,
                "inputs": {"query": "x"},
                "from_node_id": "missing",
                "wait": True,
            },
            headers=headers,
        )
        assert bad.status_code == 400

        # Deleting an index invalidates node_cache automatically
        client.delete("/indices/knowledge", headers=headers)
        assert len(app.state.node_cache) == 0
