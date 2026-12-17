"""Node manifest and port definitions.

Defines the structure every node type must declare: its ports,
config schema, category, and capabilities.
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import enum
from typing import Any

from pydantic import BaseModel, Field

from engine.contracts import PortType

# ---------------------------------------------------------------------------
# Node category
# ---------------------------------------------------------------------------


class NodeCategory(str, enum.Enum):
    LOADER = "loader"
    CHUNKER = "chunker"
    EMBEDDER = "embedder"
    STORE = "store"
    RETRIEVER = "retriever"
    LLM = "llm"
    PROMPT = "prompt"
    IO = "io"
    WRAPPER = "wrapper"


# ---------------------------------------------------------------------------
# Port definition
# ---------------------------------------------------------------------------


class PortDef(BaseModel):
    """One named, typed port on a node."""

    name: str
    type: PortType
    required: bool = True


# ---------------------------------------------------------------------------
# Node manifest
# ---------------------------------------------------------------------------


class NodeManifest(BaseModel):
    """The static declaration of a node type.

    ``config_schema`` is the JSON Schema exported from the node's
    Pydantic config model.  The UI renders dynamic forms from it.
    """

    id: str = Field(..., description="Unique node type id")
    category: NodeCategory
    inputs: list[PortDef] = Field(default_factory=list)
    outputs: list[PortDef] = Field(default_factory=list)
    config_schema: dict[str, Any] = Field(
        default_factory=dict,
        description="JSON Schema from the node's Pydantic config model",
    )
    capabilities: list[str] = Field(
        default_factory=list,
        description="Tags: streaming, json-mode, tool-calling, vision, etc.",
    )
    cacheable: bool = Field(
        default=True,
        description="Whether node outputs may be cached across runs cleanly",
    )
    code_hash: str | None = Field(
        default=None,
        description="Optional source/code version hash included in cache keys for external nodes",
    )
