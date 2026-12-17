"""Prompt template node — formats query and retrieved context into messages.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field

from engine.contracts import PortType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext


class PromptTemplateConfig(BaseModel):
    system_prompt: str = Field(
        default=(
            "You are a helpful assistant. "
            "Use the following context to answer the question:\n{context}"
        ),
        description="System prompt format string with optional {context} placeholder",
    )
    user_template: str = Field(
        default="{query}",
        description="User message template with {query} placeholder",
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
    system_content = cfg.system_prompt.replace("{context}", context_str)
    user_content = cfg.user_template.replace("{query}", query)

    messages = [
        {"role": "system", "content": system_content},
        {"role": "user", "content": user_content},
    ]

    return {"messages": messages}
