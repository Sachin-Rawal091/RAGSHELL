"""Rotating, secret-redacting structured logging configuration for Ragshell Engine."""

from __future__ import annotations

import logging
import os
import re
import threading
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any, Callable, Iterable

from engine.paths import resolve_runtime_paths

LOG_MAX_BYTES = 5 * 1024 * 1024  # 5 MiB per file
LOG_BACKUP_COUNT = 5

_SECRET_PATTERN_RE = re.compile(
    r"(?i)"
    r"("
    r"(?:"
    r"authorization[\"']?\s*:\s*[\"']?(?:bearer|basic)\s+|"
    r"bearer\s+|"
    r"(?:set-)?cookie[\"']?\s*:\s*[\"']?|"
    r"x-api-key[\"']?\s*:\s*[\"']?|"
    r"x-goog-api-key[\"']?\s*:\s*[\"']?|"
    r"x-ragshell-main-secret[\"']?\s*:\s*[\"']?|"
    r"[\"']?(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|"
    r"auth[_-]?token|ws[_-]?ticket|token|secret|password|credential)[\"']?\s*[=:]\s*[\"']?"
    r")([^\s\"',;}{&]+)"
    r"|"
    r"\b(?:sk-[a-zA-Z0-9_-]{8,}|gsk_[a-zA-Z0-9_-]{8,}|AIza[a-zA-Z0-9_-]{8,})\b"
    r")"
)

_PROVIDER_LOCK = threading.Lock()
_SECRET_PROVIDERS: list[Callable[[], Iterable[str]]] = []
_PROVIDERS_EPOCH = 0
_SORTED_SECRET_CACHE: tuple[tuple[str, ...], tuple[str, ...]] = ((), ())


def _mask_pattern_match(match: re.Match[str]) -> str:
    header_val = match.group(2)
    full = match.group(0)
    if header_val:
        prefix = full[: len(full) - len(header_val)]
        return f"{prefix}[REDACTED]"
    return "[REDACTED]"


def _sorted_unique_secrets(secrets: Iterable[str]) -> tuple[str, ...]:
    """Return deduplicated secret strings sorted longest-first via a single-entry cache."""
    global _SORTED_SECRET_CACHE
    raw = tuple(s for s in secrets if isinstance(s, str) and len(s) >= 4)
    if not raw:
        return ()
    cached_raw, cached_sorted = _SORTED_SECRET_CACHE
    if raw == cached_raw:
        return cached_sorted
    sorted_vals = tuple(sorted(set(raw), key=len, reverse=True))
    _SORTED_SECRET_CACHE = (raw, sorted_vals)
    return sorted_vals


def _scrub_prepared(text: str, sorted_secrets: tuple[str, ...]) -> str:
    if not text:
        return text
    masked = _SECRET_PATTERN_RE.sub(_mask_pattern_match, text)
    if sorted_secrets:
        for secret in sorted_secrets:
            masked = masked.replace(secret, "[REDACTED]")
    return masked


def register_runtime_secret_provider(
    provider: Callable[[], Iterable[str]],
) -> Callable[[], None]:
    """Register a dynamic callback returning live secret strings to redact from logs."""
    global _PROVIDERS_EPOCH
    with _PROVIDER_LOCK:
        _SECRET_PROVIDERS.append(provider)
        _PROVIDERS_EPOCH += 1

    def _unregister() -> None:
        global _PROVIDERS_EPOCH
        with _PROVIDER_LOCK:
            try:
                _SECRET_PROVIDERS.remove(provider)
                _PROVIDERS_EPOCH += 1
            except ValueError:
                pass

    return _unregister


def _collect_live_secrets(
    extra_provider: Callable[[], Iterable[str]] | None = None,
) -> tuple[str, ...]:
    collected: list[str] = []
    if extra_provider is not None:
        try:
            for item in extra_provider():
                if isinstance(item, str) and len(item) >= 4:
                    collected.append(item)
        except Exception:
            pass
    with _PROVIDER_LOCK:
        providers = list(_SECRET_PROVIDERS)
    for prov in providers:
        try:
            for item in prov():
                if isinstance(item, str) and len(item) >= 4:
                    collected.append(item)
        except Exception:
            pass
    return _sorted_unique_secrets(collected)


def scrub_log_text(text: str, extra_secrets: Iterable[str] = ()) -> str:
    """Scrub exact runtime secret values and common credential patterns from log lines."""
    if not text:
        return text
    if isinstance(extra_secrets, tuple) and _SORTED_SECRET_CACHE[1] is extra_secrets:
        return _scrub_prepared(text, extra_secrets)
    return _scrub_prepared(text, _sorted_unique_secrets(extra_secrets))


def safe_error_summary(
    exc_or_text: Any,
    extra_secrets: Iterable[str] = (),
    *,
    max_len: int = 320,
) -> str:
    """Scrub secrets from the full text FIRST, then truncate to *max_len* characters."""
    raw = str(exc_or_text)
    scrubbed = scrub_log_text(raw, extra_secrets)
    if max_len > 0 and len(scrubbed) > max_len:
        return scrubbed[: max(0, max_len - 3)] + "..."
    return scrubbed


class SecretRedactingFilter(logging.Filter):
    """Logging filter rewriting messages and args to scrub active secrets."""

    def __init__(self, runtime_secrets_getter: Callable[[], Iterable[str]] | None = None) -> None:
        super().__init__()
        self._runtime_secrets_getter = runtime_secrets_getter

    def filter(self, record: logging.LogRecord) -> bool:
        live = _collect_live_secrets(self._runtime_secrets_getter)
        # Preserve Uvicorn AccessFormatter's 5-tuple args while scrubbing every string element
        if (
            record.name == "uvicorn.access"
            and isinstance(record.args, tuple)
            and len(record.args) == 5
        ):
            record.args = tuple(
                a
                if isinstance(a, (int, float)) and not isinstance(a, bool)
                else _scrub_prepared(str(a), live)
                for a in record.args
            )
        else:
            try:
                rendered = record.getMessage()
            except Exception:
                rendered = str(record.msg)
            record.msg = _scrub_prepared(rendered, live)
            record.args = None
        if record.exc_text:
            record.exc_text = _scrub_prepared(record.exc_text, live)
        sig = (id(self._runtime_secrets_getter), _PROVIDERS_EPOCH, live)
        setattr(record, "_ragshell_scrubbed_sig", sig)
        return True


class RedactingFormatter(logging.Formatter):
    """Formatter guaranteeing formatted exception tracebacks are also secret-scrubbed."""

    def __init__(
        self,
        fmt: str = "%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        datefmt: str | None = "%Y-%m-%dT%H:%M:%S%z",
        runtime_secrets_getter: Callable[[], Iterable[str]] | None = None,
    ) -> None:
        super().__init__(fmt=fmt, datefmt=datefmt)
        self._runtime_secrets_getter = runtime_secrets_getter

    def formatException(self, ei: Any) -> str:
        raw = super().formatException(ei)
        return _scrub_prepared(raw, _collect_live_secrets(self._runtime_secrets_getter))

    def format(self, record: logging.LogRecord) -> str:
        formatted = super().format(record)
        live = _collect_live_secrets(self._runtime_secrets_getter)
        expected_sig = (id(self._runtime_secrets_getter), _PROVIDERS_EPOCH, live)
        if getattr(record, "_ragshell_scrubbed_sig", None) == expected_sig:
            return formatted
        return _scrub_prepared(formatted, live)


def resolve_log_directory(explicit_dir: Path | str | None = None) -> Path:
    if explicit_dir is not None:
        return Path(explicit_dir).expanduser().resolve()
    env_dir = (os.environ.get("RAGSHELL_LOG_DIR") or "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return (resolve_runtime_paths().data_dir / "logs").resolve()


def _chmod_owner_only(path: Path, mode: int) -> None:
    """Apply restrictive POSIX permissions (best effort; no-op on Windows)."""
    if os.name == "nt":
        return
    try:
        os.chmod(path, mode)
    except OSError:
        pass


def _attach_rotating_handler(
    target_logger: logging.Logger,
    *,
    log_file: Path,
    canonical_target: str,
    redacting_filter: logging.Filter,
    formatter: logging.Formatter,
    level: int,
) -> None:
    target_logger.setLevel(min(target_logger.level or level, level))
    for existing in list(target_logger.handlers):
        if not any(isinstance(f, SecretRedactingFilter) for f in existing.filters):
            existing.addFilter(redacting_filter)
        if (
            isinstance(existing, RotatingFileHandler)
            and os.path.abspath(existing.baseFilename) == canonical_target
        ):
            return

    handler = RotatingFileHandler(
        log_file,
        maxBytes=LOG_MAX_BYTES,
        backupCount=LOG_BACKUP_COUNT,
        encoding="utf-8",
    )
    _chmod_owner_only(log_file, 0o600)
    handler.setLevel(level)
    handler.addFilter(redacting_filter)
    handler.setFormatter(formatter)
    target_logger.addHandler(handler)


def configure_logging(
    *,
    log_dir: Path | str | None = None,
    runtime_secrets_getter: Callable[[], Iterable[str]] | None = None,
    logger_name: str | None = None,
    level: int = logging.INFO,
) -> Path:
    """Attach a 5 MiB x 5 rotating, secret-redacting file handler safely without duplication."""
    target_dir = resolve_log_directory(log_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    _chmod_owner_only(target_dir, 0o700)
    log_file = target_dir / "ragshell-engine.log"

    canonical_target = str(log_file.resolve())
    redacting_filter = SecretRedactingFilter(runtime_secrets_getter=runtime_secrets_getter)
    formatter = RedactingFormatter(runtime_secrets_getter=runtime_secrets_getter)

    if logger_name:
        _attach_rotating_handler(
            logging.getLogger(logger_name),
            log_file=log_file,
            canonical_target=canonical_target,
            redacting_filter=redacting_filter,
            formatter=formatter,
            level=level,
        )
        return log_file

    _attach_rotating_handler(
        logging.getLogger(),
        log_file=log_file,
        canonical_target=canonical_target,
        redacting_filter=redacting_filter,
        formatter=formatter,
        level=level,
    )
    for uv_name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        uv_logger = logging.getLogger(uv_name)
        uv_logger.setLevel(min(uv_logger.level or level, level))
        for existing in list(uv_logger.handlers):
            if not any(isinstance(f, SecretRedactingFilter) for f in existing.filters):
                existing.addFilter(redacting_filter)
        # Only add our RotatingFileHandler directly if Uvicorn disabled propagation;
        # otherwise logs naturally propagate cleanly once to the root RotatingFileHandler.
        if not uv_logger.propagate:
            _attach_rotating_handler(
                uv_logger,
                log_file=log_file,
                canonical_target=canonical_target,
                redacting_filter=redacting_filter,
                formatter=formatter,
                level=level,
            )
    return log_file
