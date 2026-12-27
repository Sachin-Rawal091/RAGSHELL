"""Python Code Node — runs user-supplied Python in a scrubbed subprocess.

Decision P4-D3:
- Spawns isolated child interpreter (`sys.executable -I`) with a minimal
  scrubbed environment (stripping all API keys, tokens, and .env secrets).
- Redirects child ``sys.stdout = sys.stderr`` so user ``print()`` calls surface
  cleanly in logs without corrupting the structured result JSON written to a
  dedicated ``--result-file`` path.
- Terminates the full OS process tree cleanly on timeout or cancellation.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from engine.contracts import PortType
from engine.events import RunEvent, RunEventType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext
from engine.security import build_sandboxed_child_env

_DEFAULT_CODE = '''def run(inputs: dict, config: dict) -> dict:
    """Transform pipeline inputs and return a dict keyed by output port names."""
    query = inputs.get("query", "")
    return {"answer": f"Processed: {query}"}
'''

_MAX_LOG_BYTES = 65_536

_HARNESS_SCRIPT = r"""
import asyncio
import inspect
import json
import sys

result_path = sys.argv[1]
max_bytes = int(sys.argv[2])
raw_in = sys.stdin.read()
payload = json.loads(raw_in)

# Route all user print() output cleanly to stderr so result output never corrupts
sys.stdout = sys.stderr

user_ns = {"__name__": "__ragshell_code_node__"}
exec(compile(payload["code"], "<code_node>", "exec"), user_ns, user_ns)
run_fn = user_ns.get("run")
if not callable(run_fn):
    raise RuntimeError("code_node script must define callable run(inputs, config)")

sig = inspect.signature(run_fn)
params = [
    p for p in sig.parameters.values()
    if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
]
has_varargs = any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in sig.parameters.values())
if has_varargs or len(params) >= 2:
    res = run_fn(payload["inputs"], payload["config"])
elif len(params) == 1:
    res = run_fn(payload["inputs"])
else:
    res = run_fn()

if inspect.isawaitable(res):
    res = asyncio.run(res)

if not isinstance(res, dict):
    raise TypeError(f"code_node run() must return a dict, got {type(res).__name__}")

encoded = json.dumps(res, default=str).encode("utf-8")
if len(encoded) > max_bytes:
    raise ValueError(
        f"code_node output size ({len(encoded)} bytes) exceeds cap ({max_bytes} bytes)"
    )

with open(result_path, "wb") as fh:
    fh.write(encoded)
"""


class CodeNodeConfig(BaseModel):
    """Configuration for ``code_node``."""

    code: str = Field(
        default=_DEFAULT_CODE,
        description="Python snippet defining run(inputs, config) -> dict (trusted code only)",
        json_schema_extra={"format": "code_python"},
    )
    timeout_seconds: float = Field(
        default=5.0,
        ge=0.5,
        le=60.0,
        description="Maximum execution wall time in seconds before process-tree termination",
    )
    max_output_bytes: int = Field(
        default=5_242_880,
        ge=1024,
        le=10_485_760,
        description="Maximum serialized JSON output size in bytes (default 5 MiB)",
    )


_CODE_PORT_SPECS: tuple[tuple[str, PortType], ...] = (
    ("query", PortType.QUERY),
    ("documents", PortType.DOCUMENTS),
    ("chunks", PortType.CHUNKS),
    ("context", PortType.CONTEXT),
    ("messages", PortType.MESSAGES),
    ("answer", PortType.ANSWER),
)

CODE_NODE_MANIFEST = NodeManifest(
    id="code_node",
    category=NodeCategory.IO,
    inputs=[PortDef(name=n, type=t, required=False) for n, t in _CODE_PORT_SPECS],
    outputs=[PortDef(name=n, type=t, required=False) for n, t in _CODE_PORT_SPECS],
    config_schema=CodeNodeConfig.model_json_schema(),
    capabilities=["cpu", "python", "local-trust"],
    cacheable=False,
)


def build_scrubbed_env() -> dict[str, str]:
    """Construct a minimal subprocess environment via shared allowlist (not FS isolation)."""
    return build_sandboxed_child_env(
        allowlist_overrides={
            "PYTHONIOENCODING": "utf-8",
            "PYTHONNOUSERSITE": "1",
        }
    )


def _terminate_async_process_tree(proc: asyncio.subprocess.Process) -> None:
    """Terminate an asyncio subprocess and its descendants synchronously (Windows/POSIX)."""
    if proc.returncode is not None or proc.pid is None:
        return
    try:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                check=False,
                timeout=5,
            )
        else:
            import signal

            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except Exception:
                proc.terminate()
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


async def _cleanup_timed_process(proc: asyncio.subprocess.Process) -> None:
    await asyncio.to_thread(_terminate_async_process_tree, proc)
    try:
        await asyncio.wait_for(proc.wait(), timeout=2.0)
    except asyncio.TimeoutError:
        if sys.platform != "win32" and proc.pid is not None:
            import signal

            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except Exception:
                proc.kill()
        else:
            proc.kill()
        try:
            await asyncio.wait_for(proc.wait(), timeout=2.0)
        except Exception:
            pass


async def _read_capped_stream(stream: asyncio.StreamReader | None, limit: int) -> bytes:
    if stream is None:
        return b""
    buf = bytearray()
    while True:
        chunk = await stream.read(4096)
        if not chunk:
            break
        remaining = limit - len(buf)
        if remaining > 0:
            buf.extend(chunk[:remaining])
        if len(buf) >= limit:
            # Drain without buffering more so the child never pipe-blocks
            while await stream.read(8192):
                pass
            break
    return bytes(buf)


async def code_node_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    """Execute user Python code in an isolated child interpreter with strict caps."""
    cfg = CodeNodeConfig(**(config or {}))
    fd, tmp_str = tempfile.mkstemp(prefix="ragshell_code_", suffix=".json")
    os.close(fd)
    tmp_path = Path(tmp_str)

    stdin_bytes = json.dumps(
        {
            "code": cfg.code,
            "inputs": inputs,
            "config": {k: v for k, v in (config or {}).items() if k != "code"},
        },
        default=str,
    ).encode("utf-8")

    popen_kwargs: dict[str, Any] = {
        "stdin": asyncio.subprocess.PIPE,
        "stdout": asyncio.subprocess.PIPE,
        "stderr": asyncio.subprocess.PIPE,
        "env": build_scrubbed_env(),
    }
    if sys.platform != "win32":
        popen_kwargs["start_new_session"] = True

    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        "-I",
        "-c",
        _HARNESS_SCRIPT,
        str(tmp_path),
        str(cfg.max_output_bytes),
        **popen_kwargs,
    )

    try:
        try:

            async def _drive() -> tuple[bytes, bytes, int]:
                assert proc.stdin is not None
                out_task = asyncio.create_task(_read_capped_stream(proc.stdout, _MAX_LOG_BYTES))
                err_task = asyncio.create_task(_read_capped_stream(proc.stderr, _MAX_LOG_BYTES))
                try:
                    proc.stdin.write(stdin_bytes)
                    await proc.stdin.drain()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                finally:
                    try:
                        proc.stdin.close()
                    except Exception:
                        pass
                out_b, err_b = await asyncio.gather(out_task, err_task)
                rc = await proc.wait()
                return out_b, err_b, rc

            out_bytes, err_bytes, returncode = await asyncio.wait_for(
                _drive(), timeout=cfg.timeout_seconds
            )
        except asyncio.TimeoutError as exc:
            await _cleanup_timed_process(proc)
            raise TimeoutError(
                f"code_node exceeded timeout ({cfg.timeout_seconds:.1f}s) and was terminated"
            ) from exc
        except asyncio.CancelledError:
            await _cleanup_timed_process(proc)
            raise

        stderr_text = err_bytes.decode("utf-8", errors="replace").strip()
        if stderr_text:
            ctx.emit(RunEvent(type=RunEventType.PROGRESS, node_id=ctx.node_id, data=stderr_text))

        if returncode != 0:
            detail = stderr_text or out_bytes.decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"code_node exited with code {returncode}: {detail}")

        raw_result = tmp_path.read_bytes()
        if len(raw_result) > cfg.max_output_bytes:
            raise ValueError(
                f"code_node result size ({len(raw_result)}) exceeds cap ({cfg.max_output_bytes})"
            )
        if not raw_result:
            raise RuntimeError("code_node did not write any output payload")
        parsed = json.loads(raw_result.decode("utf-8"))
        if not isinstance(parsed, dict):
            raise TypeError(f"code_node output must be JSON object, got {type(parsed).__name__}")
        return parsed
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except Exception:
            pass
