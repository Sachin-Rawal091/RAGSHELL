"""Run event types.

Streaming and cancellation are designed in from phase 0 (hard rule 12).
LangChain and LangGraph must NEVER be imported here.
"""

from __future__ import annotations

import enum
from datetime import datetime, timezone
from typing import Any

from pydantic import BaseModel, Field


class RunEventType(str, enum.Enum):
    """All run event types, streamed to the UI via WebSocket / CLI."""

    STARTED = "started"
    PROGRESS = "progress"
    TOKEN = "token"
    ERROR = "error"
    FINISHED = "finished"


class RunEvent(BaseModel):
    """A single event emitted during a graph run."""

    type: RunEventType
    node_id: str | None = None
    data: Any = None
    seq: int | None = None
    timestamp: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
