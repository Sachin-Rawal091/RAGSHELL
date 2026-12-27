"""Node registry — register a node from its manifest, look it up, export all.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import importlib
import threading
from typing import Any, Awaitable, Callable

from engine.events import RunEvent
from engine.manifest import NodeManifest

# The node run function signature:
#   async def run(inputs, config, ctx) -> dict[str, Any]
# ``ctx`` provides an event emitter and the run id.


class RunContext:
    """Execution context passed to every node's ``run`` function."""

    def __init__(
        self,
        run_id: str,
        node_id: str,
        emit: Callable[[RunEvent], None],
        store: Any = None,
        runtime_secrets: dict[str, str] | None = None,
        iteration: int = 1,
        default_lancedb_uri: str = ".ragshell/lancedb",
        workflow_id: str | None = None,
    ) -> None:
        self.run_id = run_id
        self.node_id = node_id
        self._emit = emit
        self.store = store
        self.runtime_secrets: dict[str, str] = runtime_secrets or {}
        self.iteration: int = max(1, int(iteration))
        self.default_lancedb_uri: str = default_lancedb_uri
        self.workflow_id: str | None = workflow_id
        self._usage_records: list[Any] = []
        self._usage_lock = threading.Lock()

    def emit(self, event: RunEvent) -> None:
        self._emit(event)

    def record_usage(self, record: Any) -> None:
        """Record a provider/LLM usage entry scoped strictly to this node invocation."""
        with self._usage_lock:
            self._usage_records.append(record)

    def get_usage_records(self) -> list[Any]:
        """Return a snapshot of usage records accumulated during this node invocation."""
        with self._usage_lock:
            return list(self._usage_records)

    def resolve_provider(
        self,
        *,
        provider_profile: str | None,
        model: str,
        explicit_api_base: str | None = None,
    ) -> dict[str, str | None]:
        """Resolve effective provider connection and in-memory key for this node."""
        from engine.providers import resolve_provider_connection

        return resolve_provider_connection(
            provider_profile=provider_profile,
            model=model,
            explicit_api_base=explicit_api_base,
            store=self.store,
            runtime_secrets=self.runtime_secrets,
        )

    def resolve_provider_details(
        self,
        *,
        provider_profile: str | None,
        model: str,
        explicit_api_base: str | None = None,
    ) -> dict[str, Any]:
        """Resolve provider connection along with verified endpoint origin metadata."""
        from engine.providers import resolve_provider_connection_details

        return resolve_provider_connection_details(
            provider_profile=provider_profile,
            model=model,
            explicit_api_base=explicit_api_base,
            store=self.store,
            runtime_secrets=self.runtime_secrets,
        )


# Type alias for the node run function.
NodeRunFn = Callable[[dict[str, Any], dict[str, Any], RunContext], Awaitable[dict[str, Any]]]


class NodeRegistry:
    """Singleton-style registry: maps node type ids to manifests and run functions."""

    def __init__(self) -> None:
        self._manifests: dict[str, NodeManifest] = {}
        self._run_fns: dict[str, NodeRunFn] = {}

    def register(
        self, manifest: NodeManifest, run_fn: NodeRunFn, *, overwrite: bool = False
    ) -> None:
        """Register a node type.  Raises on duplicate id unless *overwrite* is True."""
        if manifest.id in self._manifests and not overwrite:
            raise ValueError(f"Node type already registered: {manifest.id!r}")
        self._manifests[manifest.id] = manifest
        self._run_fns[manifest.id] = run_fn

    def unregister(self, node_type_id: str) -> bool:
        """Remove *node_type_id* from the registry if present."""
        existed = node_type_id in self._manifests
        self._manifests.pop(node_type_id, None)
        self._run_fns.pop(node_type_id, None)
        return existed

    def get_manifest(self, node_type_id: str) -> NodeManifest:
        """Return the manifest for *node_type_id* or raise ``KeyError``."""
        return self._manifests[node_type_id]

    def get_run_fn(self, node_type_id: str) -> NodeRunFn:
        """Return the run function for *node_type_id* or raise ``KeyError``."""
        return self._run_fns[node_type_id]

    def all_manifests(self) -> list[NodeManifest]:
        """Export every registered manifest (used by ``GET /nodes``)."""
        return list(self._manifests.values())

    def __contains__(self, node_type_id: str) -> bool:
        return node_type_id in self._manifests


def lazy_import_attr(
    mod_globals: dict[str, Any],
    attr_name: str,
    module_path: str | None = None,
) -> Any:
    """Lazily import *module_path* once and cache it under *attr_name* in *mod_globals*."""
    mod = mod_globals.get(attr_name)
    if mod is None:
        mod = importlib.import_module(module_path or attr_name)
        mod_globals[attr_name] = mod
    return mod
