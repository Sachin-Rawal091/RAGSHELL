"""Shared LiteLLM async completion, streaming cleanup, and pre-delivery retry helpers.

Strictly adheres to D8 (no LangChain or LangGraph imports).
All execution, deadline, and retry state lives strictly per-invocation so concurrent
graph runs never share budgets, deadlines, or error state.
"""

from __future__ import annotations

import asyncio
import email.utils
import random
import re
import time
from datetime import datetime, timezone
from typing import Any, Callable

import httpx

from engine.comparison_telemetry import extract_usage_record
from engine.registry import lazy_import_attr

_RETRYABLE_HTTP_CODES = frozenset({408, 429, 500, 502, 503, 504})
_NON_RETRYABLE_HTTP_CODES = frozenset({400, 401, 403, 404, 422})

_RETRYABLE_TYPE_NAMES = frozenset(
    {
        "ServiceUnavailableError",
        "RateLimitError",
        "APIConnectionError",
        "APITimeoutError",
        "InternalServerError",
    }
)
_NON_RETRYABLE_TYPE_NAMES = frozenset(
    {
        "BadRequestError",
        "UnsupportedParamsError",
        "AuthenticationError",
        "PermissionDeniedError",
        "NotFoundError",
        "UnprocessableEntityError",
        "ContextWindowExceededError",
        "ContentPolicyViolationError",
    }
)
_STATUS_CODE_TEXT_RE = re.compile(
    r"(?:\bcode[\"'\s:=]+|\bHTTP\s+)(40[0-9]|42[29]|50[0-4])\b", re.I
)

_BASE_BACKOFF_SECONDS = 0.6
_MAX_BACKOFF_SECONDS = 8.0
_MAX_RETRY_AFTER_SECONDS = 30.0
_MIN_ATTEMPT_BUDGET_SECONDS = 0.05


def _get_default_litellm() -> Any:
    return lazy_import_attr(globals(), "litellm")


def _iter_exception_chain(exc: BaseException) -> list[BaseException]:
    """Traverse linked/wrapped exceptions cleanly without cycles."""
    chain: list[BaseException] = []
    queue: list[BaseException] = [exc]
    seen: set[int] = set()
    while queue:
        cur = queue.pop(0)
        oid = id(cur)
        if oid in seen:
            continue
        seen.add(oid)
        chain.append(cur)
        for attr in ("original_exception", "__cause__", "__context__"):
            nxt = getattr(cur, attr, None)
            if isinstance(nxt, BaseException) and id(nxt) not in seen:
                queue.append(nxt)
    return chain


def extract_http_status_code(exc: BaseException) -> int | None:
    """Extract numeric HTTP status code from a LiteLLM / HTTP exception chain."""
    for item in _iter_exception_chain(exc):
        for attr in ("status_code", "http_status", "code"):
            raw = getattr(item, attr, None)
            if isinstance(raw, int) and 100 <= raw <= 599:
                return raw
            if isinstance(raw, str) and raw.isdigit():
                val = int(raw)
                if 100 <= val <= 599:
                    return val
        resp = getattr(item, "response", None)
        if resp is not None:
            sc = getattr(resp, "status_code", None)
            if isinstance(sc, int) and 100 <= sc <= 599:
                return sc
        match = _STATUS_CODE_TEXT_RE.search(str(item))
        if match:
            return int(match.group(1))
    return None


def extract_retry_after_seconds(
    exc: BaseException, *, now: datetime | None = None
) -> float | None:
    """Parse numeric or HTTP-date ``Retry-After`` header from an exception chain."""
    for item in _iter_exception_chain(exc):
        headers = getattr(item, "headers", None)
        if headers is None:
            resp = getattr(item, "response", None)
            headers = getattr(resp, "headers", None) if resp is not None else None
        if not headers:
            continue

        raw_val: str | None = None
        if hasattr(headers, "items"):
            for k, v in headers.items():
                if str(k).lower() == "retry-after":
                    raw_val = str(v).strip()
                    break
        if not raw_val:
            continue

        # 1. Numeric delay-seconds
        try:
            sec = float(raw_val)
            if sec >= 0:
                return min(sec, _MAX_RETRY_AFTER_SECONDS)
        except ValueError:
            pass

        # 2. HTTP-date timestamp
        try:
            dt = email.utils.parsedate_to_datetime(raw_val)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            ref_now = now or datetime.now(timezone.utc)
            delta = (dt - ref_now).total_seconds()
            return min(max(0.0, delta), _MAX_RETRY_AFTER_SECONDS)
        except Exception:
            continue
    return None


def is_retryable_litellm_error(
    exc: BaseException,
    *,
    tokens_delivered: int,
    remaining_deadline: float,
) -> bool:
    """Return True iff *exc* is safely transient before any downstream token delivery.

    Strict guarantees:
    - Cancellation (``asyncio.CancelledError``) is never retried.
    - Once ``tokens_delivered > 0``, retries are permanently prohibited.
    - Explicit non-retryable 4xx / config errors are never retried.
    - ``MidStreamFallbackError`` is retryable only when ``tokens_delivered == 0``
      and its underlying exception chain classifies as transient.
    """
    if isinstance(exc, asyncio.CancelledError):
        return False
    if tokens_delivered > 0:
        return False
    if remaining_deadline <= _MIN_ATTEMPT_BUDGET_SECONDS:
        return False

    chain = _iter_exception_chain(exc)
    for item in chain:
        if isinstance(item, (ValueError, PermissionError)):
            return False
        if type(item).__name__ in _NON_RETRYABLE_TYPE_NAMES:
            return False

    status_code = extract_http_status_code(exc)
    if status_code is not None:
        if status_code in _NON_RETRYABLE_HTTP_CODES:
            return False
        if status_code in _RETRYABLE_HTTP_CODES:
            return True

    # MidStreamFallbackError must rely on its underlying wrapped exception rather
    # than retrying blindly.
    root_name = type(exc).__name__
    for item in chain:
        tname = type(item).__name__
        if tname == "MidStreamFallbackError" and item is exc and len(chain) > 1:
            continue
        if tname in _RETRYABLE_TYPE_NAMES:
            return True
        if isinstance(
            item,
            (
                TimeoutError,
                asyncio.TimeoutError,
                ConnectionError,
                httpx.TransportError,
            ),
        ):
            return True

    if root_name == "MidStreamFallbackError" and len(chain) == 1:
        return False
    return False


async def _close_stream_safely(response: Any) -> None:
    """Close an async response stream cleanly without masking active errors or detaching tasks."""
    aclose = getattr(response, "aclose", None)
    if callable(aclose):
        try:
            await aclose()
        except asyncio.CancelledError:
            # Do not replace active error/cancellation with cleanup noise
            return
        except Exception:
            return


def _compute_backoff_delay(attempt: int, exc: BaseException) -> float:
    base = min(_MAX_BACKOFF_SECONDS, _BASE_BACKOFF_SECONDS * (2**attempt))
    jittered = base * random.uniform(0.75, 1.25)
    retry_after = extract_retry_after_seconds(exc)
    if retry_after is not None:
        return max(jittered, retry_after)
    return jittered


def _extract_chunk_delta(chunk: Any) -> str | None:
    choices = getattr(chunk, "choices", None)
    if not choices:
        return None
    choice = choices[0]
    if hasattr(choice, "delta") and hasattr(choice.delta, "content"):
        val = choice.delta.content
        return str(val) if val else None
    if isinstance(choice, dict):
        val = choice.get("delta", {}).get("content")
        return str(val) if val else None
    return None


def _extract_non_stream_text(response: Any) -> str:
    choices = getattr(response, "choices", None)
    if not choices:
        return ""
    msg = getattr(choices[0], "message", None)
    if msg is not None and getattr(msg, "content", None) is not None:
        return str(msg.content)
    if isinstance(choices[0], dict):
        content = choices[0].get("message", {}).get("content")
        return str(content) if content is not None else ""
    return ""


async def execute_litellm_completion(
    *,
    model: str,
    messages: list[dict[str, str]],
    temperature: float | None = 0.2,
    max_tokens: int | None = None,
    api_base: str | None = None,
    api_key: str | None = None,
    streaming: bool = False,
    timeout_seconds: float = 300.0,
    idle_timeout_seconds: float = 60.0,
    max_retries: int = 2,
    on_token: Callable[[str], None] | None = None,
    get_litellm_fn: Callable[[], Any] | None = None,
    provider: str | None = None,
    node_label: str = "litellm_llm",
    usage_recorder: Callable[[Any], None] | None = None,
    resolved_origin: tuple[str, str, int] | None = None,
) -> str:
    """Execute LiteLLM ``acompletion`` under a single monotonic deadline and strict retry rules.

    Guarantees:
    - Disables nested LiteLLM retries by passing ``num_retries=0``.
    - Recalculates remaining monotonic deadline before every request, chunk wait, and sleep.
    - Tracks ``tokens_delivered`` strictly after ``on_token(delta)`` returns cleanly.
    - Prohibits retries after any delivered token, 4xx/config failure, or cancellation.
    - Records per-call usage telemetry cleanly via *usage_recorder* even on stream error.
    """
    litellm_resolver = get_litellm_fn or _get_default_litellm
    deadline = time.monotonic() + float(timeout_seconds)
    retries_allowed = max(0, int(max_retries))
    tokens_delivered = 0

    base_kwargs: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "stream": streaming,
        # Disable LiteLLM's internal retry loop so this helper exclusively owns the retry budget
        "num_retries": 0,
        # Let LiteLLM strip unsupported params per model (e.g. temperature on Gemini 3.5+)
        "drop_params": True,
    }
    if streaming and usage_recorder is not None:
        base_kwargs["stream_options"] = {"include_usage": True}
    if temperature is not None:
        base_kwargs["temperature"] = temperature
    if api_base:
        base_kwargs["api_base"] = api_base
    if api_key:
        base_kwargs["api_key"] = api_key
    if max_tokens is not None:
        base_kwargs["max_tokens"] = max_tokens

    last_exc: BaseException | None = None

    for attempt in range(retries_allowed + 1):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"{node_label} exceeded total timeout ({timeout_seconds:.1f}s)")

        attempt_kwargs = dict(base_kwargs)
        attempt_kwargs["timeout"] = (
            float(timeout_seconds) if attempt == 0 else min(float(timeout_seconds), remaining)
        )

        response: Any = None
        usage_recorded_for_attempt = False
        try:
            try:
                response = await asyncio.wait_for(
                    litellm_resolver().acompletion(**attempt_kwargs),
                    timeout=remaining,
                )
            except asyncio.TimeoutError as exc:
                raise TimeoutError(
                    f"{node_label} exceeded total timeout ({timeout_seconds:.1f}s)"
                ) from exc

            if streaming:
                collected: list[str] = []
                latest_chunk_usage: Any = None
                try:
                    iterator = response.__aiter__()
                    while True:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise TimeoutError(
                                f"{node_label} exceeded total timeout ({timeout_seconds:.1f}s)"
                            )
                        step_timeout = min(float(idle_timeout_seconds), remaining)
                        try:
                            chunk = await asyncio.wait_for(
                                iterator.__anext__(), timeout=step_timeout
                            )
                        except StopAsyncIteration:
                            break
                        except asyncio.TimeoutError as exc:
                            if step_timeout < float(idle_timeout_seconds) or remaining <= 0:
                                raise TimeoutError(
                                    f"{node_label} exceeded total timeout ({timeout_seconds:.1f}s)"
                                ) from exc
                            raise TimeoutError(
                                f"{node_label} stream stalled past idle timeout "
                                f"({idle_timeout_seconds:.1f}s)"
                            ) from exc

                        chunk_usage = (
                            chunk.get("usage")
                            if isinstance(chunk, dict)
                            else getattr(chunk, "usage", None)
                        )
                        if chunk_usage is not None:
                            latest_chunk_usage = chunk_usage

                        delta = _extract_chunk_delta(chunk)
                        if delta:
                            collected.append(delta)
                            if on_token is not None:
                                # Delivery is synchronous dispatch to the active run stream;
                                # once emitted without error, retry is strictly prohibited.
                                on_token(delta)
                                tokens_delivered += 1
                    return "".join(collected)
                finally:
                    if usage_recorder is not None:
                        usage_recorder(
                            extract_usage_record(
                                response,
                                model=model,
                                provider=provider,
                                api_base=api_base,
                                resolved_origin=resolved_origin,
                                fallback_usage=latest_chunk_usage,
                            )
                        )
                        usage_recorded_for_attempt = True
                    await _close_stream_safely(response)
            else:
                if usage_recorder is not None:
                    usage_recorder(
                        extract_usage_record(
                            response,
                            model=model,
                            provider=provider,
                            api_base=api_base,
                            resolved_origin=resolved_origin,
                        )
                    )
                    usage_recorded_for_attempt = True
                return _extract_non_stream_text(response)

        except asyncio.CancelledError:
            if usage_recorder is not None and not usage_recorded_for_attempt:
                usage_recorder(
                    extract_usage_record(
                        response,
                        model=model,
                        provider=provider,
                        api_base=api_base,
                        resolved_origin=resolved_origin,
                    )
                )
            raise
        except Exception as exc:
            if usage_recorder is not None and not usage_recorded_for_attempt:
                usage_recorder(
                    extract_usage_record(
                        response,
                        model=model,
                        provider=provider,
                        api_base=api_base,
                        resolved_origin=resolved_origin,
                    )
                )
            last_exc = exc
            remaining = deadline - time.monotonic()
            can_retry = attempt < retries_allowed and is_retryable_litellm_error(
                exc,
                tokens_delivered=tokens_delivered,
                remaining_deadline=remaining,
            )
            if not can_retry:
                if provider == "ollama" and extract_http_status_code(exc) == 404:
                    short_name = model.removeprefix("ollama/").removeprefix("ollama_chat/")
                    raise RuntimeError(
                        f"Ollama model {model!r} is not installed locally (Ragshell does not "
                        f"auto-download models). Run `ollama pull {short_name}` or select an "
                        f"installed model. Details: {exc}"
                    ) from exc
                raise

            delay = _compute_backoff_delay(attempt, exc)
            remaining_before_sleep = deadline - time.monotonic()
            if delay + _MIN_ATTEMPT_BUDGET_SECONDS >= remaining_before_sleep:
                raise
            await asyncio.sleep(delay)

    assert last_exc is not None  # pragma: no cover
    raise last_exc
