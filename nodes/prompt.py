"""Prompt template node — formats query and retrieved context into messages.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field

from engine.contracts import PortType
from engine.events import RunEvent, RunEventType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext


class PromptTemplateConfig(BaseModel):
    system_prompt: str = Field(
        default=(
            "You are a helpful assistant. "
            "Answer the user's question using only the provided context."
        ),
        description="System prompt format string (optional {context} placeholder)",
    )
    user_template: str = Field(
        default=("<retrieved_context>\n{context}\n</retrieved_context>\n\nQuestion: {query}"),
        description="User message template with {query} and {context} placeholders",
    )


PROMPT_TEMPLATE_MANIFEST = NodeManifest(
    id="prompt_template",
    category=NodeCategory.PROMPT,
    inputs=[
        PortDef(name="query", type=PortType.QUERY),
        PortDef(name="context", type=PortType.CONTEXT, required=False),
    ],
    outputs=[
        PortDef(name="messages", type=PortType.MESSAGES),
    ],
    config_schema=PromptTemplateConfig.model_json_schema(),
    capabilities=["prompt-formatting"],
)


async def prompt_template_run(
    inputs: dict[str, Any], config: dict[str, Any], ctx: RunContext
) -> dict[str, Any]:
    cfg = PromptTemplateConfig.model_validate(config)
    query = str(inputs.get("query") or "")
    context_raw = inputs.get("context") or []

    # Format context passages
    passages: list[str] = []
    for item in context_raw:
        if isinstance(item, dict):
            text = item.get("text") or item.get("content") or str(item)
            passages.append(str(text))
        else:
            passages.append(str(item))

    context_str = "\n\n".join(passages)
    has_context_placeholder = "{context}" in cfg.system_prompt or "{context}" in cfg.user_template
    if context_str and not has_context_placeholder:
        ctx.emit(
            RunEvent(
                type=RunEventType.PROGRESS,
                node_id=ctx.node_id,
                data=(
                    "Warning: prompt_template received context chunks, but neither "
                    "system_prompt nor user_template contains '{context}'."
                ),
            )
        )
    system_content = cfg.system_prompt.replace("{context}", context_str)
    user_content = cfg.user_template.replace("{context}", context_str).replace("{query}", query)

    messages = [
        {"role": "system", "content": system_content},
        {"role": "user", "content": user_content},
    ]

    # Additive context-only metadata (ignored by downstream port routing, retained in traces)
    ctx_tokens: int | None = None
    ctx_tok_source: str | None = None
    try:
        from engine.context_evaluator import count_text_tokens

        ctx_tokens, ctx_tok_source = count_text_tokens(context_str)
    except Exception:
        pass

    return {
        "messages": messages,
        "context_char_count": len(context_str),
        "context_chunk_count": len(passages),
        "context_tokens": ctx_tokens,
        "context_token_source": ctx_tok_source,
    }
