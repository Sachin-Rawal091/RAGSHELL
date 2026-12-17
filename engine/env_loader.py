"""Lightweight .env auto-loader for Ragshell CLI and engine server.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import os
from pathlib import Path

_LOADED_FROM_DOTENV: set[str] = set()
_LAST_ENV_FILE: Path | None = None


def find_project_env_file(start_dir: Path | str | None = None) -> Path | None:
    """Locate ``.env`` in *start_dir*, its ancestors, or the Ragshell repo root."""
    candidates: list[Path] = []
    if start_dir is not None:
        base = Path(start_dir).resolve()
        candidates.extend([base, *base.parents])

    repo_root = Path(__file__).resolve().parent.parent
    candidates.extend([Path.cwd().resolve(), repo_root])

    seen: set[Path] = set()
    for directory in candidates:
        if directory in seen:
            continue
        seen.add(directory)
        env_path = directory / ".env"
        if env_path.is_file():
            return env_path
    return None


def parse_env_file(env_path: Path) -> dict[str, str]:
    """Parse ``KEY=VALUE`` pairs from a ``.env`` file cleanly."""
    parsed: dict[str, str] = {}
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if not key:
            continue
        value = value.strip()
        if value and value[0] in ('"', "'"):
            quote = value[0]
            end_idx = -1
            for idx in range(1, len(value)):
                if value[idx] == quote and value[idx - 1] != "\\":
                    end_idx = idx
                    break
            value = value[1:end_idx] if end_idx != -1 else value[1:]
        else:
            # Strip inline comments outside quoted strings
            for sep in (" #", "\t#"):
                if sep in value:
                    value = value.split(sep, 1)[0].rstrip()
        parsed[key] = value
    return parsed


def load_project_env(
    env_path: Path | str | None = None,
    *,
    override_dotenv_keys: bool = False,
) -> Path | None:
    """Load ``.env`` variables into ``os.environ``.

    Explicit OS shell variables are never overwritten on initial load. When
    ``override_dotenv_keys=True`` (explicit reload), keys previously loaded
    from ``.env`` or missing in ``os.environ`` are refreshed cleanly.
    """
    global _LAST_ENV_FILE
    target = Path(env_path) if env_path is not None else find_project_env_file()
    if target is None or not target.is_file():
        _LAST_ENV_FILE = None
        return None

    values = parse_env_file(target)
    for key, val in values.items():
        if key not in os.environ or (override_dotenv_keys and key in _LOADED_FROM_DOTENV):
            os.environ[key] = val
            _LOADED_FROM_DOTENV.add(key)

    _LAST_ENV_FILE = target
    return target


def get_loaded_env_file() -> str | None:
    """Return the path string of the last loaded ``.env`` file, if any."""
    return str(_LAST_ENV_FILE) if _LAST_ENV_FILE else None
