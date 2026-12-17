"""Graph JSON schema — the serializable graph definition.

This is what gets saved to disk, loaded by the CLI, and stored per run.
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

from collections import deque
from typing import Any

from pydantic import BaseModel, Field


class GraphNode(BaseModel):
    """One node instance on the canvas."""

    id: str = Field(..., description="Unique instance id on this canvas")
    type: str = Field(..., description="Node type id (references NodeManifest.id)")
    config: dict[str, Any] = Field(default_factory=dict)
    position: dict[str, float] = Field(
        default_factory=dict,
        description="Canvas position {x, y}",
    )


class GraphEdge(BaseModel):
    """A connection from one output port to one input port."""

    source_node: str
    source_port: str
    target_node: str
    target_port: str


class GraphDefinition(BaseModel):
    """The complete canvas graph, serializable as JSON."""

    id: str = Field(..., description="Graph id")
    name: str = Field(default="Untitled")
    nodes: list[GraphNode] = Field(default_factory=list)
    edges: list[GraphEdge] = Field(default_factory=list)


def compute_downstream_nodes(graph: GraphDefinition, start_node_id: str) -> set[str]:
    """Return *start_node_id* plus every node reachable downstream along edges."""
    node_ids = {n.id for n in graph.nodes}
    if start_node_id not in node_ids:
        raise ValueError(f"Node {start_node_id!r} not found in graph.")

    adjacency: dict[str, list[str]] = {nid: [] for nid in node_ids}
    for edge in graph.edges:
        if edge.source_node in adjacency and edge.target_node in node_ids:
            adjacency[edge.source_node].append(edge.target_node)

    visited: set[str] = {start_node_id}
    queue: deque[str] = deque([start_node_id])
    while queue:
        current = queue.popleft()
        for nxt in adjacency.get(current, ()):
            if nxt not in visited:
                visited.add(nxt)
                queue.append(nxt)
    return visited
