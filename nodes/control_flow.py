"""Control-Flow Nodes: ``router_node`` and bounded ``loop_node``.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import asyncio
import re
from typing import Any, Literal

from pydantic import BaseModel, Field

from engine.contracts import CONTROL_ROUTE_KEY, PortType, extract_chunk_score
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext


def _chunk_relevance(chunk: dict[str, Any]) -> float:
    score = extract_chunk_score(chunk, clamp_nonneg=True, default=1.0)
    return 1.0 if score is None else score


class RouterNodeConfig(BaseModel):
    """Configuration for ``router_node`` (DAG-only conditional branching)."""

    rule: Literal[
        "min_context_count",
        "min_relevance_score",
        "contains_text",
        "regex_match",
        "threshold",
    ] = Field(default="min_context_count")
    min_context_count: int = Field(default=1, ge=0)
    min_relevance_score: float = Field(default=0.5, ge=0.0, le=1.0)
    pattern: str = Field(
        default="",
        max_length=256,
        description="Substring or regex pattern used by contains_text / regex_match rules",
    )
    threshold: float = Field(default=0.5)


ROUTER_NODE_MANIFEST = NodeManifest(
    id="router_node",
    category=NodeCategory.IO,
    inputs=[
        PortDef(name="query", type=PortType.QUERY, required=False),
        PortDef(name="context", type=PortType.CONTEXT, required=False),
    ],
    outputs=[
        PortDef(name="primary_context", type=PortType.CONTEXT, required=False),
        PortDef(name="fallback_context", type=PortType.CONTEXT, required=False),
        PortDef(name="primary_query", type=PortType.QUERY, required=False),
        PortDef(name="fallback_query", type=PortType.QUERY, required=False),
    ],
    config_schema=RouterNodeConfig.model_json_schema(),
    capabilities=["control-flow", "branching"],
    cacheable=True,
)


async def router_node_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    """Route payloads onto either ``primary`` or ``fallback`` output ports."""
    cfg = RouterNodeConfig(**(config or {}))
    query = str(inputs.get("query") or "")
    raw_ctx = inputs.get("context")
    context = [c for c in raw_ctx if isinstance(c, dict)] if isinstance(raw_ctx, list) else []

    matched = False
    if cfg.rule == "min_context_count":
        matched = len(context) >= cfg.min_context_count
    elif cfg.rule == "min_relevance_score":
        matched = bool(context) and max(_chunk_relevance(c) for c in context) >= (
            cfg.min_relevance_score
        )
    elif cfg.rule == "threshold":
        matched = bool(context) and max(_chunk_relevance(c) for c in context) >= cfg.threshold
    elif cfg.rule == "contains_text":
        needle = cfg.pattern.strip().lower()
        haystack = (query + "\n" + "\n".join(str(c.get("text", "")) for c in context)).lower()
        matched = bool(needle) and needle in haystack
    elif cfg.rule == "regex_match":
        if not cfg.pattern:
            matched = False
        else:
            haystack = (query + "\n" + "\n".join(str(c.get("text", "")) for c in context))[:65_536]

            def _run_regex() -> bool:
                try:
                    import regex as _rx

                    return (
                        _rx.compile(cfg.pattern, flags=_rx.IGNORECASE).search(
                            haystack, timeout=0.5
                        )
                        is not None
                    )
                except ImportError:
                    compiled = re.compile(cfg.pattern, flags=re.IGNORECASE)
                    return compiled.search(haystack) is not None

            try:
                matched = await asyncio.to_thread(_run_regex)
            except TimeoutError as exc:
                raise ValueError(f"router_node regex_match timed out: {exc}") from exc

    if matched:
        return {
            CONTROL_ROUTE_KEY: "primary",
            "primary_context": context,
            "primary_query": query,
        }
    return {
        CONTROL_ROUTE_KEY: "fallback",
        "fallback_context": context,
        "fallback_query": query,
    }


class LoopNodeConfig(BaseModel):
    """Configuration for bounded ``loop_node`` retry controller."""

    max_iterations: int = Field(
        default=3,
        ge=1,
        le=10,
        description="Maximum total iterations allowed (1..10) before exiting via 'done'",
    )
    min_context_count: int = Field(
        default=1,
        ge=1,
        description="Minimum retrieved context chunks required to finish without retrying",
    )
    max_distance_threshold: float | None = Field(
        default=None,
        ge=0.0,
        le=2.0,
        description="Optional max acceptable _distance on top chunk; triggers retry if exceeded",
    )


LOOP_NODE_MANIFEST = NodeManifest(
    id="loop_node",
    category=NodeCategory.IO,
    inputs=[
        PortDef(name="query", type=PortType.QUERY, required=True),
        PortDef(name="context", type=PortType.CONTEXT, required=True),
    ],
    outputs=[
        PortDef(name="retry_query", type=PortType.QUERY, required=False),
        PortDef(name="final_context", type=PortType.CONTEXT, required=False),
        PortDef(name="final_query", type=PortType.QUERY, required=False),
    ],
    config_schema=LoopNodeConfig.model_json_schema(),
    capabilities=["control-flow", "loop", "bounded"],
    cacheable=False,
)


async def loop_node_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    """Evaluate retrieved context quality on current ``ctx.iteration`` and emit retry or done."""
    cfg = LoopNodeConfig(**(config or {}))
    query = str(inputs.get("query") or "")
    raw_ctx = inputs.get("context")
    context = [c for c in raw_ctx if isinstance(c, dict)] if isinstance(raw_ctx, list) else []

    enough_chunks = len(context) >= cfg.min_context_count
    distance_ok = True
    if cfg.max_distance_threshold is not None:
        distances = [
            float(c["_distance"]) for c in context if isinstance(c.get("_distance"), (int, float))
        ]
        if not distances or min(distances) > cfg.max_distance_threshold:
            distance_ok = False

    if (not enough_chunks or not distance_ok) and ctx.iteration < cfg.max_iterations:
        return {
            CONTROL_ROUTE_KEY: "retry",
            "retry_query": query,
        }

    return {
        CONTROL_ROUTE_KEY: "done",
        "final_context": context,
        "final_query": query,
    }
