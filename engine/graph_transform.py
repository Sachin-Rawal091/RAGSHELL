"""Pure graph transformation and bypass pass-through utilities.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

from engine.manifest import NodeManifest

BYPASS_CONFIG_KEY = "__bypass__"
_NON_BYPASSABLE_IDS = frozenset({"output", "router_node", "loop_node"})


class GraphTransformError(ValueError):
    """Raised when a bypass mapping or graph swap operation is invalid."""


def compute_bypass_port_mapping(manifest: NodeManifest) -> dict[str, str]:
    """Map each output port to a unique required input port for pass-through bypass.

    Raises :class:`GraphTransformError` if *manifest* is terminal, a control-flow
    controller, or any output port lacks an unambiguous required input port of the same type.
    """
    caps = set(manifest.capabilities or [])
    if manifest.id in _NON_BYPASSABLE_IDS or "control-flow" in caps or not manifest.outputs:
        raise GraphTransformError(
            f"Node '{manifest.id}' is not a shape-preserving pass-through node and "
            "cannot be bypassed"
        )

    mapping: dict[str, str] = {}
    for out_port in manifest.outputs:
        matching_required = [p for p in manifest.inputs if p.type == out_port.type and p.required]
        if len(matching_required) != 1:
            raise GraphTransformError(
                f"Node type '{manifest.id}' cannot be bypassed: output port '{out_port.name}' "
                f"({out_port.type.value}) requires exactly one required matching-type input port "
                f"(found {len(matching_required)})"
            )
        mapping[out_port.name] = matching_required[0].name
    return mapping


def is_bypassable_manifest(manifest: NodeManifest) -> bool:
    """Return True if *manifest* supports shape-preserving ``__bypass__`` pass-through."""
    try:
        compute_bypass_port_mapping(manifest)
        return True
    except GraphTransformError:
        return False
