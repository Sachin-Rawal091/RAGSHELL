"""Tests for Phase 4 Milestones 2a & 2b: Python SDK, Streaming Workers & Real-Repo Wrapping."""

from __future__ import annotations

import asyncio
import dataclasses
import json
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from engine.graph import GraphDefinition, GraphEdge, GraphNode
from engine.registry import NodeRegistry
from engine.server import create_app
from engine.store import RunStore
from engine.worker import WorkerManager
from nodes import register_core_nodes, register_stub_nodes

SDK_ROOT = Path(__file__).resolve().parent.parent / "sdk-python"
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from ragshell_sdk import PortSpec, create_worker_server, node  # noqa: E402


class TestSDKDecoratorAndServer:
    def test_decorator_schema_without_pydantic_and_default_uncacheable(self):
        @dataclasses.dataclass
        class MyCfg:
            top_k: int = 5
            threshold: float = 0.25

        @node(
            id="dataclass_rag",
            inputs=[PortSpec(name="query", type="Query")],
            outputs=[PortSpec(name="answer", type="Answer")],
            config_model=MyCfg,
        )
        def my_rag(inputs: dict[str, Any], config: dict[str, Any], ctx: Any) -> dict[str, Any]:
            return {"answer": str(inputs.get("query", ""))}

        spec = my_rag.__ragshell_node__
        assert spec.manifest["id"] == "dataclass_rag"
        assert spec.manifest["category"] == "wrapper"
        assert spec.manifest["cacheable"] is False
        assert len(spec.code_hash) == 16
        assert spec.manifest["config_schema"]["properties"]["top_k"]["default"] == 5

        @node(id="sig_only")
        def simple_rag(query: str, limit: int = 3) -> str:
            return f"{query}:{limit}"

        sig_spec = simple_rag.__ragshell_node__
        assert sig_spec.manifest["config_schema"]["properties"]["limit"]["default"] == 3
        assert sig_spec.manifest["cacheable"] is False

    @pytest.mark.asyncio
    async def test_sdk_server_security_async_ndjson_and_concurrent_cancel(self):
        started_ev = threading.Event()
        observed_cancelled = threading.Event()

        @node(
            id="async_streamer",
            inputs=[PortSpec(name="query", type="Query")],
            outputs=[PortSpec(name="answer", type="Answer")],
        )
        async def async_streamer(
            inputs: dict[str, Any], config: dict[str, Any], ctx: Any
        ) -> dict[str, Any]:
            q = str(inputs.get("query", ""))
            ctx.progress("embedding external query")
            await asyncio.sleep(0.01)
            ctx.token("part1 ")
            if config.get("slow"):
                started_ev.set()
                for _ in range(40):
                    if ctx.is_cancelled():
                        observed_cancelled.set()
                        return {"answer": "cancelled"}
                    await asyncio.sleep(0.05)
            ctx.token("part2")
            return {"answer": f"part1 part2 [{q}]"}

        srv = create_worker_server(async_streamer, port=0, auth_token="worker-secret-123")
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        base_url = f"http://127.0.0.1:{port}"

        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                # 1. Host header & bearer auth enforcement
                assert (await client.get(f"{base_url}/health")).status_code == 401
                assert (
                    await client.get(
                        f"{base_url}/health",
                        headers={"Authorization": "Bearer wrong-token"},
                    )
                ).status_code == 401
                assert (
                    await client.get(
                        f"{base_url}/health",
                        headers={"Authorization": "Bearer worker-secret-123", "Host": "evil.com"},
                    )
                ).status_code == 403

                auth = {"Authorization": "Bearer worker-secret-123"}
                h = await client.get(f"{base_url}/health", headers=auth)
                assert h.status_code == 200
                assert h.json()["node_id"] == "async_streamer"

                # 2. Streaming chunked NDJSON from async def
                events: list[dict[str, Any]] = []
                async with client.stream(
                    "POST",
                    f"{base_url}/run",
                    json={"inputs": {"query": "hello"}, "config": {}, "stream": True},
                    headers={**auth, "Accept": "application/x-ndjson"},
                ) as resp:
                    assert resp.status_code == 200
                    assert "ndjson" in resp.headers.get("content-type", "")
                    async for line in resp.aiter_lines():
                        if line.strip():
                            events.append(json.loads(line))

                assert [e["type"] for e in events] == ["progress", "token", "token", "output"]
                assert events[-1]["data"]["answer"] == "part1 part2 [hello]"

                # 3. Concurrent POST /cancel while slow POST /run is streaming
                async def _run_slow():
                    async with client.stream(
                        "POST",
                        f"{base_url}/run",
                        json={
                            "run_id": "slow-run-1",
                            "inputs": {"query": "cancel"},
                            "config": {"slow": True},
                        },
                        headers={**auth, "Accept": "application/x-ndjson"},
                    ) as resp:
                        async for _ in resp.aiter_lines():
                            pass

                run_task = asyncio.create_task(_run_slow())
                for _ in range(40):
                    if started_ev.is_set():
                        break
                    await asyncio.sleep(0.02)
                assert started_ev.is_set()

                cancel_res = await client.post(
                    f"{base_url}/cancel",
                    json={"run_id": "slow-run-1"},
                    headers=auth,
                )
                assert cancel_res.status_code == 200
                await asyncio.wait_for(run_task, timeout=5.0)
                assert observed_cancelled.is_set()
        finally:
            srv.shutdown()
            srv.server_close()


class TestWorkerHandshakeAndRealRepoWrapping:
    @pytest.mark.asyncio
    async def test_worker_manager_ignores_noisy_stdout_and_captures_logs(self, tmp_path: Path):
        script = tmp_path / "noisy_worker.py"
        script.write_text(
            f"""
import sys
sys.path.insert(0, {str(SDK_ROOT)!r})
print("Noisy third-party library import banner on stdout", flush=True)
print("Warning banner on stderr", file=sys.stderr, flush=True)
from ragshell_sdk import PortSpec, node, serve_node

@node(
    id="noisy_external",
    inputs=[PortSpec(name="query", type="Query")],
    outputs=[PortSpec(name="answer", type="Answer")],
)
def noisy_run(inputs, config, ctx):
    ctx.progress("step-1")
    ctx.token("ok ")
    return {{"answer": "ok " + inputs.get("query", "")}}

if __name__ == "__main__":
    serve_node(noisy_run)
""",
            encoding="utf-8",
        )
        wm = WorkerManager()
        events: list[Any] = []
        try:
            inst = await wm.start_worker("noisy-1", [sys.executable, str(script), "--port", "0"])
            assert inst.port > 0
            out = await wm.call_worker(
                "noisy-1",
                inputs={"query": "world"},
                config={},
                emit=events.append,
            )
            assert out["answer"] == "ok world"
            assert any(ev.type.value == "progress" for ev in events)
            assert any(ev.type.value == "token" for ev in events)
            logs = wm.get_logs("noisy-1")
            assert any("Noisy third-party library" in line for line in logs)
        finally:
            wm.stop_all()
        assert inst.process.poll() is not None

    def test_real_external_repo_isolated_venv_wrap_lazy_start_and_compare(self, tmp_path: Path):
        # 1. Create a genuine standalone external Python RAG repository with its own venv
        ext_repo = tmp_path / "custom_bm25_repo"
        ext_repo.mkdir()
        (ext_repo / "corpus.py").write_text(
            """
DOCS = [
    {
        "chunk_id": "ext-1",
        "asset_id": "readme.md",
        "text": "Ragshell runs isolated venv pipelines safely.",
    },
    {
        "chunk_id": "ext-2",
        "asset_id": "arch.md",
        "text": "Compare mode measures uncached and cached timing.",
    },
    {
        "chunk_id": "ext-3",
        "asset_id": "sec.md",
        "text": "Loopback bearer tokens prevent local SSRF.",
    },
]
""",
            encoding="utf-8",
        )
        (ext_repo / "ragshell_node.py").write_text(
            """
import os
from corpus import DOCS
from ragshell_sdk import PortSpec, node, serve_node

@node(
    id="external_repo_rag",
    category="wrapper",
    inputs=[PortSpec(name="query", type="Query", required=True)],
    outputs=[
        PortSpec(name="context", type="Context", required=False),
        PortSpec(name="answer", type="Answer", required=False),
    ],
    cacheable=False,
)
def run_repo_rag(inputs: dict, config: dict, ctx) -> dict:
    q = str(inputs.get("query", "")).lower()
    top_k = int(config.get("top_k", 1))
    ctx.progress(f"Searching external corpus top_k={top_k}")
    secret_tag = "ok" if os.environ.get("EXT_SECRET") == "top-secret-42" else "missing"
    ranked = sorted(
        DOCS,
        key=lambda d: sum(w in d["text"].lower() for w in q.split()),
        reverse=True,
    )[:top_k]
    ctx.token(f"[{secret_tag}] ")
    ans = f"[{secret_tag}] " + " | ".join(d["chunk_id"] for d in ranked)
    return {"context": ranked, "answer": ans}

if __name__ == "__main__":
    serve_node(run_repo_rag)
""",
            encoding="utf-8",
        )

        # Provision an isolated venv inside ext_repo WITHOUT ragshell-sdk installed yet
        venv_dir = ext_repo / ".venv"
        uv_bin = shutil.which("uv")
        if uv_bin:
            subprocess.run([uv_bin, "venv", str(venv_dir)], check=True, timeout=60)
        else:
            subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], check=True, timeout=60)

        venv_py = (
            venv_dir / "Scripts" / "python.exe"
            if sys.platform == "win32"
            else venv_dir / "bin" / "python"
        )
        assert venv_py.is_file()

        db_path = tmp_path / "wraps.db"
        headers = {"Authorization": "Bearer wrap-tok"}
        main_headers = {"Authorization": "Bearer wrap-tok", "X-Ragshell-Main-Secret": "wrap-main"}
        reg = NodeRegistry()
        register_core_nodes(reg)
        register_stub_nodes(reg)

        with TestClient(
            create_app(
                store=RunStore(db_path),
                registry=reg,
                auth_token="wrap-tok",
                main_secret="wrap-main",
            )
        ) as client:
            client.post(
                "/internal/paths/authorize",
                json={"path": str(ext_repo), "kind": "directory"},
                headers=main_headers,
            )
            client.put(
                "/secrets/EXT_SECRET",
                json={"value": "top-secret-42"},
                headers=main_headers,
            )

            # A. Two-step registration: Step 1 returns preview without executing or installing
            preview_res = client.post(
                "/workers/register",
                json={"repo_path": str(ext_repo), "secret_refs": ["EXT_SECRET"]},
                headers=headers,
            )
            assert preview_res.status_code == 200, preview_res.text
            preview = preview_res.json()
            assert preview["approved"] is False
            assert preview["sdk_installed"] is False
            prov_id = preview["worker_id"]

            # Approve without install_sdk consent -> 409 SDK_NOT_INSTALLED
            res_409 = client.post(
                f"/workers/{prov_id}/approve",
                json={},
                headers=main_headers,
            )
            assert res_409.status_code == 409
            assert res_409.json()["code"] == "SDK_NOT_INSTALLED"

            # Approve with explicit install_sdk=True installs wheel, spawns, and registers
            res_ok = client.post(
                f"/workers/{prov_id}/approve",
                json={"install_sdk": True},
                headers=main_headers,
            )
            assert res_ok.status_code == 200, res_ok.text
            reg_data = res_ok.json()
            assert reg_data["worker_id"] == "external_repo_rag"
            assert reg_data["cacheable"] is False

            # B. Scaffold gated cleanly by X-Ragshell-Main-Secret + authorized path
            scaf = client.post(
                "/workers/scaffold",
                json={"repo_path": str(ext_repo), "filename": "extra_node.py"},
                headers=main_headers,
            )
            assert scaf.status_code == 200
            assert (ext_repo / "extra_node.py").is_file()

            # C. Execute graph with wrapped external node across two configs (top_k=1 then top_k=3)
            graph = GraphDefinition(
                id="g-wrapped",
                nodes=[
                    GraphNode(id="q", type="query_input"),
                    GraphNode(id="ext", type="external_repo_rag", config={"top_k": 1}),
                    GraphNode(id="out", type="output"),
                ],
                edges=[
                    GraphEdge(
                        source_node="q",
                        source_port="query",
                        target_node="ext",
                        target_port="query",
                    ),
                    GraphEdge(
                        source_node="ext",
                        source_port="answer",
                        target_node="out",
                        target_port="answer",
                    ),
                ],
            )
            run1 = client.post(
                "/runs",
                json={
                    "graph": graph.model_dump(mode="json"),
                    "inputs": {"query": "isolated venv loopback bearer"},
                    "wait": True,
                },
                headers=headers,
            )
            assert run1.status_code == 200, run1.text
            assert "[ok]" in run1.json()["result"]["out__answer"]

            graph_top3 = graph.model_copy(deep=True)
            graph_top3.nodes[1].config["top_k"] = 3
            run2 = client.post(
                "/runs",
                json={
                    "graph": graph_top3.model_dump(mode="json"),
                    "inputs": {"query": "isolated venv loopback bearer"},
                    "wait": True,
                },
                headers=headers,
            )
            assert run2.status_code == 200, run2.text
            run2_details = client.get(f"/runs/{run2.json()['run_id']}", headers=headers).json()
            # Wrapped node defaulted cacheable=False -> run 2 executed fresh with 3 chunks
            b_nodes = {nr["node_id"]: nr for nr in run2_details["node_runs"]}
            assert b_nodes["ext"]["cache_hit"] == 0
            assert len(json.loads(b_nodes["ext"]["outputs"])["context"]) == 3

            logs_res = client.get("/workers/external_repo_rag/logs", headers=headers)
            assert logs_res.status_code == 200
            assert logs_res.json()["alive"] is True

        # D. Restart app with fresh engine: persisted worker must NOT auto-spawn at boot (P4-D5)!
        reg2 = NodeRegistry()
        register_core_nodes(reg2)
        register_stub_nodes(reg2)
        with TestClient(
            create_app(
                store=RunStore(db_path),
                registry=reg2,
                auth_token="wrap-tok",
                main_secret="wrap-main",
            )
        ) as client2:
            client2.put(
                "/secrets/EXT_SECRET",
                json={"value": "top-secret-42"},
                headers=main_headers,
            )
            listed = client2.get("/workers", headers=headers).json()
            assert len(listed) == 1
            assert listed[0]["worker_id"] == "external_repo_rag"
            assert listed[0]["alive"] is False

            # Lazy-start on first run works!
            run_res = client2.post(
                "/runs",
                json={
                    "graph": graph.model_dump(mode="json"),
                    "inputs": {"query": "isolated"},
                    "wait": True,
                },
                headers=headers,
            )
            assert run_res.status_code == 200, run_res.text
            assert "[ok]" in run_res.json()["result"]["out__answer"]
            listed_after = client2.get("/workers", headers=headers).json()
            assert listed_after[0]["alive"] is True

            # Tamper command_hash in SQLite -> approval gate blocks execution until approved
            client2.app.state.store._conn.execute(
                "UPDATE wrapped_worker SET approved_hash = 'stale' WHERE id = 'external_repo_rag'"
            )
            client2.app.state.store._conn.commit()
            blocked = client2.post(
                "/runs",
                json={
                    "graph": graph.model_dump(mode="json"),
                    "inputs": {"query": "blocked"},
                    "wait": True,
                },
                headers=headers,
            )
            assert blocked.status_code == 400
            assert "approval" in blocked.json()["detail"].lower()

            app_res = client2.post(
                "/workers/external_repo_rag/approve",
                json={},
                headers=main_headers,
            )
            assert app_res.status_code == 200

            unblocked = client2.post(
                "/runs",
                json={
                    "graph": graph.model_dump(mode="json"),
                    "inputs": {"query": "isolated"},
                    "wait": True,
                },
                headers=headers,
            )
            assert unblocked.status_code == 200

            del_res = client2.delete("/workers/external_repo_rag", headers=headers)
            assert del_res.status_code == 200
            assert "external_repo_rag" not in reg2
