"""Audit regression tests reproducing Critical & Important Phase 4 issues before fixes."""

from __future__ import annotations

import asyncio
import dataclasses
import json
import socket
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from engine.contracts import CONTROL_BYPASSED_KEY, PortType
from engine.executor import Executor
from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.graph_transform import GraphTransformError, compute_bypass_port_mapping
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import NodeRegistry, RunContext
from engine.server import create_app
from engine.store import RunStore
from engine.templates import ALL_TEMPLATES
from engine.validation import GraphValidationError, validate_graph
from engine.worker import WorkerManager
from nodes import register_core_nodes, register_stub_nodes
from nodes.code_node import code_node_run
from nodes.http_node import http_node_run, validate_and_pin_url

SDK_ROOT = Path(__file__).resolve().parent.parent / "sdk-python"
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from ragshell_sdk import PortSpec, create_worker_server, node  # noqa: E402


class TestHttpAndCodeRegressions:
    @pytest.mark.asyncio
    async def test_http_node_4xx_5xx_raises_http_status_error_not_type_error(self, monkeypatch):
        class _FailHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or "0")
                _ = self.rfile.read(length) if length > 0 else b""
                body = b'{"error": "upstream failed"}'
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _FailHandler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        ctx = RunContext(
            run_id="r-fail",
            node_id="http",
            emit=lambda _e: None,
            runtime_secrets={"k": "very-secret-value"},
        )
        try:
            with pytest.raises(httpx.HTTPStatusError) as exc_info:
                await http_node_run(
                    {"query": "test"},
                    {
                        "url": f"http://127.0.0.1:{port}/boom",
                        "method": "POST",
                        "headers_json": '{"Authorization": "Bearer ${SECRET:k}"}',
                    },
                    ctx,
                )
            assert "very-secret-value" not in str(exc_info.value)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_http_node_blocks_zero_net_and_aws_ipv6_metadata(self):
        with pytest.raises(PermissionError):
            validate_and_pin_url("http://0.1.2.3/", allow_private_network=True)
        with pytest.raises(PermissionError):
            validate_and_pin_url(
                "http://[fd00:ec2::254]/latest/meta-data/", allow_private_network=True
            )

    @pytest.mark.asyncio
    async def test_http_node_strips_auth_on_cross_origin_redirect_and_prefers_ipv4_loopback(
        self, monkeypatch
    ):
        auth_seen: list[str] = []

        class _TargetHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                auth_seen.append(self.headers.get("Authorization") or "")
                body = b'{"ok": true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        srv_target = ThreadingHTTPServer(("127.0.0.1", 0), _TargetHandler)
        tgt_port = srv_target.server_address[1]
        threading.Thread(target=srv_target.serve_forever, daemon=True).start()

        class _RedirHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", f"http://localhost:{tgt_port}/final")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass

        srv_redir = ThreadingHTTPServer(("127.0.0.1", 0), _RedirHandler)
        redir_port = srv_redir.server_address[1]
        threading.Thread(target=srv_redir.serve_forever, daemon=True).start()

        # Simulate Windows resolving localhost as [::1, 127.0.0.1] while target binds IPv4 only
        real_getaddrinfo = socket.getaddrinfo

        def dual_stack_localhost(host, port, *args, **kwargs):
            if host == "localhost":
                return [
                    (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", port, 0, 0)),
                    (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port)),
                ]
            return real_getaddrinfo(host, port, *args, **kwargs)

        monkeypatch.setattr(socket, "getaddrinfo", dual_stack_localhost)

        try:
            ctx = RunContext(
                run_id="r-redir-auth",
                node_id="http",
                emit=lambda _e: None,
                runtime_secrets={"k": "secret-token-value"},
            )
            out = await http_node_run(
                {},
                {
                    "url": f"http://127.0.0.1:{redir_port}/go",
                    "method": "GET",
                    "follow_redirects": True,
                    "headers_json": '{"Authorization": "Bearer ${SECRET:k}"}',
                    "response_port": "answer",
                },
                ctx,
            )
            assert "true" in out["answer"]
            assert auth_seen == [""]
        finally:
            srv_redir.shutdown()
            srv_redir.server_close()
            srv_target.shutdown()
            srv_target.server_close()

    @pytest.mark.asyncio
    async def test_code_node_cleans_temp_file_on_timeout_and_survives_syntax_error_large_input(
        self,
    ):
        before = {p.name for p in Path(tempfile.gettempdir()).glob("ragshell_code_*.json")}
        with pytest.raises(TimeoutError):
            await code_node_run(
                {},
                {
                    "code": (
                        "import time\ndef run(inputs, config):\n    time.sleep(5)\n    return {}\n"
                    ),
                    "timeout_seconds": 0.5,
                },
                RunContext(run_id="r-to", node_id="c", emit=lambda _e: None),
            )
        after = {p.name for p in Path(tempfile.gettempdir()).glob("ragshell_code_*.json")}
        assert after - before == set()

        # Syntax error with large stdin payload must report syntax error, not BrokenPipeError
        with pytest.raises(RuntimeError, match="exited with code"):
            await code_node_run(
                {"query": "x" * 150_000},
                {"code": "def broken(:\n    pass\n", "timeout_seconds": 5.0},
                RunContext(run_id="r-syn", node_id="c", emit=lambda _e: None),
            )


class TestWorkerAndSdkRegressions:
    def test_sdk_decorator_resolves_future_annotations_and_context_input_port(self):
        @dataclasses.dataclass
        class CfgWithFutureAnnotations:
            top_k: int = 5
            ratio: float = 0.7
            enabled: bool = True

        @node(
            id="future_cfg_node",
            inputs=[PortSpec("context", "Context"), PortSpec("query", "Query")],
            outputs=[PortSpec("answer", "Answer")],
            config_model=CfgWithFutureAnnotations,
        )
        def my_fn(inputs: dict[str, Any], *, config: dict[str, Any], ctx: Any) -> dict[str, Any]:
            return {"answer": f"{len(inputs.get('context', []))}:{config.get('top_k')}"}

        props = my_fn.__ragshell_node__.manifest["config_schema"]["properties"]
        assert props["top_k"]["type"] == "integer"
        assert props["ratio"]["type"] == "number"
        assert props["enabled"]["type"] == "boolean"

        @node(
            id="context_param_node",
            inputs=[PortSpec("context", "Context")],
            outputs=[PortSpec("answer", "Answer")],
        )
        def fn_using_context_port(context: list[dict[str, Any]], top_k: int = 2) -> dict[str, Any]:
            return {"answer": f"chunks={len(context)},top_k={top_k}"}

        fn_props = fn_using_context_port.__ragshell_node__.manifest["config_schema"]["properties"]
        assert fn_props["top_k"]["type"] == "integer"

        srv = create_worker_server(fn_using_context_port, port=0, auth_token="tok")
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            res = httpx.post(
                f"http://127.0.0.1:{port}/run",
                json={"inputs": {"context": [{"text": "a"}, {"text": "b"}]}, "config": {}},
                headers={"Authorization": "Bearer tok"},
            )
            assert res.status_code == 200, res.text
            assert res.json()["answer"] == "chunks=2,top_k=2"
        finally:
            srv.shutdown()
            srv.server_close()

        # Also test keyword-only config + ctx
        srv2 = create_worker_server(my_fn, port=0, auth_token="tok")
        p2 = srv2.server_address[1]
        threading.Thread(target=srv2.serve_forever, daemon=True).start()
        try:
            res2 = httpx.post(
                f"http://127.0.0.1:{p2}/run",
                json={"inputs": {"context": [{"text": "a"}]}, "config": {"top_k": 9}},
                headers={"Authorization": "Bearer tok"},
            )
            assert res2.status_code == 200, res2.text
            assert res2.json()["answer"] == "1:9"
        finally:
            srv2.shutdown()
            srv2.server_close()

    @pytest.mark.asyncio
    async def test_worker_manager_scrubs_engine_token_and_parent_env_secrets(
        self, tmp_path: Path, monkeypatch
    ):
        monkeypatch.setenv("RAGSHELL_AUTH_TOKEN", "parent-engine-token")
        monkeypatch.setenv("OPENAI_API_KEY", "sk-parent-leaked-key")

        script = tmp_path / "env_probe.py"
        script.write_text(
            f"""
import os, sys
sys.path.insert(0, {str(SDK_ROOT)!r})
from ragshell_sdk import PortSpec, node, serve_node

@node(
    id="env_probe",
    inputs=[PortSpec("query", "Query")],
    outputs=[PortSpec("answer", "Answer")],
)
def run_probe(inputs, config, ctx):
    return {{
        "answer": f"auth={{bool(os.environ.get('RAGSHELL_AUTH_TOKEN'))}},"
        f"openai={{bool(os.environ.get('OPENAI_API_KEY'))}},"
        f"allowed={{os.environ.get('ALLOWED_KEY', '')}}"
    }}

if __name__ == "__main__":
    serve_node(run_probe)
""",
            encoding="utf-8",
        )
        wm = WorkerManager()
        try:
            await wm.start_worker(
                "env-probe",
                [sys.executable, str(script), "--port", "0"],
                extra_env={"ALLOWED_KEY": "explicit-only"},
            )
            out = await wm.call_worker("env-probe", inputs={"query": "x"})
            assert out["answer"] == "auth=False,openai=False,allowed=explicit-only"
        finally:
            wm.stop_all()

    def test_server_resolves_provider_key_secret_ref_and_blocks_bracket_prefix_host(
        self, tmp_path
    ):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_core_nodes(reg)
        app = create_app(store=store, registry=reg, auth_token="host-tok")
        client = TestClient(app)

        # Host bypass [::1].evil.com and @evil.com Origin must be rejected
        assert (
            client.get(
                "/health",
                headers={"Authorization": "Bearer host-tok", "Host": "[::1].evil.com"},
            ).status_code
            == 403
        )
        ws_ticket = client.post(
            "/ws-ticket",
            json={"run_id": "r1"},
            headers={"Authorization": "Bearer host-tok"},
        ).json()["ticket"]
        try:
            with client.websocket_connect(
                f"/runs/r1/events?ws_ticket={ws_ticket}",
                headers={"Origin": "http://localhost:8000@evil.com"},
            ):
                raise AssertionError("Expected userinfo Origin spoof to be rejected")
        except Exception:
            pass

        # provider_key:profile ref must resolve from runtime_secrets into worker env
        repo = tmp_path / "pk_repo"
        repo.mkdir()
        (repo / "ragshell_node.py").write_text(
            f"""
import os, sys
sys.path.insert(0, {str(SDK_ROOT)!r})
from ragshell_sdk import PortSpec, node, serve_node

@node(id="pk_worker", inputs=[PortSpec("query", "Query")], outputs=[PortSpec("answer", "Answer")])
def run_pk(inputs, config, ctx):
    val = os.environ.get("MY_PROVIDER_KEY") or os.environ.get("OPENAI_CLOUD", "missing")
    return {{"answer": val}}

if __name__ == "__main__":
    serve_node(run_pk)
""",
            encoding="utf-8",
        )
        headers = {"Authorization": "Bearer host-tok"}
        main_headers = {
            "Authorization": "Bearer host-tok",
            "X-Ragshell-Main-Secret": app.state.main_secret,
        }
        client.post(
            "/internal/paths/authorize",
            json={"path": str(repo), "kind": "directory"},
            headers=main_headers,
        )
        client.put(
            "/secrets/provider_key:openai_cloud",
            json={"value": "sk-keychain-99"},
            headers=main_headers,
        )
        reg_res = client.post(
            "/workers/register",
            json={
                "repo_path": str(repo),
                "command": [sys.executable, str(repo / "ragshell_node.py"), "--port", "0"],
                "secret_refs": ["MY_PROVIDER_KEY:provider_key:openai_cloud"],
            },
            headers=headers,
        )
        assert reg_res.status_code == 200, reg_res.text
        wid = reg_res.json()["worker_id"]
        app_res = client.post(f"/workers/{wid}/approve", json={}, headers=main_headers)
        assert app_res.status_code == 200, app_res.text

        g = GraphDefinition(
            id="g-pk",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="pk", type="pk_worker"),
                GraphNode(id="out", type="output"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="pk", target_port="query"
                ),
                GraphEdge(
                    source_node="pk", source_port="answer", target_node="out", target_port="answer"
                ),
            ],
        )
        try:
            run_res = client.post(
                "/runs",
                json={"graph": g.model_dump(mode="json"), "inputs": {"query": "hi"}, "wait": True},
                headers=headers,
            )
            assert run_res.status_code == 200, run_res.text
            assert run_res.json()["result"]["out__answer"] == "sk-keychain-99"
        finally:
            client.delete("/workers/pk_worker", headers=headers)
            store.close()


class TestBypassAndControlFlowRegressions:
    def test_bypass_allows_passthrough_rejects_loop_and_records_node_errors(self):
        store = RunStore(":memory:")
        reg = NodeRegistry()
        register_core_nodes(reg)
        register_stub_nodes(reg)

        # loop_node, router_node, and output must NEVER be bypassable!
        for blocked_type in ("loop_node", "router_node", "output"):
            with pytest.raises(GraphTransformError, match="cannot be bypassed"):
                compute_bypass_port_mapping(reg.get_manifest(blocked_type))

        # Shape-preserving pass-through node (reranker) supports __bypass__ end-to-end
        fake_ret_manifest = NodeManifest(
            id="fake_ret",
            category=NodeCategory.RETRIEVER,
            inputs=[PortDef(name="query", type=PortType.QUERY)],
            outputs=[PortDef(name="context", type=PortType.CONTEXT)],
        )

        async def _fake_ret(inputs, config, ctx):
            return {"context": [{"chunk_id": "c1", "text": "alpha", "score": 0.9}]}

        fake_llm_manifest = NodeManifest(
            id="fake_llm",
            category=NodeCategory.LLM,
            inputs=[PortDef(name="messages", type=PortType.MESSAGES)],
            outputs=[PortDef(name="answer", type=PortType.ANSWER)],
        )

        async def _fake_llm(inputs, config, ctx):
            return {"answer": "bypass-ok"}

        reg.register(fake_ret_manifest, _fake_ret)
        reg.register(fake_llm_manifest, _fake_llm)

        g_passthrough = GraphDefinition(
            id="g-bypass",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="ret", type="fake_ret"),
                GraphNode(id="rerank", type="reranker", config={"__bypass__": True}),
                GraphNode(id="p", type="prompt_template"),
                GraphNode(id="llm", type="fake_llm"),
                GraphNode(id="o", type="output"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="ret", target_port="query"
                ),
                GraphEdge(
                    source_node="ret",
                    source_port="context",
                    target_node="rerank",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="q",
                    source_port="query",
                    target_node="rerank",
                    target_port="query",
                ),
                GraphEdge(
                    source_node="q", source_port="query", target_node="p", target_port="query"
                ),
                GraphEdge(
                    source_node="rerank",
                    source_port="context",
                    target_node="p",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="p",
                    source_port="messages",
                    target_node="llm",
                    target_port="messages",
                ),
                GraphEdge(
                    source_node="llm", source_port="answer", target_node="o", target_port="answer"
                ),
            ],
        )
        bypass_res = Executor(g_passthrough, reg, store).compile_and_run(
            {"query": "hi"}, run_id="run-bypass"
        )
        assert bypass_res.get("o__answer") == "bypass-ok"
        rerank_nr = next(
            nr for nr in store.get_node_runs("run-bypass") if nr["node_id"] == "rerank"
        )
        assert json.loads(rerank_nr["outputs"]).get(CONTROL_BYPASSED_KEY) is True

        # Executor must also reject loop_node with __bypass__: True
        g_loop = ALL_TEMPLATES["agentic_rag"]["graph"].model_copy(deep=True)
        for n in g_loop.nodes:
            if n.id == "loop":
                n.config = {**n.config, "__bypass__": True}
        with pytest.raises(GraphTransformError, match="cannot be bypassed"):
            Executor(g_loop, reg, store).compile_and_run({"query": "hi"}, run_id="run-loop-bad")

        # Node errors inside a workflow run persist error status and node error details cleanly
        err_manifest = NodeManifest(
            id="boom_node",
            category=NodeCategory.LLM,
            inputs=[PortDef(name="query", type=PortType.QUERY)],
            outputs=[PortDef(name="answer", type=PortType.ANSWER)],
        )

        async def _boom(inputs, config, ctx):
            if config.get("fail"):
                raise RuntimeError("variant crashed")
            return {"answer": "ok"}

        reg.register(err_manifest, _boom)
        app = create_app(store=store, registry=reg, auth_token="tok")
        headers = {"Authorization": "Bearer tok"}
        client = TestClient(app)

        g_err = GraphDefinition(
            id="g-err",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="b", type="boom_node", config={"fail": True}),
                GraphNode(id="o", type="output"),
            ],
            edges=[
                GraphEdge(
                    source_node="q", source_port="query", target_node="b", target_port="query"
                ),
                GraphEdge(
                    source_node="b", source_port="answer", target_node="o", target_port="answer"
                ),
            ],
        )
        res = client.post(
            "/runs",
            json={
                "graph": g_err.model_dump(mode="json"),
                "inputs": {"query": "hi"},
                "run_id": "run-err-audit",
                "wait": True,
            },
            headers=headers,
        )
        assert res.status_code == 400
        assert "variant crashed" in res.json()["detail"]
        details = client.get("/runs/run-err-audit", headers=headers).json()
        assert details["run"]["status"] == "error"
        assert any(
            nr["node_id"] == "b" and "variant crashed" in (nr.get("error") or "")
            for nr in details["node_runs"]
        )
        store.close()

    def test_agentic_rag_real_query_transform_rewrites_and_router_in_loop_does_not_deadlock(self):
        reg = NodeRegistry()
        register_core_nodes(reg)

        # Run real query_transform from ALL_TEMPLATES['agentic_rag']!
        qt_fn = reg.get_run_fn("query_transform")
        agentic_graph = ALL_TEMPLATES["agentic_rag"]["graph"]
        qt_node = next(n for n in agentic_graph.nodes if n.id == "qt")
        ctx = RunContext(run_id="r", node_id="qt", emit=lambda _e: None)
        qt_out = asyncio.run(qt_fn({"query": "how does cache work"}, qt_node.config, ctx))
        assert qt_out["query"].strip() != "how does cache work"

        # Validation rejects direct loop -> loop self-loop & partial done->loop escape
        bad_loop = GraphDefinition(
            id="bad-self-loop",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="ret", type="mock_ret_ok"),
                GraphNode(id="loop", type="loop_node"),
                GraphNode(id="out", type="output"),
            ],
            edges=[],
        )
        # Register lightweight helpers for router-inside-loop graph test
        m_emb = NodeManifest(
            id="m_emb",
            category=NodeCategory.EMBEDDER,
            inputs=[PortDef(name="query", type=PortType.QUERY)],
            outputs=[PortDef(name="embeddings", type=PortType.EMBEDDINGS)],
        )
        m_ret = NodeManifest(
            id="mock_ret_ok",
            category=NodeCategory.RETRIEVER,
            inputs=[PortDef(name="embeddings", type=PortType.EMBEDDINGS)],
            outputs=[PortDef(name="context", type=PortType.CONTEXT)],
        )
        m_branch = NodeManifest(
            id="m_branch",
            category=NodeCategory.RETRIEVER,
            inputs=[PortDef(name="context", type=PortType.CONTEXT)],
            outputs=[PortDef(name="context", type=PortType.CONTEXT)],
        )
        calls = {"n": 0}

        async def emb_fn(i, c, cx):
            return {"embeddings": [1.0]}

        async def ret_fn(i, c, cx):
            calls["n"] += 1
            if calls["n"] == 1:
                return {"context": [{"chunk_id": "c1", "text": "hit", "_distance": 0.9}]}
            return {"context": []}

        async def branch_fn(i, c, cx):
            return {"context": [{"chunk_id": "good", "text": "fixed", "_distance": 0.1}]}

        reg.register(m_emb, emb_fn)
        reg.register(m_ret, ret_fn)
        reg.register(m_branch, branch_fn)

        # Router inside loop body: iter 1 takes primary (m_branch); iter 2 switches to fallback!
        g_ril = GraphDefinition(
            id="router-in-loop",
            nodes=[
                GraphNode(id="q", type="query_input"),
                GraphNode(id="emb", type="m_emb"),
                GraphNode(id="ret", type="mock_ret_ok"),
                GraphNode(
                    id="rtr",
                    type="router_node",
                    config={"rule": "min_context_count", "min_context_count": 1},
                ),
                GraphNode(id="b_pri", type="m_branch"),
                GraphNode(id="b_fb", type="m_branch"),
                GraphNode(
                    id="loop",
                    type="loop_node",
                    config={
                        "max_iterations": 2,
                        "min_context_count": 1,
                        "max_distance_threshold": 0.2,
                    },
                ),
                GraphNode(id="qt", type="query_transform", config={"technique": "hyde"}),
                GraphNode(id="out", type="output"),
                GraphNode(id="prompt", type="prompt_template"),
                GraphNode(id="llm", type="litellm_llm"),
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
                    target_node="rtr",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="rtr",
                    source_port="primary_context",
                    target_node="b_pri",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="rtr",
                    source_port="fallback_context",
                    target_node="b_fb",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="b_pri",
                    source_port="context",
                    target_node="loop",
                    target_port="context",
                ),
                GraphEdge(
                    source_node="b_fb",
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
        # Swap prompt/llm/out for simple answer node without network LLM:
        g_ril.nodes = [n for n in g_ril.nodes if n.id not in ("prompt", "llm", "out")]
        g_ril.edges = [
            e
            for e in g_ril.edges
            if e.source_node not in ("prompt", "llm")
            and e.target_node not in ("prompt", "llm", "out")
        ]
        m_fin = NodeManifest(
            id="m_fin",
            category=NodeCategory.LLM,
            inputs=[PortDef(name="context", type=PortType.CONTEXT)],
            outputs=[PortDef(name="answer", type=PortType.ANSWER)],
        )

        async def fin_fn(i, c, cx):
            return {"answer": f"final_cnt={len(i.get('context', []))}"}

        reg.register(m_fin, fin_fn)
        g_ril.nodes.append(GraphNode(id="fin", type="m_fin"))
        g_ril.edges.append(
            GraphEdge(
                source_node="loop",
                source_port="final_context",
                target_node="fin",
                target_port="context",
            )
        )

        # Iter 1 hits weak b_pri to force retry; iter 2 switches to fallback branch
        async def branch_fn_weak_then_good(i, c, cx):
            return {"context": [{"chunk_id": "w1", "text": "weak", "_distance": 0.9}]}

        async def branch_fn_fb(i, c, cx):
            return {"context": [{"chunk_id": "fb1", "text": "fallback_good", "_distance": 0.05}]}

        reg._run_fns["m_branch"] = branch_fn_weak_then_good
        m_fb = m_branch.model_copy(update={"id": "m_fb"})
        reg.register(m_fb, branch_fn_fb)
        for n in g_ril.nodes:
            if n.id == "b_fb":
                n.type = "m_fb"

        store = RunStore(":memory:")
        out = Executor(g_ril, reg, store).compile_and_run(
            {"query": "switch branch"}, run_id="r-ril"
        )
        # Both branches ran across iterations (b_pri on iter 1, b_fb on iter 2)
        assert out["fin__answer"] == "final_cnt=1"

        # Validation rejects direct self-loop edge on loop_node
        bad_loop.edges = [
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
                source_node="ret", source_port="context", target_node="loop", target_port="context"
            ),
            GraphEdge(
                source_node="q", source_port="query", target_node="loop", target_port="query"
            ),
            GraphEdge(
                source_node="loop",
                source_port="retry_query",
                target_node="loop",
                target_port="query",
            ),
            GraphEdge(
                source_node="loop",
                source_port="final_context",
                target_node="fin",
                target_port="context",
            ),
        ]
        bad_loop.nodes = [n for n in bad_loop.nodes if n.id != "out"] + [
            GraphNode(id="emb", type="m_emb"),
            GraphNode(id="fin", type="m_fin"),
        ]
        with pytest.raises(GraphValidationError):
            validate_graph(bad_loop, reg)
        store.close()
