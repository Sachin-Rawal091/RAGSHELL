"""Tests for Phase 4 Milestone 1: Variants & Side-by-Side Compare Mode."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from engine.compare import (
    VariantValidationError,
    apply_variant_config,
    check_compare_index_warnings,
    compute_compare_diff,
)
from engine.contracts import PortType
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import NodeRegistry
from engine.server import create_app
from engine.store import RunStore
from nodes import register_core_nodes, register_stub_nodes


def _build_compare_graph() -> GraphDefinition:
    return GraphDefinition(
        id="cmp-base",
        name="Compare Base",
        nodes=[
            GraphNode(id="q", type="query_input"),
            GraphNode(id="ret", type="mock_ret", config={"order": "normal"}),
            GraphNode(id="rerank", type="reranker", config={"method": "bm25", "top_n": 3}),
            GraphNode(id="prompt", type="stub_prompt"),
            GraphNode(id="llm", type="stub_llm", config={"prefix": "ANS"}),
            GraphNode(id="out", type="output"),
        ],
        edges=[
            GraphEdge(
                source_node="q", source_port="query", target_node="ret", target_port="query"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="rerank", target_port="query"
            ),
            GraphEdge(
                source_node="ret",
                source_port="context",
                target_node="rerank",
                target_port="context",
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="prompt", target_port="query"
            ),
            GraphEdge(
                source_node="rerank",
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
                source_node="llm", source_port="answer", target_node="out", target_port="answer"
            ),
        ],
    )


def _register_compare_nodes(reg: NodeRegistry) -> None:
    register_core_nodes(reg)
    register_stub_nodes(reg)

    ret_manifest = NodeManifest(
        id="mock_ret",
        category=NodeCategory.RETRIEVER,
        inputs=[PortDef(name="query", type=PortType.QUERY)],
        outputs=[PortDef(name="context", type=PortType.CONTEXT)],
        cacheable=True,
    )

    async def mock_ret_run(
        inputs: dict[str, Any], config: dict[str, Any], ctx: Any
    ) -> dict[str, Any]:
        await asyncio.sleep(0.015)
        chunks = [
            {
                "chunk_id": "c1",
                "asset_id": "doc1.md",
                "text": "alpha retrieval chunk",
                "_distance": 0.2,
            },
            {
                "chunk_id": "c2",
                "asset_id": "doc2.md",
                "text": "beta retrieval chunk",
                "_distance": 0.1,
            },
        ]
        if config.get("order") == "flipped":
            chunks = list(reversed(chunks)) + [
                {
                    "chunk_id": "c3",
                    "asset_id": "doc3.md",
                    "text": "gamma extra chunk",
                    "_distance": 0.3,
                }
            ]
        return {"context": chunks}

    reg.register(ret_manifest, mock_ret_run)


class TestCompareUnitLogic:
    def test_apply_variant_config_and_bypass_validation(self):
        reg = NodeRegistry()
        _register_compare_nodes(reg)
        graph = _build_compare_graph()

        patched = apply_variant_config(graph, {"rerank": {"__bypass__": True}}, reg)
        rerank_node = next(n for n in patched.nodes if n.id == "rerank")
        assert rerank_node.config["__bypass__"] is True
        assert next(n for n in graph.nodes if n.id == "rerank").config.get("__bypass__") is None

        # Non-shape-preserving or ambiguous nodes must fail bypass validation
        with pytest.raises(VariantValidationError, match="cannot be bypassed"):
            apply_variant_config(graph, {"llm": {"__bypass__": True}}, reg)
        with pytest.raises(VariantValidationError, match="cannot be bypassed"):
            apply_variant_config(graph, {"out": {"__bypass__": True}}, reg)

        # Single required matching-type pass-through nodes qualify
        from engine.compare import is_bypassable_manifest

        assert is_bypassable_manifest(reg.get_manifest("reranker")) is True
        assert is_bypassable_manifest(reg.get_manifest("mmr_retriever")) is True
        assert is_bypassable_manifest(reg.get_manifest("query_transform")) is True
        assert is_bypassable_manifest(reg.get_manifest("bm25_retriever")) is False
        assert is_bypassable_manifest(reg.get_manifest("hybrid_retriever")) is False
        assert is_bypassable_manifest(reg.get_manifest("output")) is False

        # Unknown node id must fail
        with pytest.raises(VariantValidationError, match="unknown node"):
            apply_variant_config(graph, {"does_not_exist": {"top_k": 5}}, reg)

    def test_index_warnings_and_diff_computation(self):
        store = RunStore(":memory:")
        store.save_index_record("docs", "text-embedding-3-small", 1536, "h1")
        g_a = GraphDefinition(
            id="ga",
            nodes=[
                GraphNode(
                    id="e",
                    type="litellm_embedder",
                    config={"model": "text-embedding-3-small", "dimension": 1536},
                ),
                GraphNode(id="r", type="vector_retriever", config={"collection_name": "docs"}),
            ],
            edges=[],
        )
        g_b = GraphDefinition(
            id="gb",
            nodes=[
                GraphNode(
                    id="e",
                    type="litellm_embedder",
                    config={"model": "ollama/nomic-embed-text", "dimension": 768},
                ),
                GraphNode(id="r", type="vector_retriever", config={"collection_name": "docs"}),
            ],
            edges=[],
        )
        warnings = check_compare_index_warnings(g_a, g_b, store)
        assert any("Variant A" in w and "Variant B" in w for w in warnings)
        assert any("Variant B" in w and "stored index" in w for w in warnings)

        diff = compute_compare_diff(
            {"id": "ra", "status": "finished"},
            [
                {
                    "node_id": "ret",
                    "iteration": 1,
                    "duration_ms": 20.0,
                    "original_duration_ms": 20.0,
                    "cache_hit": 0,
                    "outputs": json.dumps(
                        {
                            "context": [
                                {"chunk_id": "c1", "text": "one", "_distance": 0.1},
                                {"chunk_id": "c2", "text": "two", "_distance": 0.2},
                            ]
                        }
                    ),
                },
                {
                    "node_id": "out",
                    "iteration": 1,
                    "duration_ms": 5.0,
                    "original_duration_ms": 5.0,
                    "cache_hit": 0,
                    "outputs": json.dumps({"answer": "Answer A"}),
                },
            ],
            {"id": "rb", "status": "finished"},
            [
                {
                    "node_id": "ret",
                    "iteration": 1,
                    "duration_ms": 0.0,
                    "original_duration_ms": 20.0,
                    "cache_hit": 1,
                    "outputs": json.dumps(
                        {
                            "context": [
                                {"chunk_id": "c2", "text": "two", "_distance": 0.2},
                                {"chunk_id": "c3", "text": "three", "_distance": 0.3},
                            ]
                        }
                    ),
                },
                {
                    "node_id": "out",
                    "iteration": 1,
                    "duration_ms": 6.0,
                    "original_duration_ms": 6.0,
                    "cache_hit": 0,
                    "outputs": json.dumps({"answer": "Answer B"}),
                },
            ],
        )
        assert diff["summary"]["shared_count"] == 1
        assert diff["summary"]["only_a_count"] == 1
        assert diff["summary"]["only_b_count"] == 1
        assert diff["shared_chunks"][0]["rank_a"] == 2
        assert diff["shared_chunks"][0]["rank_b"] == 1
        assert diff["timing_b"]["wall_ms"] == 6.0
        assert diff["timing_b"]["effective_ms"] == 26.0
        assert diff["timing_b"]["cached_nodes"] == 1
        store.close()


class TestCompareEndpoints:
    def test_variant_crud_and_sync_compare_with_cache_and_bypass(self):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        _register_compare_nodes(reg)
        app = create_app(store=store, registry=reg, auth_token="cmp-tok")
        headers = {"Authorization": "Bearer cmp-tok"}
        client = TestClient(app)

        # 1. Variant CRUD
        put_res = client.put(
            "/workflows/wf-1/variants/var-b",
            json={"name": "No Reranker", "overrides": {"rerank": {"__bypass__": True}}},
            headers=headers,
        )
        assert put_res.status_code == 200
        assert put_res.json()["name"] == "No Reranker"

        list_res = client.get("/workflows/wf-1/variants", headers=headers)
        assert list_res.status_code == 200
        assert len(list_res.json()) == 1

        # 2. Run Compare synchronously: A normal vs B saved variant (bypassed reranker)
        graph = _build_compare_graph()
        cmp_res = client.post(
            "/compare",
            json={
                "graph": graph.model_dump(mode="json"),
                "inputs": {"query": "how does ragshell compare?"},
                "workflow_id": "wf-1",
                "variant_a_name": "Baseline (Rerank)",
                "variant_b_id": "var-b",
                "variant_b_name": "No Reranker",
                "wait": True,
            },
            headers=headers,
        )
        assert cmp_res.status_code == 200
        payload = cmp_res.json()
        assert payload["status"] == "finished"
        assert payload["diff"]["timing_a"]["wall_ms"] > 10.0

        # Upstream 'q' and 'ret' are cached on Variant B, while 'rerank' is bypassed (0ms)!
        b_nodes = {nr["node_id"]: nr for nr in payload["node_runs_b"]}
        assert b_nodes["ret"]["cache_hit"] == 1
        assert b_nodes["ret"]["duration_ms"] == 0.0
        assert b_nodes["ret"]["original_duration_ms"] > 10.0
        assert json.loads(b_nodes["rerank"]["outputs"]).get("__bypassed__") is True
        assert payload["diff"]["timing_b"]["bypassed_nodes"] == 1
        assert payload["diff"]["timing_b"]["cached_nodes"] >= 2
        assert payload["diff"]["timing_b"]["effective_ms"] > payload["diff"]["timing_b"]["wall_ms"]

        # 3. Cold benchmark + reverse execution order ("ba") eliminates cache sharing & order bias
        cold_res = client.post(
            "/compare",
            json={
                "graph": graph.model_dump(mode="json"),
                "inputs": {"query": "how does ragshell compare?"},
                "execution_order": "ba",
                "bypass_cache": True,
                "wait": True,
            },
            headers=headers,
        )
        assert cold_res.status_code == 200
        cold_payload = cold_res.json()
        assert cold_payload["execution_order"] == "ba"
        assert cold_payload["diff"]["timing_a"]["cached_nodes"] == 0
        assert cold_payload["diff"]["timing_b"]["cached_nodes"] == 0
        # Variant B ran first in order
        assert cold_payload["run_b"]["started_at"] <= cold_payload["run_a"]["started_at"]

        # 4. Companion cache_timings stays strictly bounded to live node_cache keys
        assert set(app.state.node_cache_timings.keys()).issubset(set(app.state.node_cache.keys()))

        # 5. Clean up variant
        del_res = client.delete("/workflows/wf-1/variants/var-b", headers=headers)
        assert del_res.status_code == 200
        assert client.delete("/workflows/wf-1/variants/var-b", headers=headers).status_code == 404
        store.close()

    def test_compare_rejects_invalid_bypass_and_supports_async_cancel(self):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        _register_compare_nodes(reg)

        slow_manifest = NodeManifest(
            id="slow_blocker",
            category=NodeCategory.RETRIEVER,
            inputs=[PortDef(name="query", type=PortType.QUERY)],
            outputs=[PortDef(name="context", type=PortType.CONTEXT)],
        )

        async def slow_run(inputs, config, ctx):
            await asyncio.sleep(5)
            return {"context": []}

        reg.register(slow_manifest, slow_run)
        app = create_app(store=store, registry=reg, auth_token="tok")
        headers = {"Authorization": "Bearer tok"}
        client = TestClient(app)

        bad_res = client.post(
            "/compare",
            json={
                "graph": _build_compare_graph().model_dump(mode="json"),
                "inputs": {"query": "hi"},
                "variant_b_overrides": {"llm": {"__bypass__": True}},
                "wait": True,
            },
            headers=headers,
        )
        assert bad_res.status_code == 400

        async def _run_cancel_flow():
            slow_graph = GraphDefinition(
                id="cmp-slow",
                nodes=[
                    GraphNode(id="q", type="query_input"),
                    GraphNode(id="slow", type="slow_blocker"),
                ],
                edges=[
                    GraphEdge(
                        source_node="q",
                        source_port="query",
                        target_node="slow",
                        target_port="query",
                    )
                ],
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as ac:
                start = await ac.post(
                    "/compare",
                    json={
                        "graph": slow_graph.model_dump(mode="json"),
                        "inputs": {"query": "wait"},
                        "wait": False,
                    },
                    headers=headers,
                )
                assert start.status_code == 200
                data = start.json()
                assert data["status"] == "running"
                gid = data["compare_group_id"]

                await asyncio.sleep(0.05)
                cancel = await ac.post(f"/compare/{gid}/cancel", headers=headers)
                assert cancel.status_code == 200
                assert cancel.json()["status"] == "cancelled"

                await asyncio.sleep(0.05)
                poll = await ac.get(f"/compare/{gid}", headers=headers)
                assert poll.status_code == 200
                assert poll.json()["status"] == "cancelled"
                assert poll.json()["run_b"] is None

        asyncio.run(_run_cancel_flow())
        store.close()
