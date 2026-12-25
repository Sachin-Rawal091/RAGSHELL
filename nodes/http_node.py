"""HTTP Request Node — async REST/API connector with RAM-only secrets & DNS-pinned SSRF guard.

Security guarantees:
- ${SECRET:ref} and ${ENV:var} resolved strictly in RAM; redacted from errors.
- DNS resolved once per hop via socket.getaddrinfo; IPv4-mapped IPv6 normalized;
  cloud metadata (169.254.0.0/16, fe80::/10, 0.0.0.0/8) always blocked;
  RFC1918 private LAN requires allow_private_network=True;
  loopback allowed for local LLM servers while blocking RAGSHELL_ENGINE_PORT.
- Connects directly to the validated pinned IP (stopping DNS rebinding TOCTOU).
- Redirects disabled by default (max 3 hops when enabled, re-checking SSRF on each hop).
- Streaming byte counter rejects payloads above max_response_bytes (default 2 MiB).

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import json
import re
import urllib.parse
from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field

from engine.contracts import PortType
from engine.manifest import NodeCategory, NodeManifest, PortDef
from engine.registry import RunContext
from engine.security import (
    normalize_origin,
    open_pinned_stream,
    redact_secrets,
    resolve_secret_headers_with_keys,
    validate_and_pin_url,
)

__all__ = [
    "HTTPNodeConfig",
    "HTTP_NODE_MANIFEST",
    "http_node_run",
    "validate_and_pin_url",
]

_MAX_REDIRECT_HOPS = 3
_SAFE_REDIRECT_HEADERS = frozenset(
    {
        "accept",
        "accept-encoding",
        "accept-language",
        "content-type",
        "user-agent",
    }
)


class HTTPNodeConfig(BaseModel):
    """Configuration for ``http_node``."""

    url: str = Field(
        default="http://127.0.0.1:11434/api/tags",
        description="Target HTTP/HTTPS URL",
    )
    method: Literal["GET", "POST", "PUT", "DELETE"] = Field(default="POST")
    headers_json: str = Field(
        default="{}",
        description="JSON header map supporting ${SECRET:ref} and ${ENV:VAR} placeholders",
    )
    body_template: str = Field(
        default='{"query": "{query}"}',
        description="Body template (GET ignores body); placeholders {query}, {answer}, {context}",
    )
    response_path: str = Field(
        default="",
        description="Optional dot/index path into JSON response (e.g. choices.0.message.content)",
    )
    response_port: Literal["answer", "context", "query", "chunks"] = Field(default="answer")
    timeout_seconds: float = Field(default=10.0, ge=0.5, le=120.0)
    max_response_bytes: int = Field(
        default=2_097_152,
        ge=1024,
        le=10_485_760,
        description="Streaming response limit in bytes (default 2 MiB)",
    )
    follow_redirects: bool = Field(default=False)
    allow_private_network: bool = Field(default=False)


HTTP_NODE_MANIFEST = NodeManifest(
    id="http_node",
    category=NodeCategory.IO,
    inputs=[
        PortDef(name="query", type=PortType.QUERY, required=False),
        PortDef(name="context", type=PortType.CONTEXT, required=False),
        PortDef(name="answer", type=PortType.ANSWER, required=False),
    ],
    outputs=[
        PortDef(name="answer", type=PortType.ANSWER, required=False),
        PortDef(name="context", type=PortType.CONTEXT, required=False),
        PortDef(name="query", type=PortType.QUERY, required=False),
        PortDef(name="chunks", type=PortType.CHUNKS, required=False),
    ],
    config_schema=HTTPNodeConfig.model_json_schema(),
    capabilities=["network", "http", "secrets-ram-only"],
    cacheable=False,
)


def _extract_json_path(data: Any, path: str) -> Any:
    cur = data
    if not path.strip():
        return cur
    for part in path.split("."):
        part = part.strip()
        if isinstance(cur, list) and part.isdigit():
            idx = int(part)
            if 0 <= idx < len(cur):
                cur = cur[idx]
            else:
                return None
        elif isinstance(cur, dict):
            cur = cur.get(part)
        else:
            return None
    return cur


_BODY_PLACEHOLDER_RE = re.compile(r'("?)(\{([A-Za-z_][A-Za-z0-9_]*)\})("?)')


def _render_body_template(
    template: str,
    inputs: dict[str, Any],
    *,
    content_type: str = "",
) -> str:
    stripped = template.lstrip()
    is_json_body = stripped.startswith("{") or stripped.startswith("[")
    ct_lower = (content_type or "").lower()
    is_form = "application/x-www-form-urlencoded" in ct_lower
    is_xml = "xml" in ct_lower

    def _sub(match: re.Match[str]) -> str:
        q_open, _full, key, q_close = match.groups()
        has_val = key in inputs
        if is_json_body:
            if not has_val:
                return f"{q_open}{q_close}" if (q_open and q_close) else "null"
            val = inputs[key]
            if q_open and q_close:
                inner = json.dumps(val) if isinstance(val, (dict, list)) else str(val)
                return json.dumps(inner)
            if q_open or q_close:
                # Embedded inside a larger JSON string literal: escape inner chars only.
                raw_s = json.dumps(val) if isinstance(val, (dict, list)) else str(val)
                escaped_inner = json.dumps(raw_s)[1:-1]
                return f"{q_open}{escaped_inner}{q_close}"
            if isinstance(val, (dict, list, bool, int, float)):
                return json.dumps(val)
            return json.dumps(str(val))
        raw_val = inputs[key] if has_val else ""
        val_str = (
            json.dumps(raw_val)
            if (has_val and isinstance(raw_val, (dict, list)))
            else str(raw_val)
        )
        if is_form:
            val_str = urllib.parse.quote_plus(val_str)
        elif is_xml:
            val_str = (
                val_str.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
                .replace('"', "&quot;")
                .replace("'", "&apos;")
            )
        return f"{q_open}{val_str}{q_close}"

    return _BODY_PLACEHOLDER_RE.sub(_sub, template)


async def http_node_run(
    inputs: dict[str, Any],
    config: dict[str, Any],
    ctx: RunContext,
    *,
    _transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """Execute an SSRF-safe, byte-capped HTTP request and map response to output port."""
    cfg = HTTPNodeConfig(**(config or {}))
    headers, secret_values, secret_header_keys = resolve_secret_headers_with_keys(
        cfg.headers_json, ctx.runtime_secrets
    )

    method = cfg.method.upper()
    content: bytes | None = None
    if method != "GET":
        ct_val = next((v for k, v in headers.items() if k.lower() == "content-type"), "")
        rendered = _render_body_template(cfg.body_template, inputs, content_type=ct_val)
        content = rendered.encode("utf-8")
        if not ct_val:
            stripped = rendered.lstrip()
            if stripped.startswith("{") or stripped.startswith("["):
                headers["Content-Type"] = "application/json"

    current_url = cfg.url
    hops = 0

    try:
        async with httpx.AsyncClient(
            timeout=cfg.timeout_seconds,
            follow_redirects=False,
            trust_env=False,
            transport=_transport,
        ) as client:
            while True:
                prev_origin = normalize_origin(current_url)
                ctx_mgr, resp = await open_pinned_stream(
                    client,
                    method,
                    current_url,
                    headers,
                    content,
                    cfg.allow_private_network,
                )
                try:
                    if resp.status_code in (301, 302, 303, 307, 308) and resp.headers.get(
                        "location"
                    ):
                        if not cfg.follow_redirects:
                            raise PermissionError(
                                f"HTTP redirect blocked (status {resp.status_code}; "
                                "follow_redirects=False)"
                            )
                        if hops >= _MAX_REDIRECT_HOPS:
                            raise ValueError(
                                f"HTTP redirect limit exceeded (max {_MAX_REDIRECT_HOPS})"
                            )
                        next_url = urllib.parse.urljoin(current_url, resp.headers["location"])
                        next_origin = normalize_origin(next_url)
                        if next_origin is None:
                            raise ValueError(f"Invalid redirect target URL: {next_url!r}")
                        if prev_origin and prev_origin[0] == "https" and next_origin[0] != "https":
                            raise PermissionError(
                                "Blocked HTTPS-to-HTTP scheme downgrade on redirect"
                            )
                        if next_origin != prev_origin:
                            headers = {
                                hk: hv
                                for hk, hv in headers.items()
                                if (
                                    hk.lower() in _SAFE_REDIRECT_HEADERS
                                    and hk.lower() not in secret_header_keys
                                )
                            }
                        current_url = next_url
                        hops += 1
                        if resp.status_code == 303:
                            method = "GET"
                            content = None
                        continue

                    resp.raise_for_status()
                    buf = bytearray()
                    async for chunk in resp.aiter_bytes():
                        buf.extend(chunk)
                        if len(buf) > cfg.max_response_bytes:
                            raise ValueError(
                                f"HTTP response exceeded max_response_bytes "
                                f"({cfg.max_response_bytes})"
                            )
                    raw_text = redact_secrets(
                        bytes(buf).decode("utf-8", errors="replace"),
                        secret_values,
                    )
                    break
                finally:
                    await ctx_mgr.__aexit__(None, None, None)
    except httpx.HTTPStatusError as exc:
        msg = redact_secrets(str(exc), secret_values)
        sanitized_req = httpx.Request(exc.request.method, str(exc.request.url))
        sanitized_resp = httpx.Response(exc.response.status_code, request=sanitized_req)
        raise httpx.HTTPStatusError(msg, request=sanitized_req, response=sanitized_resp) from None
    except httpx.RequestError as exc:
        msg = redact_secrets(str(exc), secret_values)
        raise RuntimeError(msg) from None
    except Exception as exc:
        msg = redact_secrets(str(exc), secret_values)
        try:
            raise type(exc)(msg) from None
        except TypeError:
            raise RuntimeError(msg) from None

    extracted: Any = raw_text
    try:
        parsed_json = json.loads(raw_text)
        extracted = _extract_json_path(parsed_json, cfg.response_path)
    except json.JSONDecodeError:
        if cfg.response_path.strip():
            extracted = None

    port_name = cfg.response_port
    if port_name in ("context", "chunks"):
        if isinstance(extracted, list):
            return {port_name: extracted}
        if isinstance(extracted, dict):
            return {port_name: [extracted]}
        return {port_name: [{"text": str(extracted or "")}]}
    return {port_name: extracted if isinstance(extracted, str) else json.dumps(extracted)}
