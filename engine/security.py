"""Centralized security primitives: trust hashing, origin matching, and risk inspection.

Expanded across Batches 0 and 1a–1c to cover SSRF pinning, open-handle path
confinement, and child environment allowlisting without importing LangGraph/LangChain.
"""

from __future__ import annotations

import ctypes
import fnmatch
import hashlib
import ipaddress
import json
import os
import re
import socket
import stat
import sys
import urllib.parse
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx

from engine.paths import DEFAULT_LANCEDB_SENTINEL

TRUSTED = "trusted"
UNTRUSTED = "untrusted"

_RESOURCE_ID_RE = re.compile(r"^[a-zA-Z0-9_.-]{1,128}$")
_FILTER_COL_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_.]*$")
_PLACEHOLDER_RE = re.compile(r"\$\{(SECRET|ENV):([^}]+)\}")
_METADATA_V4_NET = ipaddress.ip_network("169.254.0.0/16")
_METADATA_V6_EXACT = ipaddress.ip_address("fd00:ec2::254")
_ZERO_V4_NET = ipaddress.ip_network("0.0.0.0/8")
_CGNAT_V4_NET = ipaddress.ip_network("100.64.0.0/10")
_TRANSLATED_V6_NETS = (
    ipaddress.ip_network("64:ff9b::/96"),
    ipaddress.ip_network("64:ff9b:1::/48"),
    ipaddress.ip_network("2002::/16"),
    ipaddress.ip_network("2001::/32"),
    ipaddress.ip_network("::/96"),
)

_ACTIVE_WORKER_PORTS: set[int] = set()


def register_active_worker_port(port: int) -> None:
    """Register a live wrapped-worker loopback port to block SSRF access."""
    if isinstance(port, int) and not isinstance(port, bool) and 1 <= port <= 65535:
        _ACTIVE_WORKER_PORTS.add(port)


def unregister_active_worker_port(port: int) -> None:
    """Remove a stopped wrapped-worker loopback port from the SSRF blocklist."""
    _ACTIVE_WORKER_PORTS.discard(port)


_PRIVILEGED_CONFIG_KEYS = (
    "folder_path",
    "file_path",
    "glob_pattern",
    "recursive",
    "include_extensions",
    "uri",
    "provider_profile",
    "model",
    "execution_mode",
    "api_base",
    "url",
    "method",
    "body_template",
    "follow_redirects",
    "headers_json",
    "headers",
    "allow_private_network",
    "code",
    "secret_refs",
    "custom_instruction",
    "expansion_terms",
    "pattern",
    "rule",
    "chunk_size",
    "chunk_overlap",
    "separators",
)


def normalize_origin(raw_url: str | None) -> tuple[str, str, int] | None:
    """Return lowercase ``(scheme, hostname, port)`` or ``None`` for invalid HTTP URLs."""
    text = (raw_url or "").strip()
    if not text:
        return None
    try:
        parsed = urlsplit(text)
    except Exception:
        return None

    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return None
    if parsed.username is not None or parsed.password is not None:
        return None

    hostname = (parsed.hostname or "").lower().rstrip(".")
    if not hostname:
        return None

    try:
        port = parsed.port
    except ValueError:
        return None
    if port is None:
        port = 443 if scheme == "https" else 80
    return (scheme, hostname, port)


def validate_resource_id(raw_id: str, *, label: str = "id") -> str:
    """Validate safe identifier strings (collection names, profile IDs, worker IDs, run IDs)."""
    cleaned = (raw_id or "").strip()
    if not cleaned or cleaned in (".", "..") or not _RESOURCE_ID_RE.match(cleaned):
        raise ValueError(
            f"Invalid {label} {raw_id!r}: must match ^[a-zA-Z0-9_.-]{{1,128}}$ and not '.' or '..'"
        )
    return cleaned


def validate_filter_column(column: str) -> str:
    """Validate LanceDB filter column identifiers against expression injection."""
    cleaned = (column or "").strip()
    if not cleaned or not _FILTER_COL_RE.match(cleaned):
        raise ValueError(f"Invalid filter column name {column!r}")
    return cleaned


@dataclass
class PinnedTarget:
    """Validated HTTP target with single-resolution IP pinning."""

    scheme: str
    original_host: str
    original_netloc: str
    port: int
    pinned_ip: str
    pinned_url: str
    validated_ips: list[str]
    is_ip_literal: bool = False


def is_ip_literal(hostname: str) -> bool:
    clean = hostname.strip("[]")
    try:
        ipaddress.ip_address(clean)
        return True
    except ValueError:
        return False


def build_pinned_url(scheme: str, ip_str: str, port: int, parsed: urllib.parse.SplitResult) -> str:
    host_literal = f"[{ip_str}]" if ":" in ip_str else ip_str
    default_port = 443 if scheme == "https" else 80
    pinned_netloc = host_literal if port == default_port else f"{host_literal}:{port}"
    return urllib.parse.urlunsplit((scheme, pinned_netloc, parsed.path or "/", parsed.query, ""))


def normalize_ip(raw_ip: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    clean = raw_ip.split("%", 1)[0].strip()
    ip_obj = ipaddress.ip_address(clean)
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        return ip_obj.ipv4_mapped
    return ip_obj


def get_blocked_engine_ports(extra_ports: set[int] | None = None) -> set[int]:
    ports = set(extra_ports or set())
    ports.update(_ACTIVE_WORKER_PORTS)
    engine_port_env = os.environ.get("RAGSHELL_ENGINE_PORT", "").strip()
    if engine_port_env.isdigit():
        ports.add(int(engine_port_env))
    return ports


def validate_resolved_ip(
    ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address,
    *,
    port: int,
    allow_private_network: bool,
    blocked_ports: set[int],
) -> None:
    if ip_obj == _METADATA_V6_EXACT:
        raise PermissionError(f"Blocked access to metadata/link-local IP: {ip_obj}")
    if isinstance(ip_obj, ipaddress.IPv6Address) and not ip_obj.is_loopback:
        for net in _TRANSLATED_V6_NETS:
            if ip_obj in net:
                raise PermissionError(f"Blocked translated IPv6 address {ip_obj} in {net}")
    if isinstance(ip_obj, ipaddress.IPv4Address):
        if ip_obj in _METADATA_V4_NET or ip_obj in _ZERO_V4_NET:
            raise PermissionError(f"Blocked access to metadata/reserved IP: {ip_obj}")
        if ip_obj in _CGNAT_V4_NET and not allow_private_network:
            raise PermissionError(f"Blocked CGNAT IP {ip_obj} (allow_private_network=False)")

    if ip_obj.is_loopback:
        if port in blocked_ports:
            raise PermissionError(f"Blocked HTTP request targeting engine loopback port {port}")
        return

    if ip_obj.is_link_local or ip_obj.is_multicast or ip_obj.is_unspecified or ip_obj.is_reserved:
        raise PermissionError(f"Blocked restricted/metadata IP address: {ip_obj}")

    if ip_obj.is_private and not allow_private_network:
        raise PermissionError(
            f"Blocked private network IP {ip_obj} "
            "(enable allow_private_network to permit LAN calls)"
        )


def _idna_encode_host(hostname: str) -> str:
    if is_ip_literal(hostname):
        return hostname.strip("[]")
    try:
        return hostname.encode("idna").decode("ascii")
    except UnicodeError as exc:
        raise ValueError(f"Invalid hostname {hostname!r}: {exc}") from exc


def validate_and_pin_url(
    url: str,
    *,
    allow_private_network: bool = False,
    blocked_ports: set[int] | None = None,
) -> PinnedTarget:
    """Resolve URL host once, validate all returned IPs, and return pinned connection target."""
    parsed = urllib.parse.urlsplit(url.strip())
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"Unsupported URL scheme {scheme!r}; only http and https are allowed")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("URLs containing username/password userinfo are not allowed")
    if "\\" in parsed.netloc:
        raise ValueError("URLs containing backslashes in host/netloc are not allowed")
    hostname = parsed.hostname
    if not hostname:
        raise ValueError("URL must specify a valid hostname")
    ascii_host = _idna_encode_host(hostname)

    port = parsed.port or (443 if scheme == "https" else 80)
    effective_blocked_ports = get_blocked_engine_ports(blocked_ports)

    try:
        addr_infos = socket.getaddrinfo(ascii_host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise ValueError(f"DNS resolution failed for {hostname!r}: {exc}") from exc

    if not addr_infos:
        raise ValueError(f"No IP addresses resolved for {hostname!r}")

    v4_ips: list[str] = []
    v6_ips: list[str] = []
    seen_ips: set[str] = set()
    for info in addr_infos:
        raw_addr = info[4][0]
        ip_obj = normalize_ip(raw_addr)
        validate_resolved_ip(
            ip_obj,
            port=port,
            allow_private_network=allow_private_network,
            blocked_ports=effective_blocked_ports,
        )
        ip_s = str(ip_obj)
        if ip_s not in seen_ips:
            seen_ips.add(ip_s)
            if isinstance(ip_obj, ipaddress.IPv4Address):
                v4_ips.append(ip_s)
            else:
                v6_ips.append(ip_s)

    validated_ips = v4_ips + v6_ips
    pinned_ip = validated_ips[0]
    default_port = 443 if scheme == "https" else 80
    pinned_url = build_pinned_url(scheme, pinned_ip, port, parsed)
    original_netloc = (
        f"[{ascii_host}]" if ":" in ascii_host and not ascii_host.startswith("[") else ascii_host
    )
    if port != default_port:
        original_netloc = f"{original_netloc}:{port}"

    return PinnedTarget(
        scheme=scheme,
        original_host=ascii_host,
        original_netloc=original_netloc,
        port=port,
        pinned_ip=pinned_ip,
        pinned_url=pinned_url,
        validated_ips=validated_ips,
        is_ip_literal=is_ip_literal(ascii_host),
    )


async def open_pinned_stream(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    headers: dict[str, str],
    content: bytes | None,
    allow_private_network: bool,
) -> tuple[Any, Any]:
    """Open a streaming HTTP request directly against pinned validated IPs."""
    parsed = urllib.parse.urlsplit(url.strip())
    target = validate_and_pin_url(url, allow_private_network=allow_private_network)
    # Strip caller-supplied Host overrides to prevent virtual-host spoofing.
    req_headers = {k: v for k, v in headers.items() if k.lower() != "host"}
    req_headers["Host"] = target.original_netloc
    extensions = (
        {"sni_hostname": target.original_host}
        if target.scheme == "https" and not target.is_ip_literal
        else {}
    )

    last_exc: Exception | None = None
    for idx, ip_str in enumerate(target.validated_ips):
        candidate_url = build_pinned_url(target.scheme, ip_str, target.port, parsed)
        try:
            ctx_mgr = client.stream(
                method,
                candidate_url,
                headers=req_headers,
                content=content,
                extensions=extensions,
            )
            resp = await ctx_mgr.__aenter__()
            return ctx_mgr, resp
        except httpx.ConnectError as exc:
            last_exc = exc
            if idx + 1 >= len(target.validated_ips):
                raise
    assert last_exc is not None
    raise last_exc


def extract_header_placeholder_refs(headers_json: str) -> list[str]:
    """Return sorted ``${SECRET:...}`` / ``${ENV:...}`` placeholder names without values."""
    try:
        parsed = json.loads(headers_json or "{}")
    except (ValueError, TypeError):
        return []
    if not isinstance(parsed, dict):
        return []
    refs: set[str] = set()
    for v in parsed.values():
        for match in _PLACEHOLDER_RE.finditer(str(v)):
            refs.add(f"${{{match.group(1)}:{match.group(2).strip()}}}")
    return sorted(refs)


def resolve_secret_headers_with_keys(
    headers_json: str,
    runtime_secrets: dict[str, str] | None,
) -> tuple[dict[str, str], list[str], set[str]]:
    """Resolve ``${SECRET:...}`` / ``${ENV:...}`` headers safely, returning keys used."""
    parsed = json.loads(headers_json or "{}")
    if not isinstance(parsed, dict):
        raise ValueError("headers_json must decode to a JSON object")

    secrets_map = runtime_secrets or {}
    secret_values: list[str] = []
    secret_header_keys: set[str] = set()
    resolved: dict[str, str] = {}

    def _replace(match: re.Match[str]) -> str:
        kind, key = match.group(1), match.group(2).strip()
        if kind == "SECRET":
            val = secrets_map.get(key)
            if not val:
                raise ValueError(f"Missing required secret reference '${{SECRET:{key}}}'")
        else:
            if _is_sensitive_env_name(key):
                raise PermissionError(
                    f"Blocked sensitive/control-plane environment variable '${{ENV:{key}}}' "
                    "in HTTP headers; use ${SECRET:...} for approved API keys."
                )
            val = os.environ.get(key)
            if val is None:
                raise ValueError(f"Missing required environment variable '${{ENV:{key}}}'")
        secret_values.append(val)
        return val

    for k, v in parsed.items():
        key_str = str(k)
        if "\r" in key_str or "\n" in key_str:
            raise ValueError(f"Header name contains invalid CR/LF character: {key_str!r}")
        raw_val = str(v)
        had_placeholder = bool(_PLACEHOLDER_RE.search(raw_val))
        val_str = _PLACEHOLDER_RE.sub(_replace, raw_val)
        if "\r" in val_str or "\n" in val_str:
            raise ValueError(f"Header {key_str!r} value contains invalid CR/LF character")
        if had_placeholder:
            secret_header_keys.add(key_str.lower())
        resolved[key_str] = val_str
    return resolved, secret_values, secret_header_keys


def resolve_secret_headers(
    headers_json: str,
    runtime_secrets: dict[str, str] | None,
) -> tuple[dict[str, str], list[str]]:
    """Parse *headers_json* and resolve ``${SECRET:...}`` / ``${ENV:...}`` strictly in RAM."""
    resolved, secret_values, _keys = resolve_secret_headers_with_keys(
        headers_json, runtime_secrets
    )
    return resolved, secret_values


def redact_secrets(text: str, secrets_list: list[str] | set[str]) -> str:
    """Replace exact runtime secret substrings in *text* with ``[REDACTED]``."""
    masked = text
    for s in sorted(set(secrets_list), key=len, reverse=True):
        if s:
            masked = masked.replace(s, "[REDACTED]")
    return masked


def _extract_graph_nodes(graph: Any) -> list[dict[str, Any]]:
    if hasattr(graph, "model_dump"):
        raw = graph.model_dump(mode="json")
    elif isinstance(graph, dict):
        raw = graph
    else:
        return []
    nodes = raw.get("nodes")
    return list(nodes) if isinstance(nodes, list) else []


def _extract_graph_edges(graph: Any) -> list[dict[str, Any]]:
    if hasattr(graph, "model_dump"):
        raw = graph.model_dump(mode="json")
    elif isinstance(graph, dict):
        raw = graph
    else:
        return []
    edges = raw.get("edges")
    return list(edges) if isinstance(edges, list) else []


def compute_workflow_trust_hash(
    graph: Any,
    *,
    worker_command_hashes: dict[str, str] | None = None,
) -> str:
    """Compute a deterministic SHA-256 hash over security-relevant graph fields.

    Includes canonicalized nodes, security-relevant config keys, and edges.
    Non-security UI metadata (such as node positions or display names) is excluded.
    """
    worker_hashes = worker_command_hashes or {}
    projected_nodes: list[dict[str, Any]] = []
    for node in _extract_graph_nodes(graph):
        if not isinstance(node, dict):
            continue
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        cfg = node.get("config") if isinstance(node.get("config"), dict) else {}
        sec_cfg: dict[str, Any] = {}
        for key in _PRIVILEGED_CONFIG_KEYS:
            val = cfg.get(key)
            if val is None or val == "" or val == {}:
                continue
            if key == "provider_profile" and str(val).strip().lower() == "auto":
                continue
            sec_cfg[key] = val
        entry: dict[str, Any] = {"id": nid, "type": ntype, "security_config": sec_cfg}
        if ntype in worker_hashes:
            entry["worker_command_hash"] = worker_hashes[ntype]
        projected_nodes.append(entry)

    projected_nodes.sort(key=lambda item: (item["id"], item["type"]))

    projected_edges: list[dict[str, str]] = []
    for edge in _extract_graph_edges(graph):
        if not isinstance(edge, dict):
            continue
        projected_edges.append(
            {
                "source": str(edge.get("source_node") or edge.get("source") or ""),
                "source_handle": str(edge.get("source_port") or edge.get("source_handle") or ""),
                "target": str(edge.get("target_node") or edge.get("target") or ""),
                "target_handle": str(edge.get("target_port") or edge.get("target_handle") or ""),
            }
        )
    projected_edges.sort(
        key=lambda e: (e["source"], e["source_handle"], e["target"], e["target_handle"])
    )

    canonical = json.dumps(
        {"nodes": projected_nodes, "edges": projected_edges},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def is_path_within_roots(candidate: Path, roots: list[Path]) -> bool:
    """Return True when resolved *candidate* lies inside any resolved root directory."""
    try:
        cand_resolved = candidate.resolve(strict=False)
    except OSError:
        return False
    for root in roots:
        try:
            root_resolved = root.resolve(strict=False)
            if cand_resolved == root_resolved or cand_resolved.is_relative_to(root_resolved):
                return True
        except OSError:
            continue
    return False


def get_workspace_data_root() -> Path:
    """Resolve the canonical default ``./data`` directory relative to the repo root."""
    cur = Path.cwd().resolve(strict=False)
    for anc in (cur, *cur.parents):
        if (anc / "pyproject.toml").is_file():
            return (anc / "data").resolve(strict=False)
    return (cur / "data").resolve(strict=False)


def collect_authorized_roots(
    store: Any = None,
    *,
    extra_roots: list[str | Path] | None = None,
    include_workspace_data: bool = True,
) -> list[Path]:
    """Build normalized directory/file roots authorized for filesystem & LanceDB access."""
    roots: list[Path] = []
    if store is not None and hasattr(store, "list_authorized_paths"):
        for rec in store.list_authorized_paths():
            p = rec.get("path_canon")
            if p:
                roots.append(Path(p).resolve(strict=False))
    env_roots = (os.environ.get("RAGSHELL_ALLOWED_ROOTS") or "").strip()
    if env_roots:
        for item in env_roots.split(os.pathsep):
            clean = item.strip()
            if clean:
                roots.append(Path(clean).expanduser().resolve(strict=False))
    if extra_roots:
        for extra in extra_roots:
            if extra is not None and str(extra).strip():
                roots.append(Path(str(extra)).expanduser().resolve(strict=False))
    if include_workspace_data:
        roots.append(get_workspace_data_root())
    return roots


def _is_lstat_reparse_or_symlink(path: Path) -> bool:
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    file_attrs = getattr(st, "st_file_attributes", 0)
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)
    return bool(sys.platform == "win32" and (file_attrs & reparse_flag))


def reject_reparse_or_symlink(
    path: Path,
    *,
    check_ancestors_within: list[Path] | None = None,
) -> None:
    """Reject symlinks and Windows NTFS junctions/reparse points on target & traversed nodes."""
    if _is_lstat_reparse_or_symlink(path):
        raise PermissionError(f"Blocked symlink or reparse point: {path}")

    if not check_ancestors_within:
        return

    norm_roots = [r.resolve(strict=False) for r in check_ancestors_within]
    cur = Path(os.path.abspath(str(path)))
    try:
        if cur.resolve(strict=False) in norm_roots:
            return
    except OSError:
        pass
    for parent in (cur.parent, *cur.parent.parents):
        try:
            if parent.resolve(strict=False) in norm_roots:
                break
        except OSError:
            pass
        if _is_lstat_reparse_or_symlink(parent):
            raise PermissionError(f"Blocked symlink or reparse point in path ancestor: {parent}")


def canonicalize_final_handle_path(fd: int) -> Path:
    """Resolve the true OS filesystem path of an already-open file descriptor."""
    if sys.platform == "win32":
        import msvcrt

        handle = msvcrt.get_osfhandle(fd)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        buf_size = 4096
        buf = ctypes.create_unicode_buffer(buf_size)
        res = kernel32.GetFinalPathNameByHandleW(handle, buf, buf_size, 0)
        if res == 0:
            err = ctypes.get_last_error()
            raise OSError(err, f"GetFinalPathNameByHandleW failed (winerror={err})")
        if res >= buf_size:
            buf = ctypes.create_unicode_buffer(res + 1)
            res2 = kernel32.GetFinalPathNameByHandleW(handle, buf, res + 1, 0)
            if res2 == 0:
                err = ctypes.get_last_error()
                raise OSError(err, f"GetFinalPathNameByHandleW failed (winerror={err})")
        raw_path = buf.value
        if raw_path.startswith("\\\\?\\UNC\\"):
            raw_path = "\\\\" + raw_path[8:]
        elif raw_path.startswith("\\\\?\\"):
            raw_path = raw_path[4:]
        return Path(raw_path)

    if sys.platform == "darwin":
        import fcntl

        f_getpath = getattr(fcntl, "F_GETPATH", 50)
        raw_bytes = fcntl.fcntl(fd, f_getpath, bytes(4096))
        path_str = os.fsdecode(raw_bytes.split(b"\x00", 1)[0])
        return Path(path_str)

    proc_fd = Path(f"/proc/self/fd/{fd}")
    if proc_fd.exists():
        return Path(os.readlink(proc_fd))
    raise OSError("Unable to resolve open file descriptor canonical path on this platform.")


def hash_file_digest(fh: Any, *, hex_len: int = 16) -> str:
    """Compute SHA-256 hex digest from an open binary file handle without reloading."""
    if hasattr(hashlib, "file_digest"):
        digest = hashlib.file_digest(fh, "sha256").hexdigest()
    else:
        h = hashlib.sha256()
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
        digest = h.hexdigest()
    return digest[:hex_len]


def assert_directory_confined(folder: Path | str, *, authorized_roots: list[Path]) -> Path:
    """Verify folder lies inside authorized roots, is not a symlink/junction, and exists."""
    raw = Path(folder).expanduser()
    cand = raw if raw.is_absolute() else (Path.cwd() / raw)
    cand_abs = Path(os.path.abspath(str(cand)))
    reject_reparse_or_symlink(cand_abs, check_ancestors_within=authorized_roots)
    if not is_path_within_roots(cand_abs, authorized_roots):
        raise PermissionError(
            f"Folder path is outside authorized directories: {folder}. "
            "Pick or authorize the folder via Ragshell first."
        )
    resolved = cand_abs.resolve(strict=False)
    if not resolved.exists() or not resolved.is_dir():
        raise FileNotFoundError(f"Document folder not found: {folder}")
    return resolved


def assert_lancedb_uri_allowed(
    uri: str | Path,
    *,
    store: Any = None,
    default_lancedb_uri: str | Path | None = None,
) -> Path:
    """Confine a LanceDB URI inside default_lancedb_uri or persisted authorized roots."""
    raw = Path(uri).expanduser()
    cand = raw if raw.is_absolute() else (Path.cwd() / raw)
    cand_abs = Path(os.path.abspath(str(cand)))
    extra: list[str | Path] = []
    if default_lancedb_uri is not None:
        extra.append(default_lancedb_uri)
    env_lance = (os.environ.get("RAGSHELL_LANCEDB_URI") or "").strip()
    if env_lance:
        extra.append(env_lance)
    roots = collect_authorized_roots(store, extra_roots=extra, include_workspace_data=False)
    reject_reparse_or_symlink(cand_abs, check_ancestors_within=roots)
    if not is_path_within_roots(cand_abs, roots):
        raise PermissionError(
            f"LanceDB URI {str(uri)!r} is outside allowed vector storage roots. "
            "Use default '.ragshell/lancedb' or authorize the target folder first."
        )
    return cand_abs.resolve(strict=False)


def open_confined_file(
    path: Path | str,
    *,
    authorized_roots: list[Path],
    max_file_bytes: int | None = None,
) -> tuple[Any, Path, int]:
    """Safely open a regular file and verify the open OS handle lies inside authorized roots."""
    raw = Path(path).expanduser()
    cand = raw if raw.is_absolute() else (Path.cwd() / raw)
    cand_abs = Path(os.path.abspath(str(cand)))

    reject_reparse_or_symlink(cand_abs, check_ancestors_within=authorized_roots)
    if not is_path_within_roots(cand_abs, authorized_roots):
        raise PermissionError(
            f"File path is outside authorized directories: {path}. "
            "Pick or authorize the file via Ragshell first."
        )

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(str(cand_abs), flags)
    except OSError as exc:
        if (
            getattr(exc, "errno", None) == getattr(os, "ELOOP", 40)
            or "symlink" in str(exc).lower()
        ):
            raise PermissionError(f"Blocked symlink file open: {path}") from None
        raise

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise PermissionError(f"Blocked non-regular file target: {path}")

        final_path = canonicalize_final_handle_path(fd)
        if not is_path_within_roots(final_path, authorized_roots):
            raise PermissionError(
                f"Resolved file handle escaped authorized directories: {final_path}"
            )

        if max_file_bytes is not None and st.st_size > max_file_bytes:
            raise ValueError(
                f"File {final_path.name!r} size ({st.st_size} bytes) exceeds max_file_bytes "
                f"({max_file_bytes} bytes)."
            )

        fh = os.fdopen(fd, "rb")
        return fh, final_path, int(st.st_size)
    except Exception:
        os.close(fd)
        raise


_BASE_CHILD_ENV_ALLOWLIST = frozenset(
    {
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "PROGRAMDATA",
        "APPDATA",
        "LOCALAPPDATA",
        "OS",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "PATH",
        "TEMP",
        "TMP",
        "TMPDIR",
        "HOME",
        "USERPROFILE",
        "LANG",
        "SSL_CERT_FILE",
        "REQUESTS_CA_BUNDLE",
        "PYTHONUNBUFFERED",
        "PYTHONIOENCODING",
    }
)
_PROXY_ENV_KEYS = frozenset(
    {
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "ALL_PROXY",
    }
)
_NEVER_PASSTHROUGH_EXACT = frozenset(
    {
        "VIRTUAL_ENV",
        "CONDA_PREFIX",
        "CONDA_DEFAULT_ENV",
        "UV_PROJECT_ENVIRONMENT",
        "RAGSHELL_AUTH_TOKEN",
        "RAGSHELL_MAIN_SECRET",
        "RAGSHELL_BOOT_NONCE",
        "RAGSHELL_ENGINE_PORT",
        "RAGSHELL_WORKER_TOKEN",
        "RAGSHELL_WORKER_PORT",
        "API_KEY",
        "SECRET",
        "SECRET_KEY",
        "TOKEN",
        "PASSWORD",
        "DATABASE_URL",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "PYTHONPATH",
        "PYTHONSTARTUP",
        "PYTHONHOME",
        "NODE_OPTIONS",
        "PIP_INDEX_URL",
        "PIP_EXTRA_INDEX_URL",
        "PIP_CONFIG_FILE",
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "GROQ_API_KEY",
        "OPENROUTER_API_KEY",
        "MISTRAL_API_KEY",
        "COHERE_API_KEY",
        "HF_TOKEN",
        "HUGGINGFACE_HUB_TOKEN",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
    }
)
_SECRET_ENV_SUFFIXES = (
    "_API_KEY",
    "_SECRET",
    "_SECRET_KEY",
    "_TOKEN",
    "_PASSWORD",
    "_PRIVATE_KEY",
    "_CREDENTIAL",
    "_CREDENTIALS",
    "_DSN",
    "_KEY",
)
_SENSITIVE_ENV_PREFIXES = ("RAGSHELL_", "LD_", "DYLD_")
_LITELLM_CONFIGURED_NODES = frozenset({"litellm_llm", "litellm_embedder", "query_transform"})


def _is_reserved_control_env_name(name: str, *, allow_proxy_env: bool = False) -> bool:
    upper = name.upper()
    if upper in (
        "VIRTUAL_ENV",
        "CONDA_PREFIX",
        "CONDA_DEFAULT_ENV",
        "UV_PROJECT_ENVIRONMENT",
    ):
        return True
    if upper.startswith(_SENSITIVE_ENV_PREFIXES):
        return True
    if not allow_proxy_env and upper in _PROXY_ENV_KEYS:
        return True
    return False


def _is_sensitive_env_name(name: str) -> bool:
    upper = name.upper()
    if upper in _NEVER_PASSTHROUGH_EXACT or upper in _PROXY_ENV_KEYS:
        return True
    if upper.startswith(_SENSITIVE_ENV_PREFIXES):
        return True
    if upper.endswith(_SECRET_ENV_SUFFIXES):
        return True
    if upper.endswith("_URL") and any(k in upper for k in ("DB", "DATABASE", "REDIS", "MONGO")):
        return True
    return False


def build_sandboxed_child_env(
    *,
    extra_env: dict[str, str] | None = None,
    allowlist_overrides: dict[str, str] | None = None,
    allow_proxy_env: bool = False,
    env_passthrough: list[str] | tuple[str, ...] | None = None,
) -> dict[str, str]:
    """Build a minimal child process environment via explicit allowlist.

    Note: Environment allowlisting scrubs host secrets and ``.env`` variables from
    child RAM/env cleanly; it is **not** OS filesystem isolation (child processes still
    run under the desktop OS user account).
    """
    patterns = [str(p).strip() for p in (env_passthrough or ()) if str(p).strip()]
    env: dict[str, str] = {}

    for key, val in os.environ.items():
        upper = key.upper()
        if upper in ("VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV"):
            continue
        if upper in _BASE_CHILD_ENV_ALLOWLIST or upper.startswith("LC_"):
            env[key] = val
            continue
        if allow_proxy_env and upper in _PROXY_ENV_KEYS:
            env[key] = val
            continue
        if patterns and not _is_sensitive_env_name(key):
            if any(fnmatch.fnmatchcase(upper, pat.upper()) for pat in patterns):
                env[key] = val

    env.setdefault("PYTHONUNBUFFERED", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    if extra_env:
        for key, val in extra_env.items():
            if _is_reserved_control_env_name(key, allow_proxy_env=allow_proxy_env):
                continue
            env[key] = val
    # Trusted engine overrides ALWAYS win over extra_env.
    if allowlist_overrides:
        env.update(allowlist_overrides)
    return env


def _is_default_lancedb_uri(raw_uri: str | None, *, default_lancedb_uri: str | Path) -> bool:
    cleaned = (raw_uri or "").strip()
    if not cleaned:
        return True
    norm = cleaned.replace("\\", "/").lstrip("./").rstrip("/")
    if norm == DEFAULT_LANCEDB_SENTINEL.strip("./"):
        return True
    try:
        return Path(cleaned).resolve(strict=False) == Path(default_lancedb_uri).resolve(
            strict=False
        )
    except OSError:
        return False


def find_graph_security_risks(
    graph: Any,
    *,
    builtin_node_ids: frozenset[str] | set[str],
    worker_records: dict[str, dict[str, Any]] | None = None,
    store: Any = None,
    default_lancedb_uri: str | Path = DEFAULT_LANCEDB_SENTINEL,
    saved_untrusted: bool = False,
) -> list[dict[str, str]]:
    """Inspect a graph for privileged actions requiring explicit user trust."""
    risks: list[dict[str, str]] = []
    workers = worker_records or {}
    auth_roots = collect_authorized_roots(store, include_workspace_data=True)
    workspace_root = get_workspace_data_root().parent

    for node in _extract_graph_nodes(graph):
        if not isinstance(node, dict):
            continue
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        cfg = node.get("config") if isinstance(node.get("config"), dict) else {}

        if ntype == "code_node":
            risks.append(
                {
                    "node_id": nid,
                    "node_type": ntype,
                    "reason": "arbitrary_python_execution",
                    "target": "code_node",
                }
            )

        elif ntype == "http_node":
            url_val = str(cfg.get("url") or "").strip()
            allow_priv = bool(cfg.get("allow_private_network", False))
            follow_redir = bool(cfg.get("follow_redirects", False))
            method_val = str(cfg.get("method") or "POST").upper()
            header_refs = extract_header_placeholder_refs(str(cfg.get("headers_json") or "{}"))
            if url_val or allow_priv or header_refs:
                flags: list[str] = [method_val]
                if allow_priv:
                    flags.append("allow_private_network=true")
                if follow_redir:
                    flags.append("follow_redirects=true")
                if header_refs:
                    flags.append(f"headers={','.join(header_refs)}")
                risks.append(
                    {
                        "node_id": nid,
                        "node_type": ntype,
                        "reason": "external_or_private_http",
                        "target": f"{url_val or '(http_node)'} [{'; '.join(flags)}]",
                    }
                )

        elif ntype in ("folder_loader", "file_loader"):
            key = "folder_path" if ntype == "folder_loader" else "file_path"
            raw_path = str(cfg.get(key) or "").strip()
            if raw_path:
                cand = Path(raw_path).expanduser()
                if not cand.is_absolute():
                    cand = workspace_root / cand
                if not is_path_within_roots(cand, auth_roots):
                    risks.append(
                        {
                            "node_id": nid,
                            "node_type": ntype,
                            "reason": "unapproved_filesystem_path",
                            "target": raw_path,
                        }
                    )

        elif ntype in ("lancedb_store", "vector_retriever", "bm25_retriever"):
            raw_uri = str(cfg.get("uri") or "").strip()
            if raw_uri and not _is_default_lancedb_uri(
                raw_uri, default_lancedb_uri=default_lancedb_uri
            ):
                cand_uri = Path(raw_uri).expanduser()
                if not cand_uri.is_absolute():
                    cand_uri = Path.cwd() / cand_uri
                if not is_path_within_roots(cand_uri, [*auth_roots, Path(default_lancedb_uri)]):
                    risks.append(
                        {
                            "node_id": nid,
                            "node_type": ntype,
                            "reason": "custom_lancedb_uri",
                            "target": raw_uri,
                        }
                    )

        elif ntype in _LITELLM_CONFIGURED_NODES:
            if (
                ntype == "query_transform"
                and saved_untrusted
                and str(cfg.get("custom_instruction") or "").strip()
            ):
                risks.append(
                    {
                        "node_id": nid,
                        "node_type": ntype,
                        "reason": "custom_system_instruction",
                        "target": "query_transform.custom_instruction",
                    }
                )
            # Skip static endpoint risk scan when query_transform is explicitly heuristic
            if (
                ntype == "query_transform"
                and str(cfg.get("execution_mode") or "").strip().lower() == "heuristic"
            ):
                continue

            from engine.providers import resolve_effective_provider_endpoint

            prof_val = str(cfg.get("provider_profile") or "auto").strip() or "auto"
            model_val = str(cfg.get("model") or "").strip()
            raw_base = str(cfg.get("api_base") or "").strip() or None

            if ntype == "query_transform" and prof_val.lower() == "auto" and not model_val:
                env_prof = os.environ.get("RAGSHELL_QUERY_TRANSFORM_PROFILE", "").strip()
                env_model = os.environ.get("RAGSHELL_QUERY_TRANSFORM_MODEL", "").strip()
                if env_prof and env_model:
                    prof_val = env_prof
                    model_val = env_model

            try:
                resolve_effective_provider_endpoint(
                    provider_profile=prof_val,
                    model=model_val,
                    explicit_api_base=raw_base,
                    store=store,
                    enforce_explicit_origin_allowlist=True,
                    validate_compatibility=False,
                )
            except (PermissionError, ValueError):
                risks.append(
                    {
                        "node_id": nid,
                        "node_type": ntype,
                        "reason": "unapproved_provider_endpoint",
                        "target": raw_base or prof_val or "(provider)",
                    }
                )

        if ntype and ntype not in builtin_node_ids:
            rec = workers.get(ntype)
            is_approved_worker = bool(
                rec
                and rec.get("approved_hash")
                and rec.get("approved_hash") == rec.get("command_hash")
            )
            # Defer stale/unapproved known workers to runtime command_hash gate unless
            # the workflow itself is explicitly marked untrusted (e.g. imported).
            if rec is None or (saved_untrusted and is_approved_worker):
                risks.append(
                    {
                        "node_id": nid,
                        "node_type": ntype,
                        "reason": "unapproved_wrapped_worker",
                        "target": ntype,
                    }
                )

    return risks
