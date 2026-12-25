"""LiteLLM LLM node — supports local Ollama and cloud providers via LiteLLM.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field

from engine.contracts import PortType
from engine.events import RunEvent, RunEventType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext
from nodes._litellm_helpers import execute_litellm_completion, load_litellm_module


def _get_litellm() -> Any:
    return load_litellm_module(globals())


def __getattr__(name: str) -> Any:
    if name == "litellm":
        return _get_litellm()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


class LiteLLMConfig(BaseModel):
    provider_profile: str = Field(
        default="auto",
        description=(
            "Provider profile ('auto' infers from model prefix & .env, or select a saved "
            "Local Ollama / Cloud profile)"
        ),
        json_schema_extra={"format": "provider_profile"},
    )
    model: str = Field(
        default="ollama/llama3.1:8b",
        description=(
            "Model identifier (e.g. ollama/llama3.1:8b, gemini/gemini-3.5-flash-lite, "
            "groq/llama-3.3-70b-versatile, gpt-5.4-mini, anthropic/claude-sonnet-4-6, "
            "openrouter/openai/gpt-5.4-mini)"
        ),
        json_schema_extra={"format": "llm_model"},
    )
    api_base: str | None = Field(
        default=None,
        description="Optional endpoint override (e.g. http://127.0.0.1:11434 for Ollama)",
    )
    temperature: float = Field(default=0.2, ge=0.0, le=2.0)
    max_tokens: int | None = Field(default=None, ge=1, le=65536)
    streaming: bool = Field(default=True, description="Stream tokens to UI in real time")
    timeout_seconds: float = Field(
        default=300.0,
        ge=0.1,
        le=3600.0,
        description="Total timeout in seconds (supports slow local Ollama & reasoning models)",
    )
    idle_timeout_seconds: float = Field(
        default=60.0,
        ge=0.1,
        le=600.0,
        description="Max idle gap in seconds between streamed chunks",
    )
    max_retries: int = Field(
        default=2,
        ge=0,
        le=5,
        description=(
            "Retries after initial attempt for transient pre-output 429/503/network errors"
        ),
    )


LITELLM_LLM_MANIFEST = NodeManifest(
    id="litellm_llm",
    category=NodeCategory.LLM,
    inputs=[
        PortDef(name="messages", type=PortType.MESSAGES),
    ],
    outputs=[
        PortDef(name="answer", type=PortType.ANSWER),
    ],
    config_schema=LiteLLMConfig.model_json_schema(),
    capabilities=["streaming", "json-mode", "local-first"],
)


def _resolve_provider_info(
    ctx: RunContext,
    *,
    provider_profile: str | None,
    model: str,
    explicit_api_base: str | None,
) -> dict[str, Any]:
    details_fn = getattr(ctx, "resolve_provider_details", None)
    if callable(details_fn):
        return details_fn(
            provider_profile=provider_profile,
            model=model,
            explicit_api_base=explicit_api_base,
        )
    return ctx.resolve_provider(
        provider_profile=provider_profile,
        model=model,
        explicit_api_base=explicit_api_base,
    )


async def litellm_llm_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    cfg = LiteLLMConfig.model_validate(config)
    messages = inputs.get("messages") or []

    # Format messages to standard OpenAI / LiteLLM dict format
    formatted_messages: list[dict[str, str]] = []
    for m in messages:
        if isinstance(m, dict):
            formatted_messages.append(
                {
                    "role": m.get("role", "user"),
                    "content": str(m.get("content", "")),
                }
            )
        else:
            formatted_messages.append({"role": "user", "content": str(m)})

    resolved = _resolve_provider_info(
        ctx,
        provider_profile=cfg.provider_profile,
        model=cfg.model,
        explicit_api_base=cfg.api_base,
    )

    effective_model = str(resolved.get("model") or cfg.model)

    def _emit_token(delta: str) -> None:
        ctx.emit(
            RunEvent(
                type=RunEventType.TOKEN,
                node_id=ctx.node_id,
                data=delta,
            )
        )

    recorder = getattr(ctx, "record_usage", None)
    full_answer = await execute_litellm_completion(
        model=effective_model,
        messages=formatted_messages,
        temperature=cfg.temperature,
        max_tokens=cfg.max_tokens,
        api_base=resolved.get("api_base"),
        api_key=resolved.get("api_key"),
        streaming=cfg.streaming,
        timeout_seconds=cfg.timeout_seconds,
        idle_timeout_seconds=cfg.idle_timeout_seconds,
        max_retries=cfg.max_retries,
        on_token=_emit_token if cfg.streaming else None,
        get_litellm_fn=_get_litellm,
        provider=resolved.get("provider"),
        node_label="litellm_llm",
        usage_recorder=recorder if callable(recorder) else None,
        resolved_origin=resolved.get("origin"),
    )

    return {"answer": full_answer}
