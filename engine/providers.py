"""Hybrid local + cloud provider catalog, profile presets, and secret resolution.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import threading
import urllib.parse
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

import httpx

from engine.security import (
    build_pinned_url,
    get_blocked_engine_ports,
    is_ip_literal,
    normalize_ip,
    normalize_origin,
    redact_secrets,
    validate_and_pin_url,
    validate_resolved_ip,
)
from engine.store import RunStore


@dataclass(frozen=True)
class ProviderSpec:
    id: str
    label: str
    kind: str  # "local" | "cloud" | "custom"
    env_var: str | None
    alt_env_vars: tuple[str, ...]
    default_base_url: str | None
    supports_chat: bool
    supports_embeddings: bool
    model_prefix: str | None
    chat_models: tuple[str, ...]
    embedding_models: tuple[dict[str, Any], ...]
    default_chat_model: str | None = None
    embedding_note: str | None = None


PROVIDER_SPECS: dict[str, ProviderSpec] = {
    "ollama": ProviderSpec(
        id="ollama",
        label="Ollama (Local)",
        kind="local",
        env_var=None,
        alt_env_vars=(),
        default_base_url="http://127.0.0.1:11434",
        supports_chat=True,
        supports_embeddings=True,
        model_prefix="ollama",
        default_chat_model="ollama/llama3.1:8b",
        chat_models=(
            "ollama/llama3.1:8b",
            "ollama/qwen2.5:7b",
            "ollama/mistral:7b",
            "ollama/llama3.2",
            "ollama/gemma3",
        ),
        embedding_models=(
            {"id": "ollama/nomic-embed-text", "dimension": 768},
            {"id": "ollama/mxbai-embed-large", "dimension": 1024},
            {"id": "ollama/bge-m3", "dimension": 1024},
        ),
    ),
    "gemini": ProviderSpec(
        id="gemini",
        label="Google Gemini",
        kind="cloud",
        env_var="GEMINI_API_KEY",
        alt_env_vars=("GOOGLE_API_KEY",),
        default_base_url=None,
        supports_chat=True,
        supports_embeddings=True,
        model_prefix="gemini",
        default_chat_model="gemini/gemini-3.5-flash-lite",
        chat_models=(
            "gemini/gemini-3.5-flash-lite",
            "gemini/gemini-3.1-pro-preview",
            "gemini/gemini-3.5-flash",
            "gemini/gemini-3.6-flash",
            "gemini/gemini-flash-latest",
            "gemini/gemini-pro-latest",
        ),
        embedding_models=(
            {"id": "gemini/gemini-embedding-001", "dimension": 3072},
            {"id": "gemini/gemini-embedding-2", "dimension": 3072},
        ),
    ),
    "groq": ProviderSpec(
        id="groq",
        label="Groq",
        kind="cloud",
        env_var="GROQ_API_KEY",
        alt_env_vars=(),
        default_base_url="https://api.groq.com/openai/v1",
        supports_chat=True,
        supports_embeddings=False,
        model_prefix="groq",
        default_chat_model="groq/llama-3.3-70b-versatile",
        chat_models=(
            "groq/llama-3.3-70b-versatile",
            "groq/llama-3.1-8b-instant",
            "groq/openai/gpt-oss-120b",
            "groq/openai/gpt-oss-20b",
            "groq/qwen/qwen3.8-27b",
        ),
        embedding_models=(),
        embedding_note=(
            "Groq provides fast chat inference only; use Ollama, OpenAI, Gemini, or "
            "OpenRouter on litellm_embedder."
        ),
    ),
    "openai": ProviderSpec(
        id="openai",
        label="OpenAI",
        kind="cloud",
        env_var="OPENAI_API_KEY",
        alt_env_vars=(),
        default_base_url="https://api.openai.com/v1",
        supports_chat=True,
        supports_embeddings=True,
        model_prefix=None,
        default_chat_model="gpt-5.4-mini",
        chat_models=(
            "gpt-5.4-mini",
            "gpt-5.4",
            "gpt-4.1-mini",
            "gpt-4o-mini",
            "gpt-4o",
        ),
        embedding_models=(
            {"id": "text-embedding-3-small", "dimension": 1536},
            {"id": "text-embedding-3-large", "dimension": 3072},
            {"id": "text-embedding-ada-002", "dimension": 1536},
        ),
    ),
    "anthropic": ProviderSpec(
        id="anthropic",
        label="Anthropic",
        kind="cloud",
        env_var="ANTHROPIC_API_KEY",
        alt_env_vars=("ANTHROPIC_AUTH_TOKEN",),
        default_base_url="https://api.anthropic.com",
        supports_chat=True,
        supports_embeddings=False,
        model_prefix="anthropic",
        default_chat_model="anthropic/claude-sonnet-4-6",
        chat_models=(
            "anthropic/claude-sonnet-4-6",
            "anthropic/claude-haiku-4-5",
            "anthropic/claude-opus-4-6",
            "anthropic/claude-sonnet-5",
        ),
        embedding_models=(),
        embedding_note=(
            "Anthropic does not expose an embeddings API; pair with Ollama, OpenAI, "
            "Gemini, or OpenRouter on litellm_embedder."
        ),
    ),
    "openrouter": ProviderSpec(
        id="openrouter",
        label="OpenRouter",
        kind="cloud",
        env_var="OPENROUTER_API_KEY",
        alt_env_vars=(),
        default_base_url="https://openrouter.ai/api/v1",
        supports_chat=True,
        supports_embeddings=True,
        model_prefix="openrouter",
        default_chat_model="openrouter/openai/gpt-5.4-mini",
        chat_models=(
            "openrouter/openai/gpt-5.4-mini",
            "openrouter/anthropic/claude-sonnet-4-6",
            "openrouter/google/gemini-3.5-flash-lite",
            "openrouter/deepseek/deepseek-v4-flash",
            "openrouter/openai/gpt-4o-mini",
        ),
        embedding_models=(
            {"id": "openrouter/openai/text-embedding-3-small", "dimension": 1536},
            {"id": "openrouter/openai/text-embedding-3-large", "dimension": 3072},
        ),
    ),
    "openai_compatible": ProviderSpec(
        id="openai_compatible",
        label="OpenAI-Compatible (Custom URL)",
        kind="custom",
        env_var=None,
        alt_env_vars=(),
        default_base_url="http://127.0.0.1:1234/v1",
        supports_chat=True,
        supports_embeddings=True,
        model_prefix="openai",
        default_chat_model=None,
        chat_models=("openai/local-model",),
        embedding_models=({"id": "openai/local-embed", "dimension": 768},),
    ),
}

BUILTIN_PROFILE_DEFAULTS: dict[str, dict[str, Any]] = {
    "ollama_local": {
        "id": "ollama_local",
        "provider": "ollama",
        "base_url": "http://127.0.0.1:11434",
        "secret_ref": None,
        "builtin": True,
    },
    "gemini_cloud": {
        "id": "gemini_cloud",
        "provider": "gemini",
        "base_url": None,
        "secret_ref": "provider_key:gemini_cloud",
        "builtin": True,
    },
    "groq_cloud": {
        "id": "groq_cloud",
        "provider": "groq",
        "base_url": None,
        "secret_ref": "provider_key:groq_cloud",
        "builtin": True,
    },
    "openai_cloud": {
        "id": "openai_cloud",
        "provider": "openai",
        "base_url": None,
        "secret_ref": "provider_key:openai_cloud",
        "builtin": True,
    },
    "anthropic_cloud": {
        "id": "anthropic_cloud",
        "provider": "anthropic",
        "base_url": None,
        "secret_ref": "provider_key:anthropic_cloud",
        "builtin": True,
    },
    "openrouter_cloud": {
        "id": "openrouter_cloud",
        "provider": "openrouter",
        "base_url": None,
        "secret_ref": "provider_key:openrouter_cloud",
        "builtin": True,
    },
}

DEFAULT_PROFILE_BY_PROVIDER: dict[str, str] = {
    "ollama": "ollama_local",
    "ollama_chat": "ollama_local",
    "gemini": "gemini_cloud",
    "groq": "groq_cloud",
    "openai": "openai_cloud",
    "anthropic": "anthropic_cloud",
    "openrouter": "openrouter_cloud",
}


def default_secret_ref(profile_id: str) -> str:
    """Return canonical keychain reference string for a profile."""
    return f"provider_key:{profile_id}"


_GROUPED_CATALOG_CACHE: (
    tuple[tuple[int, int, str], dict[str, tuple[list[str], list[dict[str, Any]]]]] | None
) = None
_STATIC_MODEL_COST_CACHE: dict[str, Any] | None = None
_MODEL_COST_LOCK = threading.Lock()
_SKIP_MODEL_TOKENS = (
    "ft:",
    "computer-use",
    "deep-research",
    "safeguard",
    "prompt-guard",
    "-tts",
    "audio",
    "realtime",
    "transcribe",
    "dall-e",
    "image",
    "sora",
    "veo",
    "imagen",
    "robotics",
    "codex-",
    "-search",
    "daybreak-",
    "chat-latest",
    "aqa",
    "bison",
    "gecko",
    "lyria-",
    "learnlm-",
    "genie-",
)
_KNOWN_EMBEDDING_DIMS = (
    ("nomic-embed-text", 768),
    ("mxbai-embed-large", 1024),
    ("bge-m3", 1024),
    ("all-minilm", 384),
    ("snowflake-arctic-embed", 1024),
    ("text-embedding-3-small", 1536),
    ("text-embedding-3-large", 3072),
    ("text-embedding-ada-002", 1536),
    ("gemini-embedding-001", 3072),
    ("gemini-embedding-2", 3072),
    ("text-embedding-004", 768),
    ("embedding-001", 768),
)


def release_static_model_cost_cache() -> bool:
    """Drop the backup model_cost dict once LiteLLM's live copy is loaded (~23.5 MB RAM)."""
    global _STATIC_MODEL_COST_CACHE
    with _MODEL_COST_LOCK:
        if _STATIC_MODEL_COST_CACHE is None:
            return False
        _STATIC_MODEL_COST_CACHE = None
        return True


def _get_model_cost_map() -> dict[str, Any]:
    """Return LiteLLM's model_cost dict without forcing an eager 5s `import litellm`.

    When `litellm` is already loaded in `sys.modules`, its live `model_cost`
    mapping is used directly; otherwise we load and cache LiteLLM's bundled
    `model_prices_and_context_window_backup.json` cleanly off `find_spec`.
    """
    global _STATIC_MODEL_COST_CACHE

    litellm_mod = sys.modules.get("litellm")
    if litellm_mod is not None:
        if _STATIC_MODEL_COST_CACHE is not None:
            release_static_model_cost_cache()
        mc = getattr(litellm_mod, "model_cost", None)
        return mc if isinstance(mc, dict) else {}

    cached = _STATIC_MODEL_COST_CACHE
    if cached is not None:
        return cached

    with _MODEL_COST_LOCK:
        if _STATIC_MODEL_COST_CACHE is not None:
            return _STATIC_MODEL_COST_CACHE
        try:
            spec = importlib.util.find_spec("litellm")
            roots: list[Path] = []
            if spec is not None:
                if spec.origin:
                    roots.append(Path(spec.origin).parent)
                if spec.submodule_search_locations:
                    roots.extend(Path(loc) for loc in spec.submodule_search_locations)
            for root in roots:
                backup_path = root / "model_prices_and_context_window_backup.json"
                if backup_path.is_file():
                    loaded = json.loads(backup_path.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        _STATIC_MODEL_COST_CACHE = loaded
                        return loaded
        except Exception:
            pass

        try:
            os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
            import litellm

            mc = getattr(litellm, "model_cost", None)
            return mc if isinstance(mc, dict) else {}
        except Exception:
            return {}


def _known_embedding_dimension(model_id: str) -> int | None:
    low = model_id.lower()
    for token, dim in _KNOWN_EMBEDDING_DIMS:
        if token in low:
            return dim
    return None


def _is_embedding_model_id(model_id: str) -> bool:
    low = model_id.lower()
    return any(
        tok in low for tok in ("embed", "nomic-embed", "mxbai", "bge-", "bge/", "minilm", "e5-")
    )


def _should_skip_catalog_model(model_id: str) -> bool:
    low = model_id.lower()
    if any(tok in low for tok in _SKIP_MODEL_TOKENS):
        return True
    # Skip dated snapshot clones when unpinned versions exist
    parts = low.rsplit("-", 1)
    if len(parts) == 2 and parts[1].isdigit() and len(parts[1]) in (4, 8):
        return True
    return False


def _is_model_deprecated(
    model_id: str,
    model_cost: dict[str, Any],
    today_iso: str,
) -> bool:
    candidates = (
        model_id,
        model_id.removeprefix("anthropic/"),
        model_id.removeprefix("openai/"),
    )
    for key in candidates:
        meta = model_cost.get(key)
        if not isinstance(meta, dict):
            continue
        dep = meta.get("deprecation_date")
        if dep and str(dep) <= today_iso:
            return True
    return False


def _build_grouped_catalog_cache(
    mc: dict[str, Any],
    today_iso: str,
) -> dict[str, tuple[list[str], list[dict[str, Any]]]]:
    """Build per-provider active model lists in a single pass over model_cost."""
    extra_chat_by_prov: dict[str, list[str]] = {sid: [] for sid in PROVIDER_SPECS}
    extra_emb_by_prov: dict[str, list[dict[str, Any]]] = {sid: [] for sid in PROVIDER_SPECS}
    seen_chat_by_prov: dict[str, set[str]] = {
        sid: set(spec.chat_models) for sid, spec in PROVIDER_SPECS.items()
    }
    seen_emb_by_prov: dict[str, set[str]] = {
        sid: {str(m["id"]) for m in spec.embedding_models} for sid, spec in PROVIDER_SPECS.items()
    }

    for raw_id, meta in mc.items():
        if not isinstance(meta, dict):
            continue
        prov = str(meta.get("litellm_provider", "")).lower()
        target_sid = "ollama" if prov in ("ollama", "ollama_chat") else prov
        spec = PROVIDER_SPECS.get(target_sid)
        if spec is None:
            continue

        mode = str(meta.get("mode", "")).lower()
        if mode not in ("chat", "embedding"):
            continue
        if _should_skip_catalog_model(raw_id):
            continue
        dep = meta.get("deprecation_date")
        if dep and str(dep) <= today_iso:
            continue

        normalized_id = normalize_model_for_provider(raw_id, spec.id)
        if mode == "embedding" and spec.supports_embeddings:
            seen_emb = seen_emb_by_prov[target_sid]
            if normalized_id not in seen_emb:
                seen_emb.add(normalized_id)
                raw_dim = meta.get("output_vector_size")
                dim = (
                    int(raw_dim)
                    if isinstance(raw_dim, int) and raw_dim > 0
                    else _known_embedding_dimension(normalized_id)
                )
                extra_emb_by_prov[target_sid].append(
                    {"id": normalized_id, "dimension": dim or 1536}
                )
        elif mode == "chat" and spec.supports_chat:
            seen_chat = seen_chat_by_prov[target_sid]
            if normalized_id not in seen_chat:
                seen_chat.add(normalized_id)
                extra_chat_by_prov[target_sid].append(normalized_id)

    grouped: dict[str, tuple[list[str], list[dict[str, Any]]]] = {}
    for sid, spec in PROVIDER_SPECS.items():
        chats = list(spec.chat_models)
        chats.extend(sorted(extra_chat_by_prov[sid]))
        embs = [dict(m) for m in spec.embedding_models]
        embs.extend(sorted(extra_emb_by_prov[sid], key=lambda item: str(item["id"])))
        grouped[sid] = (chats, embs)
    return grouped


def _get_grouped_catalog_map() -> dict[str, tuple[list[str], list[dict[str, Any]]]]:
    """Return the cached grouped catalog map across all supported providers."""
    global _GROUPED_CATALOG_CACHE
    mc = _get_model_cost_map()
    today_iso = date.today().isoformat()
    cache_key = (id(mc), len(mc), today_iso)
    with _MODEL_COST_LOCK:
        if _GROUPED_CATALOG_CACHE is None or _GROUPED_CATALOG_CACHE[0] != cache_key:
            _GROUPED_CATALOG_CACHE = (cache_key, _build_grouped_catalog_cache(mc, today_iso))
        return _GROUPED_CATALOG_CACHE[1]


def _collect_litellm_catalog_models(
    spec: ProviderSpec,
    grouped_map: dict[str, tuple[list[str], list[dict[str, Any]]]] | None = None,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Merge curated defaults with active installed LiteLLM model catalog entries (cached)."""
    catalog_map = grouped_map if grouped_map is not None else _get_grouped_catalog_map()
    cached_chats, cached_embs = catalog_map.get(
        spec.id, (list(spec.chat_models), [dict(m) for m in spec.embedding_models])
    )
    return list(cached_chats), [dict(m) for m in cached_embs]


def get_provider_catalog() -> list[dict[str, Any]]:
    """Return serializable metadata for all supported local and cloud providers."""
    grouped_map = _get_grouped_catalog_map()
    items: list[dict[str, Any]] = []
    for spec in PROVIDER_SPECS.values():
        chat_models, emb_models = _collect_litellm_catalog_models(spec, grouped_map=grouped_map)
        items.append(
            {
                "id": spec.id,
                "label": spec.label,
                "kind": spec.kind,
                "env_var": spec.env_var,
                "alt_env_vars": list(spec.alt_env_vars),
                "default_base_url": spec.default_base_url,
                "supports_chat": spec.supports_chat,
                "supports_embeddings": spec.supports_embeddings,
                "model_prefix": spec.model_prefix,
                "default_chat_model": spec.default_chat_model,
                "chat_models": chat_models,
                "embedding_models": emb_models,
                "embedding_note": spec.embedding_note,
            }
        )
    return items


def get_default_chat_model(provider_id: str | None) -> str | None:
    """Return the explicitly maintained default chat model for *provider_id*, if any."""
    clean = (provider_id or "").strip().lower()
    if clean == "ollama_chat":
        clean = "ollama"
    spec = PROVIDER_SPECS.get(clean)
    return spec.default_chat_model if spec is not None else None


def _infer_explicit_model_provider(model: str) -> str | None:
    """Return provider only when *model* carries an explicit route or vendor prefix."""
    lowered = (model or "").strip().lower()
    if not lowered:
        return None
    for prefix in ("ollama_chat/", "ollama/"):
        if lowered.startswith(prefix):
            return "ollama"
    for prefix in ("gemini/", "groq/", "anthropic/", "openrouter/"):
        if lowered.startswith(prefix):
            return prefix.rstrip("/")
    if lowered.startswith("openai/"):
        return "openai"
    if lowered.startswith("claude-"):
        return "anthropic"
    if lowered.startswith("gemini-"):
        return "gemini"
    if lowered.startswith(("gpt-", "o1", "o3", "o4", "chatgpt-", "text-embedding-")):
        return "openai"
    return None


def validate_model_compatible_with_profile(model: str, provider: str | None) -> None:
    """Reject explicit provider_profile + explicit model conflicts without mutating either."""
    cleaned_model = (model or "").strip()
    clean_prov = (provider or "").strip().lower()
    if clean_prov == "ollama_chat":
        clean_prov = "ollama"
    if not cleaned_model or not clean_prov:
        return

    spec = PROVIDER_SPECS.get(clean_prov)
    if clean_prov == "openrouter":
        # OpenRouter aggregates multi-vendor slugs (e.g. openai/gpt-4o-mini,
        # anthropic/claude-...) and openrouter/... routes, while rejecting unrelated
        # runtime-specific prefixes such as ollama/, gemini/, or groq/.
        explicit_route = cleaned_model.split("/", 1)[0].lower() if "/" in cleaned_model else None
        if explicit_route in ("ollama", "ollama_chat", "gemini", "groq"):
            raise ValueError(
                f"Model {cleaned_model!r} targets {explicit_route!r}, which conflicts with "
                f"selected profile provider {clean_prov!r}."
            )
        return

    if spec is not None and spec.kind == "custom":
        # Custom OpenAI-compatible endpoints may serve arbitrary custom model slugs,
        # but block obvious conflicting native non-OpenAI provider route prefixes.
        explicit_route = cleaned_model.split("/", 1)[0].lower() if "/" in cleaned_model else None
        if explicit_route in (
            "ollama",
            "ollama_chat",
            "gemini",
            "groq",
            "anthropic",
            "openrouter",
        ):
            raise ValueError(
                f"Model {cleaned_model!r} targets {explicit_route!r}, which conflicts with "
                f"custom profile provider {clean_prov!r}."
            )
        return

    explicit_model_prov = _infer_explicit_model_provider(cleaned_model)
    if explicit_model_prov is not None and explicit_model_prov != clean_prov:
        raise ValueError(
            f"Model {cleaned_model!r} belongs to provider {explicit_model_prov!r}, "
            f"which is incompatible with selected profile provider {clean_prov!r}."
        )


def infer_provider_from_model(model: str) -> str | None:
    """Infer LiteLLM provider key cleanly from a model identifier."""
    lowered = (model or "").strip().lower()
    if not lowered:
        return None

    for prefix in ("ollama_chat/", "ollama/"):
        if lowered.startswith(prefix):
            return "ollama"
    for prefix in ("gemini/", "groq/", "anthropic/", "openrouter/"):
        if lowered.startswith(prefix):
            return prefix.rstrip("/")
    if lowered.startswith("openai/"):
        return "openai"

    if lowered.startswith("claude-"):
        return "anthropic"
    if lowered.startswith(("gpt-", "o1", "o3", "o4", "text-embedding-")):
        return "openai"

    try:
        from litellm.utils import get_llm_provider

        _, prov, _, _ = get_llm_provider(model)
        if prov:
            norm = prov.lower()
            return "ollama" if norm == "ollama_chat" else norm
    except Exception:
        pass
    return None


def normalize_model_for_provider(model: str, provider: str | None) -> str:
    """Ensure model identifier uses the provider prefix expected by LiteLLM."""
    cleaned = (model or "").strip()
    if not provider or not cleaned:
        return cleaned
    spec = PROVIDER_SPECS.get(provider)
    if spec is None or not spec.model_prefix:
        return cleaned

    prefix = f"{spec.model_prefix}/"
    if cleaned.lower().startswith(prefix):
        return cleaned

    if provider == "ollama" and cleaned.lower().startswith("ollama_chat/"):
        return cleaned

    # OpenRouter expects openrouter/<vendor>/<model>, OpenAI-compatible uses openai/<model>
    if provider == "anthropic" and cleaned.lower().startswith("claude-"):
        return cleaned

    return f"{prefix}{cleaned}"


def get_env_api_key(provider: str | None) -> str | None:
    """Look up API key from process environment or auto-loaded .env variables."""
    if not provider:
        return None
    spec = PROVIDER_SPECS.get(provider)
    if spec is None:
        return None
    keys_to_check = [k for k in (spec.env_var, *spec.alt_env_vars) if k]
    for env_name in keys_to_check:
        val = os.environ.get(env_name, "").strip()
        if val:
            return val
    return None


def _get_stored_or_builtin_profile(
    profile_id: str,
    store: RunStore | None,
) -> dict[str, Any] | None:
    if store is not None:
        saved = store.get_provider_profile(profile_id)
        if saved is not None:
            merged = dict(saved)
            merged["builtin"] = profile_id in BUILTIN_PROFILE_DEFAULTS
            return merged
    builtin = BUILTIN_PROFILE_DEFAULTS.get(profile_id)
    return dict(builtin) if builtin else None


def resolve_secret_status(
    profile: dict[str, Any],
    runtime_secrets: dict[str, str] | None = None,
) -> tuple[bool, str]:
    """Return ``(has_key, key_source)`` without ever exposing secret values."""
    provider = str(profile.get("provider", "")).lower()
    spec = PROVIDER_SPECS.get(provider)
    if spec is not None and spec.kind == "local":
        return True, "local"

    secrets = runtime_secrets or {}
    secret_ref = profile.get("secret_ref") or default_secret_ref(str(profile.get("id", "")))
    if secret_ref and secrets.get(str(secret_ref)):
        return True, "keychain"

    if get_env_api_key(provider):
        return True, "env"

    return False, "none"


def list_effective_profiles(
    store: RunStore | None = None,
    runtime_secrets: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Merge built-in Local/Cloud defaults with DB profiles and safe key readiness status."""
    merged: dict[str, dict[str, Any]] = {
        pid: dict(data) for pid, data in BUILTIN_PROFILE_DEFAULTS.items()
    }
    if store is not None:
        for row in store.list_provider_profiles():
            pid = str(row["id"])
            entry = dict(row)
            entry["builtin"] = pid in BUILTIN_PROFILE_DEFAULTS
            merged[pid] = entry

    result: list[dict[str, Any]] = []
    for pid, profile in merged.items():
        has_key, key_source = resolve_secret_status(profile, runtime_secrets)
        result.append(
            {
                "id": pid,
                "provider": profile["provider"],
                "base_url": profile.get("base_url"),
                "secret_ref": profile.get("secret_ref")
                or (
                    None
                    if PROVIDER_SPECS.get(str(profile["provider"]), None)
                    and PROVIDER_SPECS[str(profile["provider"])].kind == "local"
                    else default_secret_ref(pid)
                ),
                "builtin": bool(profile.get("builtin", False)),
                "has_api_key": has_key,
                "key_source": key_source,
            }
        )
    return result


def _allowed_provider_origins(
    provider: str,
    profile: dict[str, Any] | None,
    store: RunStore | None,
) -> set[tuple[str, str, int]]:
    """Return normalized (scheme, host, port) origins permitted to receive provider secrets."""
    origins: set[tuple[str, str, int]] = set()
    spec = PROVIDER_SPECS.get(provider)
    if spec and spec.default_base_url:
        ori = normalize_origin(spec.default_base_url)
        if ori:
            origins.add(ori)
    if provider == "gemini":
        ori = normalize_origin("https://generativelanguage.googleapis.com")
        if ori:
            origins.add(ori)
    if profile and profile.get("base_url"):
        ori = normalize_origin(str(profile["base_url"]))
        if ori:
            origins.add(ori)
    if provider in ("ollama", "ollama_chat"):
        origins.add(("http", "localhost", 11434))
        env_ollama = os.environ.get("OLLAMA_API_BASE", "").strip()
        if env_ollama:
            ori = normalize_origin(env_ollama)
            if ori:
                origins.add(ori)
    return origins


def _validate_provider_api_base(api_base: str) -> tuple[str, str, int]:
    """Validate URL origin, domain-name DNS/SSRF safety, and HTTPS requirements."""
    origin = normalize_origin(api_base)
    if origin is None:
        raise ValueError(f"Invalid provider endpoint URL: {api_base!r}")

    scheme, host, port = origin
    blocked_ports = get_blocked_engine_ports()
    if host == "metadata.google.internal" or host.endswith(".internal") or host.endswith(".local"):
        raise PermissionError(f"Blocked internal/metadata provider endpoint hostname: {host!r}")

    if is_ip_literal(host):
        ip_obj = normalize_ip(host)
        validate_resolved_ip(
            ip_obj,
            port=port,
            allow_private_network=False,
            blocked_ports=blocked_ports,
        )
        is_loopback_target = ip_obj.is_loopback
    else:
        # Fail closed: require DNS resolution and verify all resolved IPs.
        pinned = validate_and_pin_url(
            api_base,
            allow_private_network=False,
            blocked_ports=blocked_ports,
        )
        is_loopback_target = all(normalize_ip(ip).is_loopback for ip in pinned.validated_ips)
        if is_loopback_target and port in blocked_ports:
            raise PermissionError(
                f"Blocked provider endpoint targeting engine loopback port {port}"
            )

    if scheme != "https" and not is_loopback_target:
        raise PermissionError(
            f"Refusing non-HTTPS remote provider endpoint {api_base!r}; use HTTPS."
        )
    return origin


def resolve_effective_provider_endpoint(
    *,
    provider_profile: str | None,
    model: str,
    explicit_api_base: str | None = None,
    store: RunStore | None = None,
    enforce_explicit_origin_allowlist: bool = True,
    validate_compatibility: bool = True,
) -> dict[str, Any]:
    """Resolve and validate the effective provider profile, model, and endpoint URL.

    Shared identically by both pre-run graph security checks and runtime execution so
    unapproved or conflicting endpoints are always rejected before external I/O.
    """
    profile_id = (provider_profile or "").strip()
    profile: dict[str, Any] | None = None
    explicit_profile_chosen = bool(profile_id and profile_id.lower() != "auto")
    clean_model = (model or "").strip()

    if explicit_profile_chosen:
        profile = _get_stored_or_builtin_profile(profile_id, store)
        if profile is None:
            raise ValueError(f"Unknown provider profile: {profile_id!r}")
        provider = str(profile["provider"]).lower()
        if validate_compatibility:
            validate_model_compatible_with_profile(clean_model, provider)
    else:
        provider = infer_provider_from_model(clean_model) or ""
        inferred_profile_id = DEFAULT_PROFILE_BY_PROVIDER.get(provider)
        if inferred_profile_id:
            profile = _get_stored_or_builtin_profile(inferred_profile_id, store)

    resolved_model = (
        normalize_model_for_provider(clean_model, provider)
        if explicit_profile_chosen
        else clean_model
    )

    clean_explicit_base = (explicit_api_base or "").strip() or None
    api_base: str | None = clean_explicit_base
    if api_base is None and profile and profile.get("base_url"):
        api_base = str(profile["base_url"]).strip() or None
    if api_base is None and provider in ("ollama", "ollama_chat"):
        env_ollama_base = os.environ.get("OLLAMA_API_BASE", "").strip()
        if env_ollama_base:
            api_base = env_ollama_base

    origin: tuple[str, str, int] | None = None
    validated_ips: list[str] = []
    if api_base is not None:
        parsed_origin = normalize_origin(api_base)
        if enforce_explicit_origin_allowlist and clean_explicit_base is not None:
            if parsed_origin is None:
                raise ValueError(f"Invalid provider api_base URL: {api_base!r}")
            allowed_origins = _allowed_provider_origins(provider, profile, store)
            if parsed_origin not in allowed_origins:
                raise PermissionError(
                    f"Refusing unapproved api_base override {api_base!r}; "
                    "save it as a Provider Profile in Settings first."
                )
        origin = _validate_provider_api_base(api_base)
        try:
            if is_ip_literal(origin[1]):
                validated_ips = [str(normalize_ip(origin[1]))]
            else:
                validated_ips = validate_and_pin_url(
                    api_base,
                    allow_private_network=False,
                    blocked_ports=get_blocked_engine_ports(),
                ).validated_ips
        except Exception:
            validated_ips = []

    return {
        "provider": provider or None,
        "profile": profile,
        "profile_id": (
            profile.get("id") if profile else (profile_id if explicit_profile_chosen else None)
        ),
        "resolved_model": resolved_model,
        "api_base": api_base,
        "origin": origin,
        "validated_ips": validated_ips,
    }


def resolve_provider_connection_details(
    *,
    provider_profile: str | None,
    model: str,
    explicit_api_base: str | None = None,
    store: RunStore | None = None,
    runtime_secrets: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Resolve provider, normalized model, api_base, api_key, and parsed origin."""
    secrets = runtime_secrets or {}
    endpoint = resolve_effective_provider_endpoint(
        provider_profile=provider_profile,
        model=model,
        explicit_api_base=explicit_api_base,
        store=store,
        enforce_explicit_origin_allowlist=True,
    )
    provider = str(endpoint["provider"] or "")
    profile = endpoint["profile"]
    resolved_model = str(endpoint["resolved_model"] or "")
    api_base: str | None = endpoint["api_base"]

    api_key: str | None = None
    if profile:
        secret_ref = profile.get("secret_ref") or default_secret_ref(str(profile.get("id", "")))
        if secret_ref and secrets.get(str(secret_ref)):
            api_key = secrets[str(secret_ref)]
    if api_key is None:
        api_key = get_env_api_key(provider)

    return {
        "provider": provider or None,
        "model": resolved_model,
        "api_base": api_base,
        "api_key": api_key,
        "origin": endpoint.get("origin"),
        "validated_ips": endpoint.get("validated_ips") or [],
        "profile_id": endpoint.get("profile_id"),
    }


def resolve_provider_connection(
    *,
    provider_profile: str | None,
    model: str,
    explicit_api_base: str | None = None,
    store: RunStore | None = None,
    runtime_secrets: dict[str, str] | None = None,
) -> dict[str, str | None]:
    """Resolve provider, normalized model string, api_base, and runtime api_key cleanly."""
    details = resolve_provider_connection_details(
        provider_profile=provider_profile,
        model=model,
        explicit_api_base=explicit_api_base,
        store=store,
        runtime_secrets=runtime_secrets,
    )
    return {
        "provider": details["provider"],
        "model": details["model"],
        "api_base": details["api_base"],
        "api_key": details["api_key"],
    }


def _openai_models_url(base_url: str) -> str:
    stripped = base_url.rstrip("/")
    if stripped.endswith(("/v1", "/v1beta")):
        return f"{stripped}/models"
    return f"{stripped}/v1/models"


async def probe_provider_models(
    *,
    provider: str,
    base_url: str | None = None,
    api_key: str | None = None,
    timeout: float = 5.0,
) -> dict[str, Any]:
    """Probe a local or cloud provider endpoint for reachability, auth, and live models."""
    norm_provider = (provider or "").strip().lower()
    spec = PROVIDER_SPECS.get(norm_provider)
    resolved_base = (
        (base_url or (spec.default_base_url if spec else None) or "").strip().rstrip("/")
    )

    if spec and spec.kind == "cloud" and not api_key:
        env_hint = spec.env_var or "API key"
        return {
            "ok": False,
            "code": None,
            "models": [],
            "chat_models": [],
            "embedding_models": [],
            "message": f"Missing {env_hint}. Configure it in Providers Settings or .env.",
        }

    if not resolved_base and norm_provider != "gemini":
        return {
            "ok": False,
            "code": None,
            "models": [],
            "chat_models": [],
            "embedding_models": [],
            "message": f"Missing base_url for provider {norm_provider!r}",
        }

    headers: dict[str, str] = {}
    url: str
    if norm_provider in ("ollama", "ollama_chat"):
        url = f"{resolved_base}/api/tags"
    elif norm_provider == "gemini":
        gemini_base = resolved_base or "https://generativelanguage.googleapis.com"
        url = f"{gemini_base}/v1beta/models?pageSize=100"
        if api_key:
            headers["x-goog-api-key"] = api_key
    elif norm_provider == "anthropic":
        anth_base = resolved_base or "https://api.anthropic.com"
        url = f"{anth_base}/v1/models"
        if api_key:
            headers["x-api-key"] = api_key
        headers["anthropic-version"] = "2023-06-01"
    else:
        url = _openai_models_url(resolved_base)
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"

    secret_values = [api_key] if api_key else []
    try:
        target = validate_and_pin_url(url, allow_private_network=False)
        if (
            any(not normalize_ip(ip).is_loopback for ip in target.validated_ips)
            and target.scheme != "https"
        ):
            raise PermissionError(f"Refusing non-HTTPS remote provider probe URL: {url!r}")
    except Exception as exc:
        return {
            "ok": False,
            "code": None,
            "models": [],
            "chat_models": [],
            "embedding_models": [],
            "message": redact_secrets(str(exc), secret_values),
        }

    req_headers = dict(headers)
    req_headers.setdefault("Host", target.original_netloc)
    extensions = (
        {"sni_hostname": target.original_host}
        if target.scheme == "https" and not target.is_ip_literal
        else {}
    )
    parsed_url = urllib.parse.urlsplit(url.strip())

    max_probe_bytes = 2 * 1024 * 1024  # 2 MiB hard ceiling
    raw_body_bytes = b""
    status_code = 0
    try:
        async with httpx.AsyncClient(
            timeout=timeout, follow_redirects=False, trust_env=False
        ) as client:
            last_err: Exception | None = None
            for idx, ip_str in enumerate(target.validated_ips):
                candidate_url = build_pinned_url(target.scheme, ip_str, target.port, parsed_url)
                try:
                    async with client.stream(
                        "GET", candidate_url, headers=req_headers, extensions=extensions
                    ) as resp:
                        status_code = resp.status_code
                        if status_code not in (301, 302, 303, 307, 308) and status_code < 400:
                            buf = bytearray()
                            async for chunk in resp.aiter_bytes():
                                buf.extend(chunk)
                                if len(buf) > max_probe_bytes:
                                    raise ValueError(
                                        "Provider models response exceeded "
                                        f"{max_probe_bytes} bytes"
                                    )
                            raw_body_bytes = bytes(buf)
                        last_err = None
                        break
                except httpx.ConnectError as exc:
                    last_err = exc
                    if idx + 1 >= len(target.validated_ips):
                        raise
            if last_err is not None:
                raise last_err
    except Exception as exc:
        return {
            "ok": False,
            "code": None,
            "models": [],
            "chat_models": [],
            "embedding_models": [],
            "message": redact_secrets(str(exc), secret_values),
        }

    if status_code in (301, 302, 303, 307, 308):
        return {
            "ok": False,
            "code": status_code,
            "models": [],
            "chat_models": [],
            "embedding_models": [],
            "message": (f"HTTP redirect ({status_code}) blocked on credentialed provider probe"),
        }

    if status_code >= 400:
        return {
            "ok": False,
            "code": status_code,
            "models": [],
            "chat_models": [],
            "embedding_models": [],
            "message": f"Provider returned HTTP {status_code}",
        }

    models: list[str] = []
    chat_models: list[str] = []
    embedding_models: list[dict[str, Any]] = []

    def _emb_entry(eid: str, default_dim: int = 768) -> dict[str, Any]:
        return {"id": eid, "dimension": _known_embedding_dimension(eid) or default_dim}

    try:
        data = json.loads(raw_body_bytes.decode("utf-8", errors="replace"))
        if norm_provider in ("ollama", "ollama_chat"):
            for m in data.get("models", []):
                if not isinstance(m, dict) or not m.get("name"):
                    continue
                model_id = normalize_model_for_provider(str(m["name"]), "ollama")
                models.append(model_id)
                if _is_embedding_model_id(model_id):
                    embedding_models.append(_emb_entry(model_id))
                else:
                    chat_models.append(model_id)
        elif norm_provider == "gemini":
            for m in data.get("models", []):
                if not isinstance(m, dict) or not m.get("name"):
                    continue
                short_name = str(m["name"]).removeprefix("models/")
                model_id = f"gemini/{short_name}"
                if _should_skip_catalog_model(short_name):
                    continue
                methods = m.get("supportedGenerationMethods")
                models.append(model_id)
                if isinstance(methods, list) and len(methods) > 0:
                    if "embedContent" in methods:
                        embedding_models.append(_emb_entry(model_id))
                    if "generateContent" in methods:
                        chat_models.append(model_id)
                elif _is_embedding_model_id(short_name):
                    embedding_models.append(_emb_entry(model_id))
                else:
                    chat_models.append(model_id)
        elif norm_provider == "anthropic":
            for m in data.get("data", []):
                if not isinstance(m, dict) or not m.get("id"):
                    continue
                model_id = f"anthropic/{m['id']}"
                models.append(model_id)
                chat_models.append(model_id)
        else:
            for m in data.get("data", []):
                if not isinstance(m, dict) or not m.get("id"):
                    continue
                raw_id = str(m["id"])
                model_id = normalize_model_for_provider(raw_id, norm_provider)
                if _should_skip_catalog_model(raw_id):
                    continue
                models.append(model_id)
                if spec and not spec.supports_embeddings:
                    chat_models.append(model_id)
                elif _is_embedding_model_id(raw_id):
                    embedding_models.append(_emb_entry(model_id, default_dim=1536))
                elif norm_provider != "openai" or raw_id.lower().startswith(
                    ("gpt-", "o1", "o3", "o4", "chatgpt-")
                ):
                    chat_models.append(model_id)
    except Exception:
        models = []
        chat_models = []
        embedding_models = []

    mc = _get_model_cost_map()
    today_iso = date.today().isoformat()

    def _sort_key_for(priority_map: dict[str, int], model_id: str) -> tuple[int, int, str]:
        return (
            1 if _is_model_deprecated(model_id, mc, today_iso) else 0,
            priority_map.get(model_id, len(priority_map)),
            model_id,
        )

    preferred_chat = spec.chat_models if spec else ()
    chat_priority = {m: idx for idx, m in enumerate(preferred_chat)}
    sorted_chat = sorted(set(chat_models), key=lambda m: _sort_key_for(chat_priority, m))

    preferred_emb = tuple(str(m["id"]) for m in spec.embedding_models) if spec else ()
    emb_priority = {m: idx for idx, m in enumerate(preferred_emb)}
    sorted_emb = sorted(
        {item["id"]: item for item in embedding_models}.values(),
        key=lambda item: _sort_key_for(emb_priority, str(item["id"])),
    )

    return {
        "ok": True,
        "code": resp.status_code,
        "models": models,
        "chat_models": sorted_chat,
        "embedding_models": sorted_emb,
        "message": f"Connected ({len(models)} models discovered)" if models else "Connected",
    }
