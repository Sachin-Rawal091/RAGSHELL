"""Tests for Phase 4 Milestone 4: router_node, loop_node, validation, and agentic_rag."""

from __future__ import annotations

import json
from typing import Any

import pytest

from engine.contracts import CONTROL_SKIPPED_KEY, PortType
from engine.events import RunEvent
from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import NodeRegistry
from engine.store import RunStore
from engine.templates import ALL_TEMPLATES
from engine.validation import GraphValidationError, validate_graph
from nodes import register_core_nodes, register_stub_nodes


def _branch_test_registry() -> NodeRegistry:
    reg = NodeRegistry()
    register_core_nodes(reg)
    register_stub_nodes(reg)

    for bid in ("branch_primary", "branch_fallback"):
        m = NodeManifest(
            id=bid,
            category=NodeCategory.LLM,
            inputs=[PortDef(name="context", type=PortType.CONTEXT, required=True)],
            outputs=[PortDef(name="answer", type=PortType.ANSWER, required=False)],
        )

        async def _fn(
            inputs: dict[str, Any],
            config: dict[str, Any],
            ctx: Any,
            *,
            label: str = bid,
        ) -> dict[str, Any]:
            cnt = len(inputs.get("context") or [])
            return {"answer": f"{label}:{cnt}"}

        reg.register(m, _fn)

    # Mock re-embedder / retriever / query_transform for deterministic offline agentic_rag test
    emb_m = NodeManifest(
        id="mock_emb",
        category=NodeCategory.EMBEDDER,
        inputs=[PortDef(name="query", type=PortType.QUERY, required=True)],
        outputs=[PortDef(name="embeddings", type=PortType.EMBEDDINGS)],
        cacheable=True,
    )

    async def _emb_run(inputs: dict[str, Any], config: dict[str, Any], ctx: Any) -> dict[str, Any]:
        q = str(inputs.get("query") or "")
        return {"embeddings": [float(len(q)), 1.0 if "expanded" in q else 0.0]}

    reg.register(emb_m, _emb_run)

    ret_m = NodeManifest(
        id="mock_ret",
        category=NodeCategory.RETRIEVER,
        inputs=[PortDef(name="embeddings", type=PortType.EMBEDDINGS, required=True)],
        outputs=[PortDef(name="context", type=PortType.CONTEXT)],
        cacheable=True,
    )

    async def _ret_run(inputs: dict[str, Any], config: dict[str, Any], ctx: Any) -> dict[str, Any]:
        vec = inputs.get("embeddings") or [0.0, 0.0]
        if config.get("always_empty"):
            return {"context": []}
        if vec[1] >= 0.5:
            return {
                "context": [
                    {"chunk_id": "c-good-1", "text": "exact grounded hit", "_distance": 0.1},
                    {"chunk_id": "c-good-2", "text": "supporting hit", "_distance": 0.2},
                ]
            }
        return {"context": []}

    reg.register(ret_m, _ret_run)

    qt_m = NodeManifest(
        id="mock_qt",
        category=NodeCategory.IO,
        inputs=[PortDef(name="query", type=PortType.QUERY, required=True)],
        outputs=[PortDef(name="query", type=PortType.QUERY)],
        cacheable=True,
    )

    async def _qt_run(inputs: dict[str, Any], config: dict[str, Any], ctx: Any) -> dict[str, Any]:
        q = str(inputs.get("query") or "")
        return {"query": f"expanded:{q}"}

    reg.register(qt_m, _qt_run)
    return reg


class TestCycleAndLoopValidation:
    def test_hidden_subcycle_alongside_loop_node_is_rejected(self):
        reg = _branch_test_registry()
        # Hidden plain cycle a <-> b sitting outside loop_node MUST still fail!
        graph = GraphDefinition(
            id="g-subcycle",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="a", type="query_transform"),
                GraphNode(id="b", type="query_transform"),
                GraphNode(id="emb", type="mock_emb"),
                GraphNode(id="ret", type="mock_ret"),
                GraphNode(id="loop", type="loop_node"),
                GraphNode(id="out", type="output"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="a", target_port="query"
                ),
                GraphEdge(
                    source_node="a", source_port="query", target_node="b", target_port="query"
                ),
                GraphEdge(
                    source_node="b", source_port="query", target_node="a", target_port="query"
                ),
                GraphEdge(
                    source_node="b", source_port="query", target_node="emb", target_port="query"
                ),
                GraphEdge(
                    source_node="emb",
                    source_port="embeddings",
                    target_node="ret",
                    target_port="embeddings",
                ),
                GraphEdge(
                    source_node="ret",
                    source_port="context",
                    target_node="loop",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="q", source_port="query", target_node="loop", target_port="query"
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="final_query",
                    target_node="a",
                    target_port="query",
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="final_context",
                    target_node="ret",
                    target_port="embeddings",
                )
                if False
                else GraphEdge(
                    source_node="loop",
                    source_port="final_query",
                    target_node="a",
                    target_port="query",
                ),
            ],
        )
        # Cleaner valid port wiring for hidden subcycle test:
        graph.edges = [
            GraphEdge(source_node="q", source_port="query", target_node="a", target_port="query"),
            GraphEdge(source_node="a", source_port="query", target_node="b", target_port="query"),
            GraphEdge(source_node="b", source_port="query", target_node="a", target_port="query"),
            GraphEdge(
                source_node="b", source_port="query", target_node="emb", target_port="query"
            ),
            GraphEdge(
                source_node="emb",
                source_port="embeddings",
                target_node="ret",
                target_port="embeddings",
            ),
            GraphEdge(
                source_node="ret", source_port="context", target_node="loop", target_port="context"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="loop", target_port="query"
            ),
            GraphEdge(
                source_node="loop",
                source_port="final_query",
                target_node="out",
                target_port="answer",
            )
            if False
            else GraphEdge(
                source_node="loop",
                source_port="final_context",
                target_node="prompt",
                target_port="context",
            ),
        ]
        graph.nodes.extend(
            [GraphNode(id="prompt", type="stub_prompt"), GraphNode(id="llm", type="stub_llm")]
        )
        graph.edges.extend(
            [
                GraphEdge(
                    source_node="q", source_port="query", target_node="prompt", target_port="query"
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
            ]
        )

        with pytest.raises(GraphValidationError, match="unguarded cycle"):
            validate_graph(graph, reg)

    def test_loop_missing_required_context_or_entry_or_exit_rejected(self):
        reg = _branch_test_registry()
        missing_ctx = GraphDefinition(
            id="g-no-ctx",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="loop", type="loop_node"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="loop", target_port="query"
                )
            ],
        )
        with pytest.raises(GraphValidationError, match="context"):
            validate_graph(missing_ctx, reg)

        no_exit = GraphDefinition(
            id="g-no-exit",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="emb", type="mock_emb"),
                GraphNode(id="ret", type="mock_ret"),
                GraphNode(id="loop", type="loop_node"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="emb", target_port="query"
                ),
                GraphEdge(
                    source_node="emb",
                    source_port="embeddings",
                    target_node="ret",
                    target_port="embeddings",
                ),
                GraphEdge(
                    source_node="ret",
                    source_port="context",
                    target_node="loop",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="q", source_port="query", target_node="loop", target_port="query"
                ),
            ],
        )
        with pytest.raises(GraphValidationError, match="exit edge"):
            validate_graph(no_exit, reg)

    def test_agentic_rag_template_passes_validation(self):
        reg = _branch_test_registry()
        assert "agentic_rag" in ALL_TEMPLATES
        validate_graph(ALL_TEMPLATES["agentic_rag"]["graph"], reg)


class TestRouterAndLoopExecution:
    def test_router_branching_skips_dormant_branch_and_merges_active(self):
        reg = _branch_test_registry()
        graph = GraphDefinition(
            id="g-router",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="emb", type="mock_emb"),
                GraphNode(id="ret", type="mock_ret"),
                GraphNode(
                    id="router",
                    type="router_node",
                    config={"rule": "min_context_count", "min_context_count": 1},
                ),
                GraphNode(id="bp", type="branch_primary"),
                GraphNode(id="bf", type="branch_fallback"),
                GraphNode(id="out", type="output"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="emb", target_port="query"
                ),
                GraphEdge(
                    source_node="emb",
                    source_port="embeddings",
                    target_node="ret",
                    target_port="embeddings",
                ),
                GraphEdge(
                    source_node="q", source_port="query", target_node="router", target_port="query"
                ),
                GraphEdge(
                    source_node="ret",
                    source_port="context",
                    target_node="router",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="router",
                    source_port="primary_context",
                    target_node="bp",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="router",
                    source_port="fallback_context",
                    target_node="bf",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="bp", source_port="answer", target_node="out", target_port="answer"
                ),
                GraphEdge(
                    source_node="bf", source_port="answer", target_node="out", target_port="answer"
                ),
            ],
        )

        # 1. Query with "expanded" produces 2 chunks -> primary executes, fallback skipped!
        store = RunStore(":memory:")
        events_a: list[RunEvent] = []
        res_a = Executor(graph, reg, store).compile_and_run(
            {"query": "expanded query"}, run_id="r-router-a", emit=events_a.append
        )
        assert res_a["out__answer"] == "branch_primary:2"
        rows_a = {r["node_id"]: r for r in store.get_node_runs("r-router-a")}
        assert json.loads(rows_a["bf"]["outputs"]).get(CONTROL_SKIPPED_KEY) is True
        assert any(
            ev.node_id == "bf" and isinstance(ev.data, dict) and ev.data.get("skipped")
            for ev in events_a
        )

        # 2. Query without "expanded" produces 0 chunks -> fallback executes, primary skipped!
        res_b = Executor(graph, reg, store).compile_and_run(
            {"query": "plain query"}, run_id="r-router-b"
        )
        assert res_b["out__answer"] == "branch_fallback:0"
        rows_b = {r["node_id"]: r for r in store.get_node_runs("r-router-b")}
        assert json.loads(rows_b["bp"]["outputs"]).get(CONTROL_SKIPPED_KEY) is True
        store.close()

    def test_agentic_rag_loop_rewrites_reembeds_preserves_cache_and_bounds_iterations(self):
        reg = _branch_test_registry()
        graph = GraphDefinition(
            id="g-agentic",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="emb", type="mock_emb"),
                GraphNode(id="ret", type="mock_ret"),
                GraphNode(
                    id="loop",
                    type="loop_node",
                    config={"max_iterations": 3, "min_context_count": 2},
                ),
                GraphNode(id="qt", type="mock_qt"),
                GraphNode(id="prompt", type="stub_prompt"),
                GraphNode(id="llm", type="stub_llm"),
                GraphNode(id="out", type="output"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="emb", target_port="query"
                ),
                GraphEdge(
                    source_node="q", source_port="query", target_node="loop", target_port="query"
                ),
                GraphEdge(
                    source_node="emb",
                    source_port="embeddings",
                    target_node="ret",
                    target_port="embeddings",
                ),
                GraphEdge(
                    source_node="ret",
                    source_port="context",
                    target_node="loop",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="retry_query",
                    target_node="qt",
                    target_port="query",
                ),
                GraphEdge(
                    source_node="qt", source_port="query", target_node="emb", target_port="query"
                ),
                GraphEdge(
                    source_node="qt", source_port="query", target_node="loop", target_port="query"
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="final_context",
                    target_node="prompt",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="final_query",
                    target_node="prompt",
                    target_port="query",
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

        store = RunStore(":memory:")
        shared_cache: dict[str, dict[str, Any]] = {}
        shared_timings: dict[str, float] = {}

        # Run 1: Pass 1 ("weak") -> 0 chunks -> retry -> mock_qt -> Pass 2 gets 2 chunks -> done
        res1 = Executor(
            graph, reg, store, cache=shared_cache, cache_timings=shared_timings
        ).compile_and_run({"query": "weak"}, run_id="r-loop-1")

        # Prompt must have received final_query ("expanded:weak"), NOT original "weak"
        rows1 = store.get_node_runs("r-loop-1")
        prompt_row = next(r for r in rows1 if r["node_id"] == "prompt")
        assert json.loads(prompt_row["inputs"])["query"] == "expanded:weak"
        assert "c-good-1" in res1["out__answer"] or "exact grounded hit" in str(res1)

        emb_rows1 = [r for r in rows1 if r["node_id"] == "emb"]
        loop_rows1 = [r for r in rows1 if r["node_id"] == "loop"]
        assert [r["iteration"] for r in emb_rows1] == [1, 2]
        assert [r["iteration"] for r in loop_rows1] == [1, 2]
        assert emb_rows1[0]["cache_key"] != emb_rows1[1]["cache_key"]

        # Run 2: Reuses iteration-scoped cache on emb/ret while loop_node evaluates fresh
        Executor(
            graph, reg, store, cache=shared_cache, cache_timings=shared_timings
        ).compile_and_run({"query": "weak"}, run_id="r-loop-2")
        rows2 = store.get_node_runs("r-loop-2")
        emb_rows2 = [r for r in rows2 if r["node_id"] == "emb"]
        loop_rows2 = [r for r in rows2 if r["node_id"] == "loop"]
        assert all(r["cache_hit"] == 1 for r in emb_rows2)
        assert all(r["cache_hit"] == 0 for r in loop_rows2)

        # Max-iteration termination when retrieval always empty
        always_empty_graph = graph.model_copy(deep=True)
        for n in always_empty_graph.nodes:
            if n.id == "ret":
                n.config = {"always_empty": True}
            elif n.id == "loop":
                n.config = {"max_iterations": 2, "min_context_count": 2}
        Executor(always_empty_graph, reg, store).compile_and_run(
            {"query": "never"}, run_id="r-max"
        )
        max_loop_rows = [r for r in store.get_node_runs("r-max") if r["node_id"] == "loop"]
        assert [r["iteration"] for r in max_loop_rows] == [1, 2]

        # Pass-1 immediate done skips mock_qt cleanly
        Executor(graph, reg, store).compile_and_run(
            {"query": "expanded right away"}, run_id="r-pass1"
        )
        pass1_rows = {r["node_id"]: r for r in store.get_node_runs("r-pass1")}
        assert json.loads(pass1_rows["qt"]["outputs"]).get(CONTROL_SKIPPED_KEY) is True
        store.close()

    def test_pre_retrieval_query_transform_runs_on_pass1_and_retries_without_skip(self):
        """Pre-retrieval qt (q -> qt -> emb -> ret -> loop --retry--> qt) runs on every query."""
        reg = _branch_test_registry()
        graph = GraphDefinition(
            id="g-always-qt",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="qt", type="mock_qt"),
                GraphNode(id="emb", type="mock_emb"),
                GraphNode(id="ret", type="mock_ret"),
                GraphNode(
                    id="loop",
                    type="loop_node",
                    config={"max_iterations": 3, "min_context_count": 2},
                ),
                GraphNode(id="prompt", type="stub_prompt"),
                GraphNode(id="llm", type="stub_llm"),
                GraphNode(id="out", type="output"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="qt", target_port="query"
                ),
                GraphEdge(
                    source_node="qt", source_port="query", target_node="emb", target_port="query"
                ),
                GraphEdge(
                    source_node="qt", source_port="query", target_node="loop", target_port="query"
                ),
                GraphEdge(
                    source_node="emb",
                    source_port="embeddings",
                    target_node="ret",
                    target_port="embeddings",
                ),
                GraphEdge(
                    source_node="ret",
                    source_port="context",
                    target_node="loop",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="retry_query",
                    target_node="qt",
                    target_port="query",
                ),
                GraphEdge(
                    source_node="loop",
                    source_port="final_context",
                    target_node="prompt",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="q", source_port="query", target_node="prompt", target_port="query"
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
        validate_graph(graph, reg)

        store = RunStore(":memory:")
        events: list[RunEvent] = []
        # Even though mock_qt makes pass-1 retrieval succeed immediately (loop -> done on iter 1),
        # qt MUST execute on pass 1 and MUST NOT emit any skipped record or event.
        Executor(graph, reg, store).compile_and_run(
            {"query": "user question"}, run_id="r-always-qt-done", emit=events.append
        )
        qt_rows = [r for r in store.get_node_runs("r-always-qt-done") if r["node_id"] == "qt"]
        assert len(qt_rows) == 1
        assert json.loads(qt_rows[0]["outputs"]) == {"query": "expanded:user question"}
        assert not any(
            ev.node_id == "qt" and isinstance(ev.data, dict) and ev.data.get("skipped")
            for ev in events
        )
        emb_rows = [r for r in store.get_node_runs("r-always-qt-done") if r["node_id"] == "emb"]
        assert json.loads(emb_rows[0]["inputs"]) == {"query": "expanded:user question"}

        # Retry path: force always_empty so loop retries; qt runs on every iteration, never skipped
        retry_graph = graph.model_copy(deep=True)
        for n in retry_graph.nodes:
            if n.id == "ret":
                n.config = {"always_empty": True}
            elif n.id == "loop":
                n.config = {"max_iterations": 2, "min_context_count": 2}
        retry_events: list[RunEvent] = []
        Executor(retry_graph, reg, store).compile_and_run(
            {"query": "hard query"}, run_id="r-always-qt-retry", emit=retry_events.append
        )
        qt_retry_rows = [
            r for r in store.get_node_runs("r-always-qt-retry") if r["node_id"] == "qt"
        ]
        assert [r["iteration"] for r in qt_retry_rows] == [1, 2]
        assert all(not json.loads(r["outputs"]).get(CONTROL_SKIPPED_KEY) for r in qt_retry_rows)
        assert not any(
            ev.node_id == "qt" and isinstance(ev.data, dict) and ev.data.get("skipped")
            for ev in retry_events
        )
        store.close()

    def test_agentic_rag_template_runs_query_transform_on_every_query(self):
        tpl = ALL_TEMPLATES["agentic_rag"]["graph"]
        qt_incoming = [
            (e.source_node, e.source_port)
            for e in tpl.edges
            if e.target_node == "qt" and e.target_port == "query"
        ]
        emb_incoming = [
            (e.source_node, e.source_port)
            for e in tpl.edges
            if e.target_node == "emb" and e.target_port == "query"
        ]
        assert ("q", "query") in qt_incoming
        assert ("loop", "retry_query") in qt_incoming
        assert emb_incoming == [("qt", "query")]
        prompt_node = next(n for n in tpl.nodes if n.id == "prompt")
        assert "{context}" in prompt_node.config.get("system_prompt", "")
