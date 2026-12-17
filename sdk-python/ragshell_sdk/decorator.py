"""Decorator and zero-dependency manifest/schema extraction for wrapped Python RAG nodes."""

from __future__ import annotations

import dataclasses
import hashlib
import inspect
import queue
import re
import threading
import typing
from dataclasses import dataclass, field
from typing import Any, Callable


@dataclass
class PortSpec:
    """Typed port descriptor matching Ragshell NodeManifest."""

    name: str
    type: str
    required: bool = True

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "type": self.type, "required": self.required}


class NodeContext:
    """Execution context passed to wrapped node functions for streaming and cancel checks."""

    def __init__(
        self,
        *,
        run_id: str = "",
        node_id: str = "",
        cancel_event: threading.Event | None = None,
        event_queue: queue.Queue[dict[str, Any]] | None = None,
    ) -> None:
        self.run_id = run_id
        self.node_id = node_id
        self._cancel_event = cancel_event or threading.Event()
        self._event_queue = event_queue

    def progress(self, message: str) -> None:
        """Emit a progress status update streamed live into Trace."""
        if self._event_queue is not None:
            self._event_queue.put({"type": "progress", "data": str(message)})

    def token(self, chunk: str) -> None:
        """Emit an incremental output token chunk."""
        if self._event_queue is not None:
            self._event_queue.put({"type": "token", "data": str(chunk)})

    def is_cancelled(self) -> bool:
        """Return True if the host engine requested cancellation via POST /cancel."""
        return self._cancel_event.is_set()


@dataclass
class NodeSpec:
    """Metadata bound to a wrapped callable by :func:`node`."""

    fn: Callable[..., Any]
    manifest: dict[str, Any]
    code_hash: str
    uses_inputs_dict: bool = True
    wants_ctx: bool = True
    default_config: dict[str, Any] = field(default_factory=dict)


def _normalize_port(
    port: PortSpec | dict[str, Any], default_required: bool = True
) -> dict[str, Any]:
    if isinstance(port, PortSpec):
        return port.to_dict()
    if isinstance(port, dict):
        return {
            "name": str(port["name"]),
            "type": str(port["type"]),
            "required": bool(port.get("required", default_required)),
        }
    raise TypeError(f"Unsupported port definition: {port!r}")


def _safe_type_hints(target: Any) -> dict[str, Any]:
    """Resolve type hints safely, tolerating local/unresolvable forward refs."""
    try:
        return typing.get_type_hints(target)
    except Exception:
        return {}


def _unwrap_optional_str(raw: str) -> str:
    """Strip ``Optional[...]`` or ``| None`` / ``None |`` from a string annotation."""
    s = raw.strip()
    if s.startswith("Optional[") and s.endswith("]"):
        return s[len("Optional[") : -1].strip()
    if s.startswith("typing.Optional[") and s.endswith("]"):
        return s[len("typing.Optional[") : -1].strip()
    if "|" in s:
        parts = [p.strip() for p in s.split("|") if p.strip() not in ("None", "NoneType")]
        if len(parts) == 1:
            return parts[0]
    return s


def _python_type_to_json_schema(ann: Any) -> dict[str, Any]:
    if ann is inspect.Parameter.empty or ann is Any:
        return {"type": "string"}
    if isinstance(ann, str):
        cleaned = _unwrap_optional_str(ann)
        low = cleaned.lower()
        if low in ("bool", "builtins.bool"):
            return {"type": "boolean"}
        if low in ("int", "builtins.int"):
            return {"type": "integer"}
        if low in ("float", "builtins.float"):
            return {"type": "number"}
        if low in ("str", "builtins.str", "any", "typing.any"):
            return {"type": "string"}
        list_match = re.match(r"^(?:typing\.)?(?:list|sequence)\[(.+)\]$", cleaned, re.IGNORECASE)
        if low in ("list", "builtins.list", "typing.list"):
            return {"type": "array", "items": {"type": "string"}}
        if list_match:
            return {"type": "array", "items": _python_type_to_json_schema(list_match.group(1))}
        if low.startswith(("dict", "typing.dict", "mapping", "typing.mapping")):
            return {"type": "object"}
        return {"type": "string"}

    origin = typing.get_origin(ann)
    args = typing.get_args(ann)
    # Unwrap Optional[T] / T | None (handles both typing.Union and types.UnionType)
    if args and any(a is type(None) for a in args):
        non_none = [a for a in args if a is not type(None)]
        if len(non_none) == 1:
            return _python_type_to_json_schema(non_none[0])

    if ann is bool:
        return {"type": "boolean"}
    if ann is int:
        return {"type": "integer"}
    if ann is float:
        return {"type": "number"}
    if ann is str:
        return {"type": "string"}
    if ann is list or origin is list:
        item_schema = _python_type_to_json_schema(args[0]) if args else {"type": "string"}
        return {"type": "array", "items": item_schema}
    if ann is dict or origin is dict:
        return {"type": "object"}
    return {"type": "string"}


def _schema_from_config_model(config_model: Any) -> dict[str, Any] | None:
    if config_model is None:
        return None
    # Pydantic v2
    if hasattr(config_model, "model_json_schema") and callable(config_model.model_json_schema):
        return dict(config_model.model_json_schema())
    # Pydantic v1
    if hasattr(config_model, "schema") and callable(config_model.schema):
        return dict(config_model.schema())
    # Stdlib dataclass
    if dataclasses.is_dataclass(config_model):
        hints = _safe_type_hints(config_model)
        properties: dict[str, Any] = {}
        required: list[str] = []
        for f in dataclasses.fields(config_model):
            ann = hints.get(f.name, f.type)
            prop = _python_type_to_json_schema(ann)
            if f.default is not dataclasses.MISSING:
                prop["default"] = f.default
            elif f.default_factory is not dataclasses.MISSING:
                prop["default"] = f.default_factory()
            else:
                required.append(f.name)
            properties[f.name] = prop
        schema: dict[str, Any] = {
            "title": getattr(config_model, "__name__", "Config"),
            "type": "object",
            "properties": properties,
        }
        if required:
            schema["required"] = required
        return schema
    return None


def _compute_code_hash(fn: Callable[..., Any]) -> str:
    try:
        src = inspect.getsource(fn)
    except (OSError, TypeError):
        src = f"{fn.__module__}.{fn.__qualname__}"
    return hashlib.sha256(src.encode("utf-8")).hexdigest()[:16]


def build_manifest(
    fn: Callable[..., Any],
    *,
    id: str | None = None,
    category: str = "wrapper",
    inputs: list[PortSpec | dict[str, Any]] | None = None,
    outputs: list[PortSpec | dict[str, Any]] | None = None,
    config_model: Any = None,
    config_schema: dict[str, Any] | None = None,
    cacheable: bool = False,
    capabilities: list[str] | None = None,
) -> NodeSpec:
    """Build a :class:`NodeSpec` and Ragshell-compatible NodeManifest dictionary."""
    node_id = (id or fn.__name__).strip()
    sig = inspect.signature(fn)
    fn_hints = _safe_type_hints(fn)
    param_names = list(sig.parameters.keys())
    uses_inputs_dict = "inputs" in sig.parameters
    wants_ctx = "ctx" in sig.parameters

    in_ports = (
        [_normalize_port(p, default_required=True) for p in inputs]
        if inputs is not None
        else [{"name": "query", "type": "Query", "required": True}]
    )
    out_ports = (
        [_normalize_port(p, default_required=False) for p in outputs]
        if outputs is not None
        else [{"name": "answer", "type": "Answer", "required": False}]
    )

    resolved_schema = config_schema or _schema_from_config_model(config_model)
    default_cfg: dict[str, Any] = {}
    if resolved_schema is None:
        properties: dict[str, Any] = {}
        input_port_names = {p["name"] for p in in_ports}
        for name, param in sig.parameters.items():
            if name in ("inputs", "config", "ctx") or name in input_port_names:
                continue
            if param.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
                continue
            ann = fn_hints.get(name, param.annotation)
            prop = _python_type_to_json_schema(ann)
            if param.default is not inspect.Parameter.empty:
                prop["default"] = param.default
                default_cfg[name] = param.default
            properties[name] = prop
        resolved_schema = {
            "title": f"{node_id}Config",
            "type": "object",
            "properties": properties,
        }

    code_hash = _compute_code_hash(fn)
    manifest = {
        "id": node_id,
        "category": category,
        "inputs": in_ports,
        "outputs": out_ports,
        "config_schema": resolved_schema,
        "capabilities": capabilities if capabilities is not None else ["external", "isolated"],
        "cacheable": bool(cacheable),
        "code_hash": code_hash,
    }
    return NodeSpec(
        fn=fn,
        manifest=manifest,
        code_hash=code_hash,
        uses_inputs_dict=uses_inputs_dict,
        wants_ctx=(wants_ctx or "ctx" in param_names),
        default_config=default_cfg,
    )


def node(
    id: str | None = None,
    *,
    category: str = "wrapper",
    inputs: list[PortSpec | dict[str, Any]] | None = None,
    outputs: list[PortSpec | dict[str, Any]] | None = None,
    config_model: Any = None,
    config_schema: dict[str, Any] | None = None,
    cacheable: bool = False,
    capabilities: list[str] | None = None,
) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """Mark a Python function as a Ragshell-wrappable RAG node.

    Defaults ``cacheable=False`` (Decision P4-D6) so wrapped external logic never
    returns stale outputs unless explicitly declared pure with ``cacheable=True``.
    """

    def _decorator(fn: Callable[..., Any]) -> Callable[..., Any]:
        spec = build_manifest(
            fn,
            id=id,
            category=category,
            inputs=inputs,
            outputs=outputs,
            config_model=config_model,
            config_schema=config_schema,
            cacheable=cacheable,
            capabilities=capabilities,
        )
        setattr(fn, "__ragshell_node__", spec)
        return fn

    return _decorator
