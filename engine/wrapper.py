"""Node run wrapper — records NODE_RUN and emits run events.

The wrapper sits between the Executor and the actual node ``run`` function.
It records inputs, outputs, timing, and cache keys to the run store (hard
rule 3: trace data is never reconstructed from LangGraph state).

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import time
import uuid
from collections import OrderedDict
from typing import Any, Callable

from engine.comparison_telemetry import aggregate_usage_records
from engine.contracts import CONTROL_BYPASSED_KEY
from engine.events import RunEvent, RunEventType
from engine.registry import NodeRunFn, RunContext
from engine.store import RunStore

MAX_CACHE_ENTRIES = 500
MAX_CACHE_BYTES = 24 * 1024 * 1024  # 24 MiB serialized JSON (~50-120 MiB Python heap)
MAX_ENTRY_BYTES = 4 * 1024 * 1024  # Skip caching single outputs > 4 MiB without flushing LRU

_SELF_TIMED_NODE_TYPES = frozenset(
    {"litellm_llm", "litellm_embedder", "query_transform", "http_node", "code_node"}
)
_ASYNC_LLM_NODE_TYPES = frozenset({"litellm_llm", "litellm_embedder", "query_transform"})


class BoundedNodeCache(OrderedDict[str, dict[str, Any]]):
    """Size- and entry-bounded OrderedDict LRU cache storing serialized JSON sizes per key."""

    def __init__(
        self,
        *,
        max_entries: int = MAX_CACHE_ENTRIES,
        max_bytes: int = MAX_CACHE_BYTES,
        max_entry_bytes: int = MAX_ENTRY_BYTES,
    ) -> None:
        super().__init__()
        self.max_entries = max(1, int(max_entries))
        self.max_bytes = max(1, int(max_bytes))
        self.max_entry_bytes = max(1, int(max_entry_bytes))
        self.entry_sizes: dict[str, int] = {}
        self.entry_usage: dict[str, dict[str, Any]] = {}
        self.total_bytes = 0

    def touch(self, key: str) -> None:
        if key in self:
            self.move_to_end(key, last=True)

    def put(
        self,
        key: str,
        value: dict[str, Any],
        *,
        byte_size: int,
        cache_timings: dict[str, float] | None = None,
        duration_ms: float = 0.0,
        raw_json: str | None = None,
        usage_summary: dict[str, Any] | None = None,
    ) -> bool:
        """Store entry if within single-entry & total byte caps; returns True if cached."""
        if byte_size > self.max_entry_bytes or byte_size > self.max_bytes:
            return False

        if key in self:
            self._remove_size(key)

        while len(self) >= self.max_entries or (
            len(self) > 0 and self.total_bytes + byte_size > self.max_bytes
        ):
            oldest_key, _ = self.popitem(last=False)
            if cache_timings is not None:
                cache_timings.pop(oldest_key, None)

        super().__setitem__(key, value)
        self.move_to_end(key, last=True)
        self.entry_sizes[key] = byte_size
        # Do not duplicate full serialized JSON alongside parsed dicts in RAM;
        # store.write_node_run serializes on demand when a cache hit is recorded.
        if usage_summary is not None:
            self.entry_usage[key] = dict(usage_summary)
        self.total_bytes += byte_size
        _record_cache_timing(self, cache_timings, key, duration_ms)
        return True

    def _remove_size(self, key: str) -> None:
        prev = self.entry_sizes.pop(key, 0)
        self.entry_usage.pop(key, None)
        self.total_bytes = max(0, self.total_bytes - prev)

    def __delitem__(self, key: str) -> None:
        self._remove_size(key)
        super().__delitem__(key)

    def pop(self, key: str, *args: Any) -> Any:
        had = key in self
        res = super().pop(key, *args)
        if had:
            self._remove_size(key)
        return res

    def popitem(self, last: bool = True) -> tuple[str, dict[str, Any]]:
        k, v = super().popitem(last=last)
        self._remove_size(k)
        return k, v

    def clear(self) -> None:
        self.entry_sizes.clear()
        self.entry_usage.clear()
        self.total_bytes = 0
        super().clear()


def _touch_cache(cache: dict[str, dict[str, Any]], key: str) -> None:
    if isinstance(cache, BoundedNodeCache):
        cache.touch(key)
    elif isinstance(cache, OrderedDict):
        cache.move_to_end(key, last=True)
    elif key in cache:
        val = cache.pop(key)
        cache[key] = val


def _store_cache_entry(
    cache: dict[str, dict[str, Any]],
    key: str,
    value: dict[str, Any],
    *,
    byte_size: int,
    cache_timings: dict[str, float] | None,
    duration_ms: float,
    raw_json: str | None = None,
    usage_summary: dict[str, Any] | None = None,
) -> None:
    if isinstance(cache, BoundedNodeCache):
        cache.put(
            key,
            value,
            byte_size=byte_size,
            cache_timings=cache_timings,
            duration_ms=duration_ms,
            raw_json=raw_json,
            usage_summary=usage_summary,
        )
        return

    # Plain dict / OrderedDict callers still skip single > MAX_ENTRY_BYTES entries
    if byte_size > MAX_ENTRY_BYTES or byte_size > MAX_CACHE_BYTES:
        return
    while len(cache) >= MAX_CACHE_ENTRIES:
        oldest_key = next(iter(cache))
        cache.pop(oldest_key, None)
        if cache_timings is not None:
            cache_timings.pop(oldest_key, None)
    cache[key] = value
    if isinstance(cache, OrderedDict):
        cache.move_to_end(key, last=True)
    _record_cache_timing(cache, cache_timings, key, duration_ms)


def _record_cache_timing(
    cache: dict[str, dict[str, Any]],
    cache_timings: dict[str, float] | None,
    key: str,
    duration_ms: float,
) -> None:
    if cache_timings is None:
        return
    cache_timings[key] = duration_ms
    if len(cache_timings) > len(cache):
        for stale_key in [k for k in cache_timings if k not in cache]:
            cache_timings.pop(stale_key, None)


def _resolve_async_node_timeout(node_type: str, config: dict[str, Any]) -> float | None:
    import math

    raw = config.get("timeout_seconds")
    if raw is not None:
        try:
            configured = float(raw)
        except (TypeError, ValueError):
            configured = 0.0
        if math.isfinite(configured) and configured > 0:
            configured = min(configured, 600.0)
            # Give self-timed subprocess/HTTP nodes a small outer grace margin so their
            # internal timeout/process-tree cleanup fires cleanly before outer abort.
            return configured + 5.0 if node_type not in _ASYNC_LLM_NODE_TYPES else configured + 1.0
    if node_type in _ASYNC_LLM_NODE_TYPES:
        return 305.0
    return None


def make_wrapped_run(
    *,
    node_type: str,
    run_fn: NodeRunFn,
    store: RunStore,
    run_id: str,
    node_id: str,
    config: dict[str, Any],
    emit: Callable[[RunEvent], None],
    cache: dict[str, dict[str, Any]] | None = None,
    cache_timings: dict[str, float] | None = None,
    runtime_secrets: dict[str, str] | None = None,
    bypass_cache: bool = False,
    cacheable: bool = True,
    next_iteration: Callable[[], int] | None = None,
    passthrough_map: dict[str, str] | None = None,
    cache_salt: str | Callable[[], str | None] | None = None,
    default_lancedb_uri: str = ".ragshell/lancedb",
) -> Callable[[dict[str, Any]], Any]:
    """Return an **async** callable that wraps *run_fn* with tracing and caching.

    The returned callable has signature ``async (inputs) -> outputs`` and is
    intended to be used as a LangGraph node function by the compile layer.
    """

    base_header_obj: dict[str, Any] = {"type": node_type, "config": config}
    static_config_header: str | None = None
    if not callable(cache_salt):
        header_obj = (
            {**base_header_obj, "code_hash": cache_salt} if cache_salt else base_header_obj
        )
        static_config_header = json.dumps(
            header_obj,
            sort_keys=True,
            separators=(",", ":"),
            default=str,
        )

    async def _wrapped(inputs: dict[str, Any]) -> dict[str, Any]:
        if static_config_header is not None:
            config_header = static_config_header
        else:
            salt = cache_salt() if callable(cache_salt) else cache_salt
            header_obj = {**base_header_obj, "code_hash": salt} if salt else base_header_obj
            config_header = json.dumps(
                header_obj,
                sort_keys=True,
                separators=(",", ":"),
                default=str,
            )
        iter_num = next_iteration() if next_iteration is not None else 1
        inputs_json = json.dumps(
            inputs,
            sort_keys=True,
            separators=(",", ":"),
            default=str,
        )
        key_payload = (
            f"{config_header}\n{inputs_json}"
            if iter_num == 1
            else f"{config_header}\niter={iter_num}\n{inputs_json}"
        )
        cache_key = hashlib.sha256(key_payload.encode()).hexdigest()

        # --- Explicit Pass-Through Bypass (__bypass__: True) ------------------
        if bool(config.get("__bypass__", False)) and passthrough_map:
            bypassed_outputs: dict[str, Any] = {}
            for out_port, in_port in passthrough_map.items():
                if in_port in inputs:
                    bypassed_outputs[out_port] = inputs[in_port]
                elif out_port in inputs:
                    bypassed_outputs[out_port] = inputs[out_port]
            bypassed_outputs[CONTROL_BYPASSED_KEY] = True

            store.write_node_run(
                node_run_id=uuid.uuid4().hex,
                run_id=run_id,
                node_id=node_id,
                cache_key=cache_key,
                inputs=inputs,
                outputs=bypassed_outputs,
                duration_ms=0.0,
                error=None,
                iteration=iter_num,
                cache_hit=False,
                original_duration_ms=0.0,
                inputs_json=inputs_json,
                cost_usd=0.0,
                cost_source="bypassed",
                request_count=0,
            )
            emit(
                RunEvent(
                    type=RunEventType.FINISHED,
                    node_id=node_id,
                    data={
                        "duration_ms": 0.0,
                        "cache_hit": False,
                        "original_duration_ms": 0.0,
                        "bypassed": True,
                        "iteration": iter_num,
                    },
                )
            )
            return bypassed_outputs

        # --- Cache hit? -------------------------------------------------------
        if cacheable and not bypass_cache and cache is not None and cache_key in cache:
            _touch_cache(cache, cache_key)
            cached = cache[cache_key]
            orig_dur = cache_timings.get(cache_key) if cache_timings is not None else None
            orig_usage = (
                cache.entry_usage.get(cache_key) if isinstance(cache, BoundedNodeCache) else None
            )
            cached_orig_cost = orig_usage.get("cost_usd") if isinstance(orig_usage, dict) else None
            cached_orig_source = (
                str(orig_usage.get("cost_source") or "unavailable")
                if isinstance(orig_usage, dict)
                else "unavailable"
            )
            store.write_node_run(
                node_run_id=uuid.uuid4().hex,
                run_id=run_id,
                node_id=node_id,
                cache_key=cache_key,
                inputs=inputs,
                outputs=cached,
                duration_ms=0.0,
                error=None,
                iteration=iter_num,
                cache_hit=True,
                original_duration_ms=orig_dur,
                inputs_json=inputs_json,
                outputs_json=None,
                prompt_tokens=0,
                completion_tokens=0,
                total_tokens=0,
                tokens_partial=False,
                cost_usd=0.0,
                cost_source="cache_hit",
                request_count=0,
                cached_original_cost_usd=cached_orig_cost,
                cached_original_cost_source=cached_orig_source,
            )
            emit(
                RunEvent(
                    type=RunEventType.FINISHED,
                    node_id=node_id,
                    data={
                        "cache_hit": True,
                        "duration_ms": 0.0,
                        "original_duration_ms": orig_dur,
                        "iteration": iter_num,
                        "cost_usd": 0.0,
                        "cost_source": "cache_hit",
                        "cached_original_cost_usd": cached_orig_cost,
                        "cached_original_cost_source": cached_orig_source,
                    },
                )
            )
            return cached

        # --- Emit started -----------------------------------------------------
        emit(
            RunEvent(
                type=RunEventType.STARTED,
                node_id=node_id,
                data={"iteration": iter_num} if iter_num > 1 else None,
            )
        )

        ctx = RunContext(
            run_id=run_id,
            node_id=node_id,
            emit=emit,
            store=store,
            runtime_secrets=runtime_secrets,
            iteration=iter_num,
            default_lancedb_uri=default_lancedb_uri,
        )
        node_run_id = uuid.uuid4().hex
        t0 = time.perf_counter()
        error_msg: str | None = None
        outputs: dict[str, Any] | None = None
        outputs_json: str | None = None
        output_bytes = 0
        outer_timeout = _resolve_async_node_timeout(node_type, config)
        usage_summary: dict[str, Any] | None = None

        try:
            # Async nodes use asyncio.wait_for; synchronous blocking libraries running inside
            # worker threads (e.g. pypdf / LanceDB) cannot be force-aborted mid-call.
            if inspect.iscoroutinefunction(run_fn) and outer_timeout is not None:
                try:
                    outputs = await asyncio.wait_for(
                        run_fn(inputs, config, ctx),
                        timeout=outer_timeout,
                    )
                except asyncio.TimeoutError as exc:
                    raise TimeoutError(
                        f"Node '{node_id}' ({node_type}) exceeded timeout ({outer_timeout:.1f}s)"
                    ) from exc
            else:
                outputs = await run_fn(inputs, config, ctx)
            if outputs is not None:
                outputs_json = json.dumps(outputs, separators=(",", ":"), default=str)
                output_bytes = len(outputs_json.encode("utf-8"))
        except asyncio.CancelledError:
            error_msg = "Cancelled"
            emit(RunEvent(type=RunEventType.ERROR, node_id=node_id, data=error_msg))
            raise
        except Exception as exc:
            from engine.logging_config import scrub_log_text

            secret_vals = (
                list(ctx.runtime_secrets.values()) if isinstance(ctx.runtime_secrets, dict) else ()
            )
            error_msg = scrub_log_text(str(exc), secret_vals)
            emit(RunEvent(type=RunEventType.ERROR, node_id=node_id, data=error_msg))
            raise
        finally:
            duration_ms = (time.perf_counter() - t0) * 1000
            agg_usage = aggregate_usage_records(ctx.get_usage_records())
            usage_summary = agg_usage.to_dict()
            store.write_node_run(
                node_run_id=node_run_id,
                run_id=run_id,
                node_id=node_id,
                cache_key=cache_key,
                inputs=inputs,
                outputs=outputs,
                duration_ms=duration_ms,
                error=error_msg,
                iteration=iter_num,
                cache_hit=False,
                original_duration_ms=duration_ms,
                inputs_json=inputs_json,
                outputs_json=outputs_json,
                prompt_tokens=agg_usage.prompt_tokens,
                completion_tokens=agg_usage.completion_tokens,
                total_tokens=agg_usage.total_tokens,
                tokens_partial=agg_usage.tokens_partial,
                cost_usd=agg_usage.cost_usd,
                cost_source=agg_usage.cost_source,
                request_count=agg_usage.request_count,
            )

        # --- Emit finished & cache --------------------------------------------
        emit(
            RunEvent(
                type=RunEventType.FINISHED,
                node_id=node_id,
                data={
                    "duration_ms": duration_ms,
                    "cache_hit": False,
                    "original_duration_ms": duration_ms,
                    "iteration": iter_num,
                    "usage": usage_summary,
                },
            )
        )
        if cacheable and cache is not None and outputs is not None:
            _store_cache_entry(
                cache,
                cache_key,
                outputs,
                byte_size=output_bytes,
                cache_timings=cache_timings,
                duration_ms=duration_ms,
                raw_json=outputs_json,
                usage_summary=usage_summary,
            )

        return outputs

    return _wrapped
