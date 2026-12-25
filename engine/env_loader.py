"""Lightweight .env auto-loader for Ragshell CLI and engine server.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import logging
import os
import stat
import sys
from pathlib import Path

logger = logging.getLogger(__name__)

_LOADED_FROM_DOTENV: set[str] = set()
_LAST_ENV_FILE: Path | None = None
_MAX_ENV_FILE_BYTES = 256 * 1024  # 256 KiB

_ALLOWED_DOTENV_KEYS = frozenset(
    {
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
        "OLLAMA_API_BASE",
        "RAGSHELL_QUERY_TRANSFORM_PROFILE",
        "RAGSHELL_QUERY_TRANSFORM_MODEL",
    }
)


def _is_reparse_or_symlink(path: Path) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    file_attrs = getattr(st, "st_file_attributes", 0)
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)
    return bool(sys.platform == "win32" and (file_attrs & reparse_flag))


def find_project_env_file(start_dir: Path | str | None = None) -> Path | None:
    """Locate ``.env`` in explicit *start_dir* or the Ragshell repo root (never untrusted CWD)."""
    candidates: list[Path] = []
    if start_dir is not None:
        candidates.append(Path(start_dir).resolve(strict=False))

    repo_root = Path(__file__).resolve().parent.parent
    candidates.append(repo_root)

    seen: set[Path] = set()
    for directory in candidates:
        if directory in seen:
            continue
        seen.add(directory)
        env_path = directory / ".env"
        if _is_reparse_or_symlink(env_path):
            logger.warning("Skipping symlink/reparse .env file: %s", env_path)
            continue
        if env_path.is_file():
            return env_path
    return None


def parse_env_file(env_path: Path) -> dict[str, str]:
    """Parse ``KEY=VALUE`` pairs from a ``.env`` file cleanly (symlink- and size-guarded)."""
    if _is_reparse_or_symlink(env_path):
        raise PermissionError(f"Refusing to load symlink/reparse .env file: {env_path}")
    st = os.lstat(env_path)
    if st.st_size > _MAX_ENV_FILE_BYTES:
        raise ValueError(f".env file {env_path} exceeds {_MAX_ENV_FILE_BYTES} bytes limit")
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
            escaped = False
            for idx in range(1, len(value)):
                ch = value[idx]
                if escaped:
                    escaped = False
                    continue
                if ch == "\\":
                    escaped = True
                    continue
                if ch == quote:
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
    """Load allowlisted provider ``.env`` variables into ``os.environ``.

    Explicit OS shell variables are never overwritten on initial load. When
    ``override_dotenv_keys=True`` (explicit reload), keys previously loaded
    from ``.env`` or missing in ``os.environ`` are refreshed cleanly.
    """
    global _LAST_ENV_FILE
    target = Path(env_path) if env_path is not None else find_project_env_file()
    if target is None or _is_reparse_or_symlink(target) or not target.is_file():
        _LAST_ENV_FILE = None
        return None

    values = parse_env_file(target)
    for key, val in values.items():
        if key not in _ALLOWED_DOTENV_KEYS:
            logger.warning("Ignoring non-allowlisted .env key %r", key)
            continue
        if key not in os.environ or (override_dotenv_keys and key in _LOADED_FROM_DOTENV):
            os.environ[key] = val
            _LOADED_FROM_DOTENV.add(key)

    _LAST_ENV_FILE = target
    return target


def get_loaded_env_file() -> str | None:
    """Return the path string of the last loaded ``.env`` file, if any."""
    return str(_LAST_ENV_FILE) if _LAST_ENV_FILE else None
