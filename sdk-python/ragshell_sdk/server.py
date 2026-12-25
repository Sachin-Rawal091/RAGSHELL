"""Zero-dependency HTTP/1.1 streaming worker server for Ragshell SDK nodes.

Implements:
- ThreadingHTTPServer (so POST /cancel runs concurrently during POST /run)
- HTTP/1.1 chunked NDJSON streaming for live progress/token/output/error events
- Host loopback validation (403) + constant-time Bearer RAGSHELL_WORKER_TOKEN (401)
- Sync, generator, and async def worker functions on a background event-loop thread
- Atomic --port 0 binding with flushed RAGSHELL_WORKER_READY JSON handshake
"""

from __future__ import annotations

import argparse
import asyncio
import hmac
import inspect
import json
import os
import queue
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from ragshell_sdk.decorator import NodeContext, NodeSpec, build_manifest

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "[::1]"})
MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024  # 16 MiB cap against OOM from oversized requests
DEFAULT_REQUEST_TIMEOUT_SECONDS = 30.0


def _extract_host(raw_host: str | None) -> str:
    val = (raw_host or "").strip().lower()
    if not val:
        return ""
    if val.startswith("["):
        end = val.find("]")
        if end == -1:
            return val
        rest = val[end + 1 :]
        if rest and not (rest.startswith(":") and rest[1:].isdigit()):
            return val
        return val[: end + 1]
    if ":" in val:
        return val.rsplit(":", 1)[0]
    return val


class _AsyncLoopThread:
    """Dedicated background event loop thread for running async worker coroutines."""

    def __init__(self) -> None:
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._ready = threading.Event()
        self._lock = threading.Lock()

    def ensure_loop(self) -> asyncio.AbstractEventLoop:
        with self._lock:
            if self._loop is None:
                self._thread = threading.Thread(target=self._run, daemon=True)
                self._thread.start()
                self._ready.wait(timeout=5.0)
            assert self._loop is not None
            return self._loop

    def _run(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._loop = loop
        self._ready.set()
        try:
            loop.run_forever()
        finally:
            pending = asyncio.all_tasks(loop)
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            loop.close()

    def stop(self) -> None:
        with self._lock:
            loop = self._loop
            thread = self._thread
            self._loop = None
            self._thread = None
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(loop.stop)
        if thread is not None and thread.is_alive():
            thread.join(timeout=2.0)


def _invoke_callable_with_events(
    spec: NodeSpec,
    inputs: dict[str, Any],
    config: dict[str, Any],
    ctx: NodeContext,
    event_queue: queue.Queue[dict[str, Any]],
    loop_holder: _AsyncLoopThread,
    *,
    cleanup_cb: Callable[[], None] | None = None,
    future_holder: dict[str, Any] | None = None,
) -> None:
    fn = spec.fn
    sig = inspect.signature(fn)
    merged_cfg = dict(spec.default_config)
    merged_cfg.update(config or {})
    declared_inputs = {
        p["name"]
        for p in (spec.manifest.get("inputs") or [])
        if isinstance(p, dict) and p.get("name")
    }

    args: list[Any] = []
    kwargs: dict[str, Any] = {}

    if spec.uses_inputs_dict:
        filtered_inputs = {
            k: v for k, v in (inputs or {}).items() if not declared_inputs or k in declared_inputs
        }
        values_by_name = {"inputs": filtered_inputs, "config": merged_cfg, "ctx": ctx}
        for name, param in sig.parameters.items():
            if param.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
                continue
            if name in values_by_name:
                val = values_by_name[name]
            elif name in filtered_inputs:
                val = filtered_inputs[name]
            elif name in merged_cfg:
                val = merged_cfg[name]
            else:
                continue
            if param.kind == inspect.Parameter.POSITIONAL_ONLY:
                args.append(val)
            else:
                kwargs[name] = val
    else:
        for name, param in sig.parameters.items():
            if param.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
                continue
            if name == "ctx":
                val = ctx
            elif name == "config":
                val = merged_cfg
            elif name in inputs and (not declared_inputs or name in declared_inputs):
                val = inputs[name]
            elif name in merged_cfg:
                val = merged_cfg[name]
            else:
                continue
            if param.kind == inspect.Parameter.POSITIONAL_ONLY:
                args.append(val)
            else:
                kwargs[name] = val

    out_ports = spec.manifest.get("outputs") or []
    default_out_key = out_ports[0]["name"] if out_ports else "answer"

    def _normalize_output(raw: Any) -> dict[str, Any]:
        if isinstance(raw, dict):
            return raw
        if raw is None:
            return {}
        return {default_out_key: raw}

    try:
        if inspect.isasyncgenfunction(fn):

            async def _drain_async_gen() -> dict[str, Any]:
                last_dict: dict[str, Any] | None = None
                tokens: list[str] = []
                async for item in fn(*args, **kwargs):
                    if ctx.is_cancelled():
                        break
                    if isinstance(item, dict):
                        last_dict = item
                    else:
                        tok = str(item)
                        tokens.append(tok)
                        ctx.token(tok)
                if last_dict is not None:
                    return last_dict
                return {default_out_key: "".join(tokens)}

            fut = asyncio.run_coroutine_threadsafe(_drain_async_gen(), loop_holder.ensure_loop())
            if future_holder is not None:
                future_holder["future"] = fut
            result = fut.result()
            event_queue.put({"type": "output", "data": result})
        elif inspect.iscoroutinefunction(fn):
            fut = asyncio.run_coroutine_threadsafe(fn(*args, **kwargs), loop_holder.ensure_loop())
            if future_holder is not None:
                future_holder["future"] = fut
            result = fut.result()
            event_queue.put({"type": "output", "data": _normalize_output(result)})
        elif inspect.isgeneratorfunction(fn):
            last_dict = None
            tokens = []
            for item in fn(*args, **kwargs):
                if ctx.is_cancelled():
                    break
                if isinstance(item, dict):
                    last_dict = item
                else:
                    tok = str(item)
                    tokens.append(tok)
                    ctx.token(tok)
            result = last_dict if last_dict is not None else {default_out_key: "".join(tokens)}
            event_queue.put({"type": "output", "data": result})
        else:
            result = fn(*args, **kwargs)
            event_queue.put({"type": "output", "data": _normalize_output(result)})
    except Exception as exc:
        event_queue.put({"type": "error", "data": str(exc)})
    finally:
        if cleanup_cb is not None:
            cleanup_cb()
        try:
            event_queue.put({"type": "_eof"}, timeout=1.0)
        except queue.Full:
            pass


class _LoopbackThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        RequestHandlerClass: type[BaseHTTPRequestHandler],
        *,
        loop_holder: _AsyncLoopThread,
    ) -> None:
        self._loop_holder = loop_holder
        super().__init__(server_address, RequestHandlerClass)

    def server_close(self) -> None:
        try:
            self._loop_holder.stop()
        finally:
            super().server_close()


def create_worker_server(
    target: Callable[..., Any],
    *,
    host: str = "127.0.0.1",
    port: int = 0,
    auth_token: str | None = None,
    allow_insecure_no_auth: bool = False,
    max_body_bytes: int = MAX_REQUEST_BODY_BYTES,
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT_SECONDS,
) -> ThreadingHTTPServer:
    """Create a configured :class:`ThreadingHTTPServer` serving *target*."""
    spec: NodeSpec | None = getattr(target, "__ragshell_node__", None)
    if spec is None:
        spec = build_manifest(target)

    expected_token = (
        auth_token if auth_token is not None else os.environ.get("RAGSHELL_WORKER_TOKEN", "")
    )
    if not expected_token and not allow_insecure_no_auth:
        raise ValueError(
            "Worker server requires a non-empty auth token "
            "(set RAGSHELL_WORKER_TOKEN or pass auth_token=..., "
            "or explicitly set allow_insecure_no_auth=True for isolated local tests)."
        )
    active_cancels: dict[str, dict[str, tuple[threading.Event, dict[str, Any]]]] = {}
    cancel_lock = threading.Lock()
    run_semaphore = threading.Semaphore(16)
    loop_holder = _AsyncLoopThread()

    class _WorkerHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = request_timeout

        def _send_json(self, code: int, payload: Any) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.close_connection = True
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()

        def _authorize(self) -> bool:
            req_host = _extract_host(self.headers.get("Host"))
            if not req_host or req_host not in _LOOPBACK_HOSTS:
                self._send_json(403, {"detail": f"Disallowed Host header: {req_host!r}"})
                return False

            if expected_token:
                auth = self.headers.get("Authorization") or ""
                if not auth.startswith("Bearer "):
                    self._send_json(401, {"detail": "Missing Bearer token"})
                    return False
                supplied = auth[7:].strip()
                if not hmac.compare_digest(supplied, expected_token):
                    self._send_json(401, {"detail": "Invalid worker token"})
                    return False
            return True

        def do_GET(self) -> None:
            if not self._authorize():
                return
            if self.path == "/health":
                with cancel_lock:
                    active_count = sum(len(per_run) for per_run in active_cancels.values())
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "pid": os.getpid(),
                        "node_id": spec.manifest["id"],
                        "code_hash": spec.code_hash,
                        "active_runs": active_count,
                    },
                )
            elif self.path == "/manifest":
                self._send_json(200, spec.manifest)
            else:
                self._send_json(404, {"detail": "Not found"})

        def do_POST(self) -> None:
            if not self._authorize():
                return
            if self.headers.get("Transfer-Encoding"):
                self._send_json(411, {"detail": "Transfer-Encoding is not supported"})
                return

            raw_len = self.headers.get("Content-Length")
            try:
                length = int(raw_len) if raw_len else 0
                if length < 0:
                    raise ValueError("negative")
            except ValueError:
                self._send_json(400, {"detail": "Invalid Content-Length header"})
                return
            if length > max_body_bytes:
                self._send_json(
                    413,
                    {"detail": f"Request body exceeds limit of {max_body_bytes} bytes"},
                )
                return
            raw_body = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw_body.decode("utf-8")) if raw_body else {}
            except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
                self._send_json(400, {"detail": "Invalid JSON body"})
                return
            if not isinstance(body, dict):
                self._send_json(400, {"detail": "JSON body must be an object"})
                return

            if self.path == "/cancel":
                run_id = body.get("run_id")
                cancelled = 0
                with cancel_lock:
                    if run_id is not None and str(run_id).strip():
                        target_map = active_cancels.get(str(run_id).strip()) or {}
                        for ev, _fholder in target_map.values():
                            ev.set()
                            cancelled += 1
                    else:
                        self._send_json(400, {"detail": "run_id is required"})
                        return
                self._send_json(200, {"status": "cancelled", "count": cancelled})
                return

            if self.path != "/run":
                self._send_json(404, {"detail": "Not found"})
                return

            if not run_semaphore.acquire(blocking=False):
                self._send_json(429, {"detail": "Worker concurrency limit reached"})
                return

            run_id = str(body.get("run_id") or uuid.uuid4().hex)
            req_token = uuid.uuid4().hex
            node_id = str(body.get("node_id") or spec.manifest["id"])
            inputs = body.get("inputs") if isinstance(body.get("inputs"), dict) else {}
            config = body.get("config") if isinstance(body.get("config"), dict) else {}
            accept = (self.headers.get("Accept") or "").lower()
            wants_stream = "application/x-ndjson" in accept or bool(body.get("stream", False))

            cancel_ev = threading.Event()
            future_holder: dict[str, Any] = {}
            with cancel_lock:
                active_cancels.setdefault(run_id, {})[req_token] = (cancel_ev, future_holder)

            def _cleanup_entry() -> None:
                with cancel_lock:
                    per_run = active_cancels.get(run_id)
                    if per_run is not None:
                        per_run.pop(req_token, None)
                        if not per_run:
                            active_cancels.pop(run_id, None)

            ev_queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1024)
            ctx = NodeContext(
                run_id=run_id,
                node_id=node_id,
                cancel_event=cancel_ev,
                event_queue=ev_queue,
            )

            worker_thread = threading.Thread(
                target=_invoke_callable_with_events,
                args=(spec, inputs, config, ctx, ev_queue, loop_holder),
                kwargs={"cleanup_cb": _cleanup_entry, "future_holder": future_holder},
                daemon=True,
            )
            worker_thread.start()

            try:
                if wants_stream:
                    self.close_connection = True
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Connection", "close")
                    self.end_headers()

                    while True:
                        ev = ev_queue.get()
                        if ev.get("type") == "_eof":
                            break
                        line = (json.dumps(ev, default=str) + "\n").encode("utf-8")
                        chunk_header = f"{len(line):x}\r\n".encode("ascii")
                        self.wfile.write(chunk_header + line + b"\r\n")
                        self.wfile.flush()

                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                else:
                    final_output: dict[str, Any] = {}
                    err_msg: str | None = None
                    while True:
                        ev = ev_queue.get()
                        kind = ev.get("type")
                        if kind == "_eof":
                            break
                        if kind == "output" and isinstance(ev.get("data"), dict):
                            final_output = ev["data"]
                        elif kind == "error":
                            err_msg = str(ev.get("data") or "Worker error")
                    if err_msg is not None:
                        self._send_json(500, {"error": err_msg})
                    else:
                        self._send_json(200, final_output)
            except (BrokenPipeError, ConnectionResetError, OSError):
                cancel_ev.set()
                fut = future_holder.get("future")
                if fut is not None and hasattr(fut, "cancel"):
                    fut.cancel()
            finally:
                run_semaphore.release()

        def log_message(self, format: str, *args: Any) -> None:
            # Never pollute stdout with HTTP access logs; keep stderr minimal.
            pass

    return _LoopbackThreadingHTTPServer((host, port), _WorkerHandler, loop_holder=loop_holder)


def serve_node(
    target: Callable[..., Any],
    *,
    host: str = "127.0.0.1",
    port: int | None = None,
    auth_token: str | None = None,
) -> None:
    """Bind an HTTP/1.1 loopback port, print RAGSHELL_WORKER_READY, and serve forever."""
    resolved_port = port
    if resolved_port is None:
        parser = argparse.ArgumentParser(add_help=False)
        parser.add_argument("--port", type=int, default=None)
        known, _ = parser.parse_known_args(sys.argv[1:])
        if known.port is not None:
            resolved_port = known.port
        else:
            env_port = os.environ.get("RAGSHELL_WORKER_PORT", "0").strip()
            resolved_port = int(env_port) if env_port else 0

    server = create_worker_server(target, host=host, port=resolved_port, auth_token=auth_token)
    bound_port = server.server_address[1]
    ready_payload = json.dumps({"port": bound_port, "pid": os.getpid()})
    print(f"RAGSHELL_WORKER_READY {ready_payload}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
