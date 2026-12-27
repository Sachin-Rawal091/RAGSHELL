"""Worker manager — supervises isolated Python worker processes.

Workers communicate via the Node Service Protocol (HTTP/1.1 streaming NDJSON +
Bearer token + loopback-only Host validation).
Hard rule 9: Workers bind to loopback (127.0.0.1) only.
Decision D6: Wrapped repos run as isolated workers in their own venv.
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import secrets
import socket
import subprocess
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import httpx

from engine.events import RunEvent, RunEventType
from engine.logging_config import scrub_log_text
from engine.manifest import NodeManifest
from engine.security import (
    build_sandboxed_child_env,
    get_blocked_engine_ports,
    register_active_worker_port,
    unregister_active_worker_port,
)

_READY_PREFIX = "RAGSHELL_WORKER_READY "
_MAX_WORKER_LINE_CHARS = 16_384
_MAX_WORKER_RESPONSE_BYTES = 16 * 1024 * 1024
_MAX_WORKER_TIMEOUT_SECONDS = 600.0


def get_free_loopback_port() -> int:
    """Find a free ephemeral port on 127.0.0.1."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def terminate_process_tree(process: subprocess.Popen[Any]) -> None:
    """Terminate *process* and all spawned children reliably on Windows & POSIX."""
    if process.poll() is not None:
        return
    try:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                capture_output=True,
                check=False,
                timeout=5,
            )
        else:
            import signal

            try:
                pgid = os.getpgid(process.pid)
                os.killpg(pgid, signal.SIGTERM)
            except Exception:
                process.terminate()
    except Exception:
        pass

    try:
        process.wait(timeout=2.0)
    except subprocess.TimeoutExpired:
        try:
            if sys.platform != "win32":
                import signal

                try:
                    os.killpg(os.getpgid(process.pid), signal.SIGKILL)
                except Exception:
                    process.kill()
            else:
                process.kill()
            process.wait(timeout=2.0)
        except Exception:
            pass


@dataclass
class WorkerInstance:
    """Active worker process instance."""

    worker_id: str
    port: int
    process: subprocess.Popen[Any]
    base_url: str
    token: str = ""
    code_hash: str | None = None
    manifest: NodeManifest | None = None
    logs: deque[str] = field(default_factory=lambda: deque(maxlen=400))


def build_worker_env(
    *,
    worker_token: str,
    port_env: int,
    extra_env: dict[str, str] | None = None,
    env_passthrough: list[str] | None = None,
    allow_proxy_env: bool = False,
) -> dict[str, str]:
    """Build worker process env via shared allowlist stripping host tokens & parent secrets."""
    overrides: dict[str, str] = {
        "PYTHONUNBUFFERED": "1",
        "PYTHONIOENCODING": "utf-8",
        "RAGSHELL_WORKER_TOKEN": worker_token,
        "RAGSHELL_WORKER_PORT": str(port_env),
    }
    return build_sandboxed_child_env(
        extra_env=extra_env,
        allowlist_overrides=overrides,
        allow_proxy_env=allow_proxy_env,
        env_passthrough=env_passthrough,
    )


class WorkerManager:
    """Supervises isolated worker processes implementing the Node Service Protocol."""

    def __init__(self) -> None:
        self._workers: dict[str, WorkerInstance] = {}
        self._locks: dict[str, asyncio.Lock] = {}

    def _lock_for(self, worker_id: str) -> asyncio.Lock:
        lock = self._locks.get(worker_id)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[worker_id] = lock
        return lock

    def get_worker(self, worker_id: str) -> WorkerInstance | None:
        return self._workers.get(worker_id)

    def get_logs(self, worker_id: str) -> list[str]:
        worker = self._workers.get(worker_id)
        if not worker:
            return []
        return list(worker.logs)

    def list_workers(self) -> list[dict[str, Any]]:
        return [
            {
                "worker_id": w.worker_id,
                "port": w.port,
                "base_url": w.base_url,
                "alive": w.process.poll() is None,
                "manifest_id": w.manifest.id if w.manifest else None,
                "code_hash": w.code_hash,
                "log_count": len(w.logs),
            }
            for w in self._workers.values()
        ]

    async def start_worker(
        self,
        worker_id: str,
        command: list[str],
        *,
        cwd: str | Path | None = None,
        extra_env: dict[str, str] | None = None,
        env_passthrough: list[str] | None = None,
        allow_proxy_env: bool = False,
        startup_timeout: float = 15.0,
        token: str | None = None,
        allow_legacy_port_placeholder: bool = False,
    ) -> WorkerInstance:
        """Spawn a worker process, wait for ready handshake & /health, and load /manifest."""
        async with self._lock_for(worker_id):
            return await self._start_worker_locked(
                worker_id,
                command,
                cwd=cwd,
                extra_env=extra_env,
                env_passthrough=env_passthrough,
                allow_proxy_env=allow_proxy_env,
                startup_timeout=startup_timeout,
                token=token,
                allow_legacy_port_placeholder=allow_legacy_port_placeholder,
            )

    async def _start_worker_locked(
        self,
        worker_id: str,
        command: list[str],
        *,
        cwd: str | Path | None = None,
        extra_env: dict[str, str] | None = None,
        env_passthrough: list[str] | None = None,
        allow_proxy_env: bool = False,
        startup_timeout: float = 15.0,
        token: str | None = None,
        allow_legacy_port_placeholder: bool = False,
    ) -> WorkerInstance:
        existing = self._workers.get(worker_id)
        if existing and existing.process.poll() is None:
            return existing
        if existing:
            self._workers.pop(worker_id, None)
            unregister_active_worker_port(existing.port)

        worker_token = token or secrets.token_urlsafe(24)
        secret_values = [worker_token]
        if extra_env:
            secret_values.extend(
                str(v) for v in extra_env.values() if isinstance(v, str) and len(v) >= 4
            )
        uses_port_placeholder = any("{port}" in part for part in command)
        if uses_port_placeholder and not (
            allow_legacy_port_placeholder
            or os.environ.get("RAGSHELL_ALLOW_LEGACY_PORT_PLACEHOLDER") == "1"
        ):
            raise ValueError(
                "Legacy '{port}' placeholder is disabled by default; wrapped workers must "
                "accept '--port 0' and emit RAGSHELL_WORKER_READY."
            )
        allocated_port = get_free_loopback_port() if uses_port_placeholder else 0

        resolved_cmd = [part.replace("{port}", str(allocated_port)) for part in command]

        env = build_worker_env(
            worker_token=worker_token,
            port_env=allocated_port,
            extra_env=extra_env,
            env_passthrough=env_passthrough,
            allow_proxy_env=allow_proxy_env,
        )

        popen_kwargs: dict[str, Any] = {
            "cwd": str(cwd) if cwd else None,
            "env": env,
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
            "bufsize": 1,
        }
        if sys.platform != "win32":
            popen_kwargs["start_new_session"] = True

        proc = subprocess.Popen(resolved_cmd, **popen_kwargs)

        log_buffer: deque[str] = deque(maxlen=400)
        ready_info: dict[str, Any] = {}
        ready_event = threading.Event()
        if uses_port_placeholder:
            ready_info["port"] = allocated_port
            ready_event.set()

        def _drain_stream(stream: Any, label: str) -> None:
            if stream is None:
                return
            try:
                while True:
                    raw_line = stream.readline(_MAX_WORKER_LINE_CHARS + 1)
                    if not raw_line:
                        break
                    line = raw_line.rstrip("\r\n")
                    if len(line) > _MAX_WORKER_LINE_CHARS:
                        line = line[:_MAX_WORKER_LINE_CHARS] + "... [truncated]"
                    if line:
                        log_buffer.append(f"[{label}] {scrub_log_text(line, secret_values)}")
                    if (
                        label == "stdout"
                        and not ready_event.is_set()
                        and line.startswith(_READY_PREFIX)
                    ):
                        payload_raw = line[len(_READY_PREFIX) :].strip()
                        try:
                            parsed = json.loads(payload_raw)
                            if not isinstance(parsed, dict):
                                continue
                            r_port = parsed.get("port")
                            r_pid = parsed.get("pid")
                            if (
                                isinstance(r_port, bool)
                                or not isinstance(r_port, int)
                                or not (1024 <= r_port <= 65535)
                            ):
                                continue
                            if r_port in get_blocked_engine_ports():
                                continue
                            if r_pid is not None and (
                                isinstance(r_pid, bool) or not isinstance(r_pid, int) or r_pid <= 0
                            ):
                                continue
                            ready_info.update(parsed)
                            ready_event.set()
                        except json.JSONDecodeError:
                            pass
            except Exception:
                pass
            finally:
                try:
                    stream.close()
                except Exception:
                    pass

        t_out = threading.Thread(target=_drain_stream, args=(proc.stdout, "stdout"), daemon=True)
        t_err = threading.Thread(target=_drain_stream, args=(proc.stderr, "stderr"), daemon=True)
        t_out.start()
        t_err.start()

        deadline = time.monotonic() + max(0.5, min(float(startup_timeout), 120.0))
        while not ready_event.is_set():
            if proc.poll() is not None:
                t_err.join(timeout=0.5)
                tail = "\n".join(list(log_buffer)[-20:])
                raise RuntimeError(
                    f"Worker '{worker_id}' exited prematurely (code {proc.returncode}): {tail}"
                )
            if time.monotonic() >= deadline:
                terminate_process_tree(proc)
                tail = "\n".join(list(log_buffer)[-20:])
                raise TimeoutError(
                    f"Worker '{worker_id}' timed out waiting for {_READY_PREFIX.strip()}: {tail}"
                )
            await asyncio.sleep(0.05)

        port = int(ready_info["port"])
        base_url = f"http://127.0.0.1:{port}"
        auth_headers = {"Authorization": f"Bearer {worker_token}"}

        instance = WorkerInstance(
            worker_id=worker_id,
            port=port,
            process=proc,
            base_url=base_url,
            token=worker_token,
            logs=log_buffer,
        )

        try:
            async with httpx.AsyncClient(
                timeout=2.0, trust_env=False, follow_redirects=False
            ) as client:
                healthy = False
                health_deadline = time.monotonic() + max(5.0, deadline - time.monotonic())
                while time.monotonic() < health_deadline:
                    if proc.poll() is not None:
                        raise RuntimeError(
                            f"Worker '{worker_id}' terminated (code {proc.returncode}): "
                            + "\n".join(list(log_buffer)[-20:])
                        )
                    try:
                        resp = await client.get(f"{base_url}/health", headers=auth_headers)
                        if resp.status_code == 200:
                            try:
                                hdata = resp.json()
                                if isinstance(hdata, dict) and hdata.get("code_hash"):
                                    instance.code_hash = str(hdata["code_hash"])
                            except Exception:
                                pass
                            healthy = True
                            break
                    except httpx.RequestError:
                        pass
                    await asyncio.sleep(0.05)

                if not healthy:
                    raise TimeoutError(
                        f"Worker '{worker_id}' failed /health on {base_url} within startup window"
                    )

                mf_resp = await client.get(f"{base_url}/manifest", headers=auth_headers)
                mf_resp.raise_for_status()
                if len(mf_resp.content) > 1024 * 1024:
                    raise RuntimeError(f"Worker '{worker_id}' manifest exceeds 1 MiB limit")
                instance.manifest = NodeManifest(**mf_resp.json())
        except Exception:
            terminate_process_tree(proc)
            raise

        register_active_worker_port(port)
        self._workers[worker_id] = instance
        return instance

    async def call_worker(
        self,
        worker_id: str,
        inputs: dict[str, Any],
        config: dict[str, Any] | None = None,
        timeout: float | None = None,
        *,
        cancel_grace_seconds: float = 2.0,
        run_id: str | None = None,
        node_id: str | None = None,
        emit: Callable[[RunEvent], None] | None = None,
    ) -> dict[str, Any]:
        """Invoke POST /run over streaming NDJSON/JSON with cancel + process-tree escalation."""
        worker = self._workers.get(worker_id)
        if not worker or worker.process.poll() is not None:
            raise RuntimeError(f"Worker '{worker_id}' is not running")

        raw_timeout = (
            timeout if timeout is not None else (config or {}).get("timeout_seconds", 120.0)
        )
        try:
            parsed_timeout = float(raw_timeout)
        except (TypeError, ValueError):
            parsed_timeout = 120.0
        if not math.isfinite(parsed_timeout) or parsed_timeout <= 0:
            parsed_timeout = 120.0
        effective_timeout = max(0.1, min(parsed_timeout, _MAX_WORKER_TIMEOUT_SECONDS))
        grace = max(0.1, min(float(cancel_grace_seconds), 30.0))
        headers = {
            "Authorization": f"Bearer {worker.token}",
            "Accept": "application/x-ndjson, application/json",
        }
        payload = {
            "inputs": inputs,
            "config": config or {},
            "run_id": run_id or "",
            "node_id": node_id or worker_id,
            "stream": True,
        }

        async def _execute_call() -> dict[str, Any]:
            http_timeout = httpx.Timeout(effective_timeout, connect=min(5.0, effective_timeout))
            async with httpx.AsyncClient(
                timeout=http_timeout, trust_env=False, follow_redirects=False
            ) as client:
                async with client.stream(
                    "POST",
                    f"{worker.base_url}/run",
                    json=payload,
                    headers=headers,
                ) as resp:
                    resp.raise_for_status()
                    ctype = (resp.headers.get("content-type") or "").lower()
                    if "ndjson" in ctype:
                        final_output: dict[str, Any] = {}
                        total_bytes = 0
                        async for raw_line in resp.aiter_lines():
                            total_bytes += len(raw_line.encode("utf-8", errors="replace"))
                            if total_bytes > _MAX_WORKER_RESPONSE_BYTES:
                                raise RuntimeError(
                                    f"Worker '{worker_id}' stream exceeded response size limit"
                                )
                            line = raw_line.strip()
                            if not line:
                                continue
                            ev = json.loads(line)
                            kind = ev.get("type")
                            if kind == "progress" and emit is not None:
                                emit(
                                    RunEvent(
                                        type=RunEventType.PROGRESS,
                                        node_id=node_id,
                                        data=ev.get("data"),
                                    )
                                )
                            elif kind == "token" and emit is not None:
                                emit(
                                    RunEvent(
                                        type=RunEventType.TOKEN,
                                        node_id=node_id,
                                        data=ev.get("data"),
                                    )
                                )
                            elif kind == "error":
                                raise RuntimeError(str(ev.get("data") or "Worker error"))
                            elif kind == "output" and isinstance(ev.get("data"), dict):
                                final_output = ev["data"]
                        return final_output

                    buf = bytearray()
                    async for chunk in resp.aiter_bytes():
                        buf.extend(chunk)
                        if len(buf) > _MAX_WORKER_RESPONSE_BYTES:
                            raise RuntimeError(
                                f"Worker '{worker_id}' response exceeded size limit"
                            )
                    return json.loads(buf.decode("utf-8"))

        interrupted = False
        timed_out = False
        try:
            return await asyncio.wait_for(_execute_call(), timeout=effective_timeout)
        except asyncio.CancelledError:
            interrupted = True
            raise
        except (asyncio.TimeoutError, TimeoutError, httpx.TimeoutException) as exc:
            interrupted = True
            timed_out = True
            raise TimeoutError(
                f"Worker '{worker_id}' exceeded timeout ({effective_timeout:.1f}s)"
            ) from exc
        finally:
            if interrupted:
                await self._cancel_or_escalate(
                    worker_id,
                    worker,
                    run_id=run_id,
                    grace_seconds=grace,
                    timed_out=timed_out,
                )

    async def _cancel_or_escalate(
        self,
        worker_id: str,
        worker: WorkerInstance,
        *,
        run_id: str | None,
        grace_seconds: float,
        timed_out: bool,
    ) -> None:
        """Send POST /cancel, wait up to grace_seconds, then escalate to process-tree kill."""
        cancel_ack = False
        try:
            cancel_ack = await self.cancel_worker(
                worker_id, run_id=run_id, timeout=min(1.5, grace_seconds)
            )
        except BaseException:
            cancel_ack = False

        if worker.process.poll() is not None:
            if self._workers.get(worker_id) is worker:
                self._workers.pop(worker_id, None)
                unregister_active_worker_port(worker.port)
            return

        if cancel_ack and not timed_out:
            deadline = time.monotonic() + grace_seconds
            headers = {"Authorization": f"Bearer {worker.token}"}
            try:
                async with httpx.AsyncClient(
                    timeout=0.5, trust_env=False, follow_redirects=False
                ) as client:
                    while time.monotonic() < deadline:
                        if worker.process.poll() is not None:
                            if self._workers.get(worker_id) is worker:
                                self._workers.pop(worker_id, None)
                                unregister_active_worker_port(worker.port)
                            return
                        try:
                            resp = await client.get(f"{worker.base_url}/health", headers=headers)
                            if resp.status_code == 200:
                                data = resp.json()
                                if (
                                    isinstance(data, dict)
                                    and "active_runs" in data
                                    and int(data["active_runs"]) == 0
                                ):
                                    # Worker cooperatively unwound all active requests cleanly
                                    return
                        except BaseException:
                            pass
                        await asyncio.sleep(0.05)
            except BaseException:
                pass

        if timed_out or worker.process.poll() is None:
            await asyncio.to_thread(terminate_process_tree, worker.process)
            if self._workers.get(worker_id) is worker:
                self._workers.pop(worker_id, None)
                unregister_active_worker_port(worker.port)

    async def cancel_worker(
        self, worker_id: str, run_id: str | None = None, *, timeout: float = 2.0
    ) -> bool:
        worker = self._workers.get(worker_id)
        if not worker or worker.process.poll() is not None:
            return False
        headers = {"Authorization": f"Bearer {worker.token}"}
        try:
            async with httpx.AsyncClient(
                timeout=timeout, trust_env=False, follow_redirects=False
            ) as client:
                resp = await client.post(
                    f"{worker.base_url}/cancel",
                    json={"run_id": run_id} if run_id else {},
                    headers=headers,
                )
                return resp.status_code == 200
        except httpx.RequestError:
            return False

    def stop_worker(self, worker_id: str) -> None:
        worker = self._workers.pop(worker_id, None)
        if not worker:
            return
        unregister_active_worker_port(worker.port)
        terminate_process_tree(worker.process)

    def stop_all(self) -> None:
        for wid in list(self._workers.keys()):
            self.stop_worker(wid)
