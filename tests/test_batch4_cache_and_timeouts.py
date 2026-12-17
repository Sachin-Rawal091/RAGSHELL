"""Batch 4 TDD regression tests: Byte-bounded OrderedDict LRU cache, single-entry cap skip,
LLM/Embedder 300s + idle streaming timeouts, and WorkerManager cancel -> process-tree escalation.
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from engine.events import RunEvent
from engine.registry import NodeRegistry, RunContext
from engine.server import create_app
from engine.store import RunStore
from engine.worker import WorkerManager
from engine.wrapper import (
    MAX_CACHE_BYTES,
    MAX_CACHE_ENTRIES,
    MAX_ENTRY_BYTES,
    BoundedNodeCache,
    make_wrapped_run,
)
from nodes.embedder import LiteLLMEmbedderConfig, litellm_embedder_run
from nodes.llm import LiteLLMConfig, litellm_llm_run


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        proc = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return str(pid) in (proc.stdout or "")
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class TestBatch4BoundedLruCache:
    @pytest.mark.asyncio
    async def test_oversized_entry_is_skipped_without_flushing_existing_cache(self):
        assert MAX_CACHE_ENTRIES == 500
        assert MAX_CACHE_BYTES == 24 * 1024 * 1024
        assert MAX_ENTRY_BYTES == 4 * 1024 * 1024

        app = create_app(store=RunStore(":memory:"), registry=NodeRegistry(), auth_token="t")
        assert isinstance(app.state.node_cache, BoundedNodeCache)

        cache = BoundedNodeCache(max_entries=10, max_bytes=1024, max_entry_bytes=220)
        timings: dict[str, float] = {}
        store = RunStore(":memory:")
        store.create_run("r1", graph_snapshot={})
        events: list[RunEvent] = []

        calls = {"small": 0, "big": 0}

        async def small_node(inputs: dict[str, Any], cfg: dict[str, Any], ctx: RunContext):
            calls["small"] += 1
            return {"answer": f"ok-{inputs.get('q', '')}"}

        async def big_node(inputs: dict[str, Any], cfg: dict[str, Any], ctx: RunContext):
            calls["big"] += 1
            return {"answer": "X" * 400}

        w_small = make_wrapped_run(
            node_type="stub_small",
            run_fn=small_node,
            store=store,
            run_id="r1",
            node_id="n_small",
            config={},
            emit=events.append,
            cache=cache,
            cache_timings=timings,
        )
        w_big = make_wrapped_run(
            node_type="stub_big",
            run_fn=big_node,
            store=store,
            run_id="r1",
            node_id="n_big",
            config={},
            emit=events.append,
            cache=cache,
            cache_timings=timings,
        )

        assert await w_small({"q": "1"}) == {"answer": "ok-1"}
        assert len(cache) == 1

        big_out = await w_big({"q": "1"})
        assert big_out == {"answer": "X" * 400}
        # Oversized (> 220B) entry is NOT cached AND existing small entry survives intact
        assert len(cache) == 1
        assert await w_small({"q": "1"}) == {"answer": "ok-1"}
        assert calls["small"] == 1
        assert calls["big"] == 1
        assert set(timings.keys()).issubset(set(cache.keys()))
        store.close()

    @pytest.mark.asyncio
    async def test_lru_byte_eviction_preserves_recently_hit_entry_under_trace_off(
        self, monkeypatch: pytest.MonkeyPatch
    ):
        monkeypatch.setenv("RAGSHELL_STORE_TRACE_PAYLOADS", "off")
        store = RunStore(":memory:")
        store.create_run("r-lru", graph_snapshot={})
        cache = BoundedNodeCache(max_entries=50, max_bytes=320, max_entry_bytes=200)
        timings: dict[str, float] = {}
        events: list[RunEvent] = []
        run_counts: dict[str, int] = {}

        async def echo_node(inputs: dict[str, Any], cfg: dict[str, Any], ctx: RunContext):
            k = str(inputs.get("k"))
            run_counts[k] = run_counts.get(k, 0) + 1
            return {"answer": k + ("Y" * 115)}

        wrapped = make_wrapped_run(
            node_type="stub_echo",
            run_fn=echo_node,
            store=store,
            run_id="r-lru",
            node_id="echo",
            config={},
            emit=events.append,
            cache=cache,
            cache_timings=timings,
        )

        # Two ~130B entries fit inside 320B cap (~260B)
        await wrapped({"k": "A"})
        await wrapped({"k": "B"})
        assert len(cache) == 2

        # Touch A via cache hit -> B becomes least-recently-used
        await wrapped({"k": "A"})
        assert run_counts["A"] == 1

        # Insert ~130B entry C -> exceeds 320B, must evict B (LRU), keep A and C
        await wrapped({"k": "C"})
        assert len(cache) == 2
        assert cache.total_bytes <= 320
        assert set(timings.keys()).issubset(set(cache.keys()))

        await wrapped({"k": "A"})
        assert run_counts["A"] == 1  # A remained cached
        await wrapped({"k": "B"})
        assert run_counts["B"] == 2  # B was evicted
        store.close()


class TestBatch4TimeoutsAndEscalation:
    @pytest.mark.asyncio
    async def test_llm_and_embedder_300s_defaults_and_idle_timeout(self, monkeypatch):
        assert LiteLLMConfig().timeout_seconds == 300.0
        assert LiteLLMEmbedderConfig().timeout_seconds == 300.0

        class _FakeDelta:
            def __init__(self, content: str) -> None:
                self.content = content

        class _FakeChoice:
            def __init__(self, content: str) -> None:
                self.delta = _FakeDelta(content)

        class _FakeChunk:
            def __init__(self, content: str) -> None:
                self.choices = [_FakeChoice(content)]

        class _StallingStream:
            def __init__(self) -> None:
                self._i = 0
                self.closed = False

            def __aiter__(self):
                return self

            async def __anext__(self):
                self._i += 1
                if self._i == 1:
                    return _FakeChunk("hello ")
                await asyncio.sleep(5.0)
                return _FakeChunk("never")

            async def aclose(self) -> None:
                self.closed = True

        stream = _StallingStream()

        class _FakeLiteLLM:
            async def acompletion(self, **kwargs):
                assert kwargs["timeout"] == 10.0
                return stream

            async def aembedding(self, **kwargs):
                assert kwargs["timeout"] == 0.2
                await asyncio.sleep(5.0)
                return None

        monkeypatch.setattr("nodes.llm._get_litellm", lambda: _FakeLiteLLM())
        monkeypatch.setattr("nodes.embedder._get_litellm", lambda: _FakeLiteLLM())

        ctx = RunContext(run_id="r-t", node_id="n-t", emit=lambda _ev: None)
        with pytest.raises(TimeoutError):
            await litellm_llm_run(
                {"messages": [{"role": "user", "content": "hi"}]},
                {
                    "model": "ollama/llama3.1:8b",
                    "streaming": True,
                    "timeout_seconds": 10.0,
                    "idle_timeout_seconds": 0.2,
                },
                ctx,
            )
        assert stream.closed is True

        with pytest.raises(TimeoutError):
            await litellm_embedder_run(
                {"query": "hi"},
                {"model": "ollama/nomic-embed-text", "timeout_seconds": 0.2},
                ctx,
            )

    @pytest.mark.asyncio
    async def test_worker_timeout_sends_cancel_and_escalates_to_process_tree_kill(
        self, tmp_path: Path
    ):
        child_pid_file = tmp_path / "grandchild.pid"
        cancel_seen_file = tmp_path / "cancel_seen.txt"
        worker_script = tmp_path / "hung_worker.py"
        worker_script.write_text(
            f"""
import json, subprocess, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

port = int(sys.argv[1])
child_pid_file = Path({repr(str(child_pid_file))})
cancel_seen_file = Path({repr(str(cancel_seen_file))})

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{{"status":"ok"}}')
        elif self.path == "/manifest":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({{
                "id": "hung_worker",
                "category": "retriever",
                "inputs": [{{"name": "query", "type": "Query"}}],
                "outputs": [{{"name": "context", "type": "Context"}}],
                "config_schema": {{}}
            }}).encode())
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or "0")
        if length:
            self.rfile.read(length)
        if self.path == "/cancel":
            cancel_seen_file.write_text("seen", encoding="utf-8")
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{{"status":"cancelled"}}')
            return
        if self.path == "/run":
            # Spawn grandchild and ignore cancellation indefinitely
            sub = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
            child_pid_file.write_text(str(sub.pid), encoding="utf-8")
            time.sleep(60)
    def log_message(self, *args):
        pass

ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
""",
            encoding="utf-8",
        )

        wm = WorkerManager()
        try:
            inst = await wm.start_worker(
                "hung-w",
                [sys.executable, str(worker_script), "{port}"],
                allow_legacy_port_placeholder=True,
            )
            parent_pid = inst.process.pid
            with pytest.raises((TimeoutError, asyncio.TimeoutError)):
                await wm.call_worker(
                    "hung-w",
                    inputs={"query": "hang"},
                    timeout=0.4,
                    cancel_grace_seconds=0.3,
                )

            assert cancel_seen_file.exists()
            assert inst.process.poll() is not None
            assert wm.get_worker("hung-w") is None

            # Wait briefly for OS process table flush and ensure both parent & child are gone
            for _ in range(20):
                if not _pid_alive(parent_pid):
                    break
                await asyncio.sleep(0.05)
            assert not _pid_alive(parent_pid)

            if child_pid_file.exists():
                child_pid = int(child_pid_file.read_text(encoding="utf-8").strip())
                for _ in range(20):
                    if not _pid_alive(child_pid):
                        break
                    await asyncio.sleep(0.05)
                assert not _pid_alive(child_pid)
        finally:
            wm.stop_all()
