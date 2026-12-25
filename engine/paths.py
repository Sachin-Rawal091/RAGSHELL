"""Runtime path resolution and non-destructive legacy data migration.

Both the CLI (`ragshell serve`) and Electron Main share the same default OS
user-data location so desktop and standalone runs never silently split state.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import stat
import sys
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_LANCEDB_SENTINEL = ".ragshell/lancedb"
MIGRATION_MARKER = ".migrated-v1"
LEGACY_DB_FILENAME = "ragshell.db"


@dataclass(frozen=True)
class RuntimePaths:
    """Resolved OS-native storage paths for SQLite, LanceDB, and logs."""

    data_dir: Path
    db_path: Path
    lancedb_uri: Path
    log_dir: Path


def get_default_user_data_dir() -> Path:
    """Return the canonical OS user-data directory for Ragshell."""
    override = (os.environ.get("RAGSHELL_DATA_DIR") or "").strip()
    if override:
        return Path(override).expanduser()

    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA") or (Path.home() / "AppData" / "Roaming"))
        return base / "Ragshell"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Ragshell"
    xdg_config = (os.environ.get("XDG_CONFIG_HOME") or "").strip()
    base = Path(xdg_config).expanduser() if xdg_config else (Path.home() / ".config")
    return base / "Ragshell"


def resolve_runtime_paths(
    *,
    db_override: str | None = None,
    lancedb_override: str | None = None,
    data_dir_override: str | Path | None = None,
) -> RuntimePaths:
    """Resolve effective storage paths honoring explicit CLI and env overrides."""
    data_dir = (
        Path(data_dir_override).expanduser()
        if data_dir_override is not None
        else get_default_user_data_dir()
    )

    env_db = (os.environ.get("RAGSHELL_DB_PATH") or "").strip()
    if db_override is not None:
        raw_db = db_override.strip()
        db_path = Path(raw_db) if raw_db == ":memory:" else Path(raw_db).expanduser()
    elif env_db:
        db_path = Path(env_db) if env_db == ":memory:" else Path(env_db).expanduser()
    else:
        db_path = data_dir / LEGACY_DB_FILENAME

    env_lance = (os.environ.get("RAGSHELL_LANCEDB_URI") or "").strip()
    if lancedb_override is not None and str(lancedb_override).strip():
        lancedb_uri = Path(str(lancedb_override).strip()).expanduser()
    elif env_lance:
        lancedb_uri = Path(env_lance).expanduser()
    else:
        lancedb_uri = data_dir / "lancedb"

    env_logs = (os.environ.get("RAGSHELL_LOG_DIR") or "").strip()
    log_dir = Path(env_logs).expanduser() if env_logs else (data_dir / "logs")

    return RuntimePaths(
        data_dir=data_dir,
        db_path=db_path,
        lancedb_uri=lancedb_uri,
        log_dir=log_dir,
    )


def resolve_lancedb_uri(raw_uri: str | None, *, default_lancedb_uri: str | Path) -> str:
    """Map legacy relative default ``.ragshell/lancedb`` URIs to the runtime store URI."""
    cleaned = (raw_uri or "").strip()
    normalized = cleaned.replace("\\", "/").lstrip("./").rstrip("/")
    default_norm = DEFAULT_LANCEDB_SENTINEL.strip("./")
    if not cleaned or normalized == default_norm:
        return str(default_lancedb_uri)
    return cleaned


def is_reparse_or_symlink(path: Path) -> bool:
    """Return True if *path* is a symlink or Windows reparse point (fails closed on OSError)."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    file_attrs = getattr(st, "st_file_attributes", 0)
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)
    return bool(sys.platform == "win32" and (file_attrs & reparse_flag))


def _assert_tree_has_no_symlinks(root: Path) -> None:
    if is_reparse_or_symlink(root):
        raise PermissionError(f"Blocked symlink/reparse legacy path: {root}")
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dp = Path(dirpath)
        for name in (*dirnames, *filenames):
            entry = dp / name
            if is_reparse_or_symlink(entry):
                raise PermissionError(f"Blocked symlink/reparse entry in legacy data: {entry}")


def _collect_relative_file_sizes(root: Path) -> dict[str, int]:
    _assert_tree_has_no_symlinks(root)
    files: dict[str, int] = {}
    for p in sorted(root.rglob("*")):
        if is_reparse_or_symlink(p):
            raise PermissionError(f"Blocked symlink/reparse entry in legacy data: {p}")
        if p.is_file():
            files[str(p.relative_to(root).as_posix())] = os.lstat(p).st_size
    return files


def _same_path(a: Path, b: Path) -> bool:
    try:
        return a.resolve() == b.resolve()
    except OSError:
        return str(a) == str(b)


def _reset_migrated_security_state(conn: sqlite3.Connection) -> None:
    """Clear trust/approval/path grants after importing a legacy database."""
    tables = {
        row[0]
        for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    if "workflow" in tables:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(workflow)").fetchall()}
        if "trust_level" in cols:
            conn.execute("UPDATE workflow SET trust_level = 'untrusted'")
    if "wrapped_worker" in tables:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(wrapped_worker)").fetchall()}
        if "approved_hash" in cols:
            conn.execute("UPDATE wrapped_worker SET approved_hash = NULL")
    if "authorized_path" in tables:
        conn.execute("DELETE FROM authorized_path")
    conn.commit()


def _chmod_0600_posix(path: Path) -> None:
    if os.name == "nt":
        return
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def migrate_legacy_data_if_needed(
    *,
    target_db_path: Path | str,
    target_lancedb_uri: Path | str,
    legacy_db_path: Path | str | None = None,
    legacy_lancedb_uri: Path | str | None = None,
) -> dict[str, Any]:
    """Copy explicitly configured legacy SQLite & LanceDB stores into userData once.

    Never reads untrusted ``Path.cwd()`` implicitly, rejects symlinks/reparse points,
    never overwrites existing non-empty destination data, and resets trust/approvals.
    """
    target_db_str = str(target_db_path)
    if target_db_str == ":memory:" or target_db_str.startswith("file::memory:"):
        return {"skipped": "in_memory", "db_migrated": False, "lancedb_migrated": False}

    target_db = Path(target_db_path)
    target_lance = Path(target_lancedb_uri)
    data_dir = target_db.parent
    marker = data_dir / MIGRATION_MARKER
    if marker.is_file():
        return {"skipped": "already_migrated", "db_migrated": False, "lancedb_migrated": False}

    env_legacy_db = (os.environ.get("RAGSHELL_LEGACY_DB_PATH") or "").strip()
    env_legacy_lance = (os.environ.get("RAGSHELL_LEGACY_LANCEDB_URI") or "").strip()

    if legacy_db_path is not None:
        src_db: Path | None = Path(legacy_db_path)
    elif env_legacy_db:
        src_db = Path(env_legacy_db)
    else:
        src_db = None

    if legacy_lancedb_uri is not None:
        src_lance: Path | None = Path(legacy_lancedb_uri)
    elif env_legacy_lance:
        src_lance = Path(env_legacy_lance)
    else:
        src_lance = None

    result: dict[str, Any] = {
        "db_migrated": False,
        "lancedb_migrated": False,
        "target_db": str(target_db),
        "target_lancedb": str(target_lance),
        "security_approvals_reset": False,
    }
    if src_db is not None:
        result["source_db"] = str(src_db)
    if src_lance is not None:
        result["source_lancedb"] = str(src_lance)

    if src_db is None and src_lance is None:
        result["skipped"] = "no_explicit_legacy_source"
        return result

    data_dir.mkdir(parents=True, exist_ok=True)
    target_lance.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = data_dir / f"{target_db.name}.migrating.{uuid.uuid4().hex[:8]}"
    staging_lance = target_lance.parent / f".lancedb.migrating.{uuid.uuid4().hex[:8]}"

    try:
        # 1. SQLite read-only online backup + integrity check + security state reset
        if src_db is not None and src_db.exists():
            if is_reparse_or_symlink(src_db):
                raise PermissionError(f"Blocked symlink/reparse legacy database: {src_db}")
            if target_db.exists():
                result["db_skipped"] = "destination_exists"
            elif src_db.is_file() and not _same_path(src_db, target_db):
                ro_uri = f"file:{src_db.resolve().as_posix()}?mode=ro"
                if os.name != "nt":
                    fd = os.open(
                        str(tmp_db),
                        os.O_CREAT | os.O_EXCL | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0),
                        0o600,
                    )
                    os.close(fd)
                src_conn = sqlite3.connect(ro_uri, uri=True)
                dst_conn = sqlite3.connect(str(tmp_db))
                try:
                    src_conn.backup(dst_conn)
                    checks = dst_conn.execute("PRAGMA integrity_check").fetchall()
                    if checks != [("ok",)]:
                        raise sqlite3.DatabaseError(f"integrity_check failed: {checks!r}")
                    _reset_migrated_security_state(dst_conn)
                finally:
                    dst_conn.close()
                    src_conn.close()
                _chmod_0600_posix(tmp_db)
                os.replace(tmp_db, target_db)
                _chmod_0600_posix(target_db)
                result["db_migrated"] = True
                result["legacy_db"] = str(src_db)
                result["security_approvals_reset"] = True

        # 2. LanceDB tree copy (no symlinks) + file count & byte-size verification
        target_lance_empty = (not target_lance.exists()) or (
            target_lance.is_dir() and not any(target_lance.iterdir())
        )
        if src_lance is not None and src_lance.exists():
            if is_reparse_or_symlink(src_lance):
                raise PermissionError(f"Blocked symlink/reparse legacy LanceDB: {src_lance}")
            if not target_lance_empty:
                result["lancedb_skipped"] = "destination_non_empty"
            elif src_lance.is_dir():
                src_manifest = _collect_relative_file_sizes(src_lance)
                if src_manifest and not _same_path(src_lance, target_lance):
                    shutil.copytree(src_lance, staging_lance, symlinks=True)
                    dst_manifest = _collect_relative_file_sizes(staging_lance)
                    if dst_manifest != src_manifest:
                        raise OSError("Copied LanceDB verification mismatch against legacy files.")
                    if target_lance.exists():
                        target_lance.rmdir()
                    target_lance.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(staging_lance, target_lance)
                    result["lancedb_migrated"] = True
                    result["legacy_lancedb"] = str(src_lance)
                    result["lancedb_files"] = len(src_manifest)

        marker_payload = {
            **result,
            "migrated_at": datetime.now(timezone.utc).isoformat(),
        }
        tmp_marker = data_dir / f"{MIGRATION_MARKER}.tmp.{uuid.uuid4().hex[:8]}"
        tmp_marker.write_text(json.dumps(marker_payload, indent=2), encoding="utf-8")
        os.replace(tmp_marker, marker)
        return result
    except Exception as exc:
        if tmp_db.exists():
            tmp_db.unlink(missing_ok=True)
        if staging_lance.exists():
            shutil.rmtree(staging_lance, ignore_errors=True)
        result["error"] = str(exc)
        return result
