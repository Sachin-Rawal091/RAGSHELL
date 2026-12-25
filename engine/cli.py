"""CLI entry point: ``ragshell run graph.json --input "..."``.

Streams events and prints the answer.
"""

from __future__ import annotations

import json
import os
import socket
import sys
import threading
from pathlib import Path

import click

from engine.env_loader import load_project_env
from engine.events import RunEvent


def _default_registry():
    """Import and return the registry with core and stub nodes registered."""
    from engine.registry import NodeRegistry
    from nodes import register_core_nodes, register_stub_nodes

    registry = NodeRegistry()
    register_core_nodes(registry)
    register_stub_nodes(registry)
    return registry


def _print_event(event: RunEvent) -> None:
    """Pretty-print a run event to stderr."""
    prefix = f"[{event.type.value}]"
    if event.node_id:
        prefix += f" {event.node_id}"
    data_str = ""
    if event.data is not None:
        if isinstance(event.data, str):
            data_str = f" {event.data}"
        elif isinstance(event.data, dict):
            data_str = f" {json.dumps(event.data)}"
    click.echo(f"{prefix}{data_str}", err=True)


@click.group()
def main():
    """Ragshell — local-first visual RAG builder and shell."""
    load_project_env()


@main.command()
@click.argument("graph_file", type=click.Path(exists=True, path_type=Path))
@click.option("--input", "-i", "user_input", required=True, help="The query text.")
@click.option("--db", "db_path", default=":memory:", help="SQLite database path.")
@click.option(
    "--trust",
    is_flag=True,
    default=False,
    help="Explicitly approve privileged nodes for this single execution only.",
)
def run(graph_file: Path, user_input: str, db_path: str, trust: bool) -> None:
    """Compile and run a graph JSON file."""
    from engine.executor import Executor
    from engine.graph import GraphDefinition
    from engine.security import find_graph_security_risks
    from engine.store import RunStore

    # Load graph
    raw = json.loads(graph_file.read_text(encoding="utf-8"))
    graph = GraphDefinition.model_validate(raw)

    registry = _default_registry()
    builtin_ids = frozenset(m.id for m in registry.all_manifests())
    with RunStore(db_path) as store:
        risks = find_graph_security_risks(
            graph,
            builtin_node_ids=builtin_ids,
            store=store,
            saved_untrusted=True,
        )
        if risks and not trust:
            click.echo("Refusing to run untrusted workflow with privileged nodes:", err=True)
            for risk in risks:
                click.echo(
                    f"  - {risk.get('node_id')} ({risk.get('node_type')}): "
                    f"{risk.get('reason')} -> {risk.get('target')}",
                    err=True,
                )
            click.echo(
                "Re-run with --trust to approve these operations for this execution only.",
                err=True,
            )
            sys.exit(2)

        executor = Executor(graph, registry, store)

        try:
            result = executor.compile_and_run(
                inputs={"query": user_input},
                emit=_print_event,
            )
        except Exception as exc:
            click.echo(f"Error: {exc}", err=True)
            sys.exit(1)

    # Print the answer — look for any key ending with ``__answer``.
    for key, value in result.items():
        if key.endswith("__answer"):
            click.echo(value)
            return

    # Fallback: dump all terminal outputs.
    click.echo(json.dumps(result, indent=2, default=str))


def _warmup_runtime() -> None:
    """Warm heavy runtime libraries asynchronously after HTTP server startup."""
    try:
        from engine.executor import _get_state_graph
        from nodes.llm import _get_litellm
        from nodes.vector_store import _get_lancedb

        _get_state_graph()
        _get_lancedb()
        _get_litellm()
    except Exception:
        pass


@main.command("migrate-legacy")
@click.option(
    "--legacy-db",
    type=click.Path(path_type=Path),
    default=None,
    help="Source legacy SQLite DB path.",
)
@click.option(
    "--legacy-lancedb",
    type=click.Path(path_type=Path),
    default=None,
    help="Source legacy LanceDB directory.",
)
@click.option("--db", "db_path", default=None, help="Destination SQLite database path override.")
@click.option("--yes", is_flag=True, default=False, help="Skip interactive confirmation prompt.")
def migrate_legacy(
    legacy_db: Path | None,
    legacy_lancedb: Path | None,
    db_path: str | None,
    yes: bool,
) -> None:
    """Explicitly preview and import a legacy SQLite/LanceDB store (resets trust approvals)."""
    from engine.paths import migrate_legacy_data_if_needed, resolve_runtime_paths

    paths = resolve_runtime_paths(db_override=db_path)
    src_db = legacy_db or (
        Path(os.environ["RAGSHELL_LEGACY_DB_PATH"])
        if (os.environ.get("RAGSHELL_LEGACY_DB_PATH") or "").strip()
        else None
    )
    src_lance = legacy_lancedb or (
        Path(os.environ["RAGSHELL_LEGACY_LANCEDB_URI"])
        if (os.environ.get("RAGSHELL_LEGACY_LANCEDB_URI") or "").strip()
        else None
    )
    if src_db is None and src_lance is None:
        click.echo(
            "No legacy source specified. Pass --legacy-db and/or --legacy-lancedb.",
            err=True,
        )
        sys.exit(2)

    click.echo("Legacy data migration preview:")
    if src_db is not None:
        click.echo(f"  Source DB:          {src_db}")
        click.echo(f"  Destination DB:     {paths.db_path}")
    if src_lance is not None:
        click.echo(f"  Source LanceDB:     {src_lance}")
        click.echo(f"  Destination LanceDB:{paths.lancedb_uri}")
    click.echo("  Existing non-empty destination data will NOT be overwritten.")
    click.echo("  Imported workflow trust, worker approvals, and authorized paths will be reset.")

    if not yes and not click.confirm("Proceed with legacy migration?", default=False):
        click.echo("Migration cancelled.")
        return

    res = migrate_legacy_data_if_needed(
        target_db_path=paths.db_path,
        target_lancedb_uri=paths.lancedb_uri,
        legacy_db_path=src_db,
        legacy_lancedb_uri=src_lance,
    )
    click.echo(json.dumps(res, indent=2))
    if res.get("error"):
        sys.exit(1)


@main.command()
@click.option(
    "--port", "-p", default=8000, type=int, help="Port to bind server to (0 = ephemeral)."
)
@click.option("--host", "-h", default="127.0.0.1", help="Host address (must be loopback).")
@click.option("--token", "-t", default=None, help="Per-launch authentication token.")
@click.option("--db", "db_path", default=None, help="SQLite database path override.")
@click.option(
    "--require-boot-nonce",
    is_flag=True,
    default=False,
    help="Refuse to start without RAGSHELL_BOOT_NONCE for Electron boot handshake.",
)
def serve(
    port: int,
    host: str,
    token: str | None,
    db_path: str | None,
    require_boot_nonce: bool,
) -> None:
    """Start the local FastAPI engine server for Electron shell."""
    import uvicorn

    from engine.logging_config import configure_logging
    from engine.paths import migrate_legacy_data_if_needed, resolve_runtime_paths
    from engine.server import create_app
    from engine.store import RunStore

    # Hard rule 9: Engine binds to 127.0.0.1 loopback only
    if host not in ("127.0.0.1", "localhost", "::1"):
        click.echo("Error: Engine must bind to loopback address (127.0.0.1) only.", err=True)
        sys.exit(1)

    if token:
        click.echo(
            "Warning: --token exposes the bearer secret in process listings; "
            "prefer RAGSHELL_AUTH_TOKEN environment variable.",
            err=True,
        )

    boot_nonce = (os.environ.get("RAGSHELL_BOOT_NONCE") or "").strip() or None
    if require_boot_nonce and not boot_nonce:
        click.echo(
            "Error: --require-boot-nonce set but RAGSHELL_BOOT_NONCE is missing or empty.",
            err=True,
        )
        sys.exit(1)

    paths = resolve_runtime_paths(db_override=db_path)
    if db_path is None:
        migration = migrate_legacy_data_if_needed(
            target_db_path=paths.db_path,
            target_lancedb_uri=paths.lancedb_uri,
        )
        if migration.get("error"):
            click.echo(
                f"Warning: legacy data migration skipped/failed: {migration['error']}", err=True
            )

    if str(paths.db_path) != ":memory:" and not str(paths.db_path).startswith("file::memory:"):
        paths.db_path.parent.mkdir(parents=True, exist_ok=True)
    paths.lancedb_uri.mkdir(parents=True, exist_ok=True)
    configure_logging(log_dir=paths.log_dir)

    sock = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_STREAM)
    if sys.platform != "win32":
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((host, port))
    sock.listen(128)
    actual_port = int(sock.getsockname()[1])

    registry = _default_registry()
    store = RunStore(paths.db_path, default_lancedb_uri=str(paths.lancedb_uri))
    os.environ["RAGSHELL_ENGINE_PORT"] = str(actual_port)
    app = create_app(
        store=store,
        registry=registry,
        auth_token=token,
        default_lancedb_uri=str(paths.lancedb_uri),
        boot_nonce=boot_nonce,
        require_boot_nonce=require_boot_nonce,
    )

    if (os.environ.get("RAGSHELL_EAGER_WARMUP") or "").strip() == "1":
        warmup_timer = threading.Timer(0.35, _warmup_runtime)
        warmup_timer.daemon = True
        warmup_timer.start()

    ready_line = json.dumps({"port": actual_port, "host": host, "pid": os.getpid()})
    click.echo(f"RAGSHELL_ENGINE_READY {ready_line}")
    if hasattr(sys.stdout, "flush"):
        sys.stdout.flush()

    uv_config = uvicorn.Config(app, host=host, port=actual_port, log_level="info")
    server = uvicorn.Server(uv_config)
    try:
        server.run(sockets=[sock])
    finally:
        sock.close()
        store.close()


if __name__ == "__main__":
    main()
