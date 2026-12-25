"""Isolated token/cost telemetry, endpoint verification, and critical-path aggregation.

LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import ipaddress
import math
from collections import deque
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

from engine.providers import _get_model_cost_map

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_LOCAL_ZERO_COST_PROVIDERS = frozenset({"ollama", "ollama_chat"})
_OPENAI_COMP_PROVIDER = "openai_compatible"


@dataclass
class UsageRecord:
    """Single provider invocation telemetry unit."""

    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None
    cost_usd: float | None = None
    cost_source: str = "unavailable"
    provider: str | None = None
    model: str | None = None
    request_count: int = 1


@dataclass
class AggregatedUsage:
    """Aggregated per-node-invocation usage across one or more provider requests."""

    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None
    tokens_partial: bool = False
    cost_usd: float | None = None
    cost_source: str = "unavailable"
    request_count: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "prompt_tokens": self.prompt_tokens,
            "completion_tokens": self.completion_tokens,
            "total_tokens": self.total_tokens,
            "tokens_partial": self.tokens_partial,
            "cost_usd": self.cost_usd,
            "cost_source": self.cost_source,
            "request_count": self.request_count,
        }


def _safe_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if value >= 0 else None


def _safe_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    f = float(value)
    if not math.isfinite(f) or f < 0.0:
        return None
    return f


def _extract_host_from_url(api_base: str | None) -> str | None:
    if not api_base:
        return None
    raw = str(api_base).strip()
    if not raw:
        return None
    if "://" not in raw:
        raw = f"http://{raw}"
    parsed = urlparse(raw)
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return None
    return host.rstrip(".")


def _is_loopback_host(host: str | None) -> bool:
    if not host:
        return False
    clean = host.strip().lower().rstrip(".")
    if clean in _LOOPBACK_HOSTS:
        return True
    try:
        ip = ipaddress.ip_address(clean)
        if getattr(ip, "ipv4_mapped", None) is not None:
            ip = ip.ipv4_mapped
        return bool(ip.is_loopback)
    except ValueError:
        return False


def is_verified_local_endpoint(
    provider: str | None,
    api_base: str | None,
    resolved_origin: tuple[str, str, int] | None = None,
) -> bool:
    """Return True iff the effective target endpoint is strictly a local loopback service.

    Custom or remote non-loopback endpoints on `ollama` / `openai_compatible` profiles
    return False so they are never misclassified as zero API charge.
    """
    norm_prov = (provider or "").strip().lower()
    if resolved_origin is not None:
        host = str(resolved_origin[1]).strip().lower()
        return _is_loopback_host(host) and (
            norm_prov in _LOCAL_ZERO_COST_PROVIDERS or norm_prov == _OPENAI_COMP_PROVIDER
        )

    parsed_host = _extract_host_from_url(api_base)
    if parsed_host is not None:
        return _is_loopback_host(parsed_host) and (
            norm_prov in _LOCAL_ZERO_COST_PROVIDERS or norm_prov == _OPENAI_COMP_PROVIDER
        )

    # Fail closed when neither resolved_origin nor a parseable loopback host is verified.
    return False


def lookup_model_pricing(model: str | None) -> tuple[float | None, float | None]:
    """Return `(input_cost_per_token, output_cost_per_token)` when known, else `(None, None)`."""
    if not model:
        return None, None
    clean = str(model).strip()
    if not clean:
        return None, None
    mc = _get_model_cost_map()
    candidates = [clean]
    if clean.startswith("openrouter/openai/"):
        candidates.append(clean.removeprefix("openrouter/openai/"))
    elif clean.startswith("openrouter/"):
        candidates.append(clean.removeprefix("openrouter/"))
    for prefix in ("openai/", "gemini/", "anthropic/", "groq/"):
        if clean.startswith(prefix):
            candidates.append(clean.removeprefix(prefix))
    for key in candidates:
        meta = mc.get(key)
        if not isinstance(meta, dict):
            continue
        in_cost = _safe_float(meta.get("input_cost_per_token"))
        out_cost = _safe_float(meta.get("output_cost_per_token"))
        if in_cost is not None or out_cost is not None:
            return in_cost, out_cost
    return None, None


def _read_usage_field(usage_obj: Any, *names: str) -> int | None:
    if usage_obj is None:
        return None
    for name in names:
        raw = (
            usage_obj.get(name) if isinstance(usage_obj, dict) else getattr(usage_obj, name, None)
        )
        val = _safe_int(raw)
        if val is not None:
            return val
    return None


def extract_usage_record(
    response: Any | None,
    *,
    model: str | None,
    provider: str | None,
    api_base: str | None = None,
    resolved_origin: tuple[str, str, int] | None = None,
    fallback_usage: Any | None = None,
    is_embedding: bool = False,
    request_count: int = 1,
) -> UsageRecord:
    """Build an honest `UsageRecord` from a provider response or stream tail chunk."""
    usage_obj = fallback_usage
    hidden_params: dict[str, Any] = {}
    if response is not None:
        resp_usage = (
            response.get("usage")
            if isinstance(response, dict)
            else getattr(response, "usage", None)
        )
        if resp_usage is not None:
            usage_obj = resp_usage
        hp = (
            response.get("_hidden_params")
            if isinstance(response, dict)
            else getattr(response, "_hidden_params", None)
        )
        if isinstance(hp, dict):
            hidden_params = hp

    prompt_toks = _read_usage_field(usage_obj, "prompt_tokens", "input_tokens", "promptTokenCount")
    comp_toks = _read_usage_field(
        usage_obj, "completion_tokens", "output_tokens", "candidatesTokenCount"
    )
    if is_embedding and comp_toks is None and prompt_toks is not None:
        comp_toks = 0
    total_toks = _read_usage_field(usage_obj, "total_tokens", "totalTokenCount")
    if total_toks is None and prompt_toks is not None and comp_toks is not None:
        total_toks = prompt_toks + comp_toks

    cost_usd: float | None = None
    cost_source = "unavailable"

    raw_resp_cost = _safe_float(hidden_params.get("response_cost"))
    if raw_resp_cost is not None:
        cost_usd = raw_resp_cost
        cost_source = "provider"
    elif is_verified_local_endpoint(provider, api_base, resolved_origin):
        cost_usd = 0.0
        cost_source = "local_no_api_charge"
    elif prompt_toks is not None and (comp_toks is not None or is_embedding):
        in_rate, out_rate = lookup_model_pricing(model)
        if in_rate is not None and (is_embedding or out_rate is not None or (comp_toks or 0) == 0):
            computed = (in_rate * prompt_toks) + ((out_rate or 0.0) * (comp_toks or 0))
            if math.isfinite(computed) and computed >= 0.0:
                cost_usd = round(computed, 10)
                cost_source = "estimated"

    return UsageRecord(
        prompt_tokens=prompt_toks,
        completion_tokens=comp_toks,
        total_tokens=total_toks,
        cost_usd=cost_usd,
        cost_source=cost_source,
        provider=provider,
        model=model,
        request_count=max(0, int(request_count)),
    )


def aggregate_usage_records(records: list[UsageRecord]) -> AggregatedUsage:
    """Aggregate multiple provider calls inside a single node invocation cleanly."""
    if not records:
        return AggregatedUsage()

    req_count = sum(max(0, int(r.request_count)) for r in records)

    def _sum_tok(attr: str) -> tuple[int | None, bool]:
        vals: list[int] = []
        missing = 0
        for rec in records:
            raw = getattr(rec, attr, None)
            iv = _safe_int(raw)
            if iv is not None:
                vals.append(iv)
            else:
                missing += 1
        if not vals:
            return None, False
        return sum(vals), missing > 0

    p_sum, p_partial = _sum_tok("prompt_tokens")
    c_sum, c_partial = _sum_tok("completion_tokens")
    t_sum, t_partial = _sum_tok("total_tokens")
    if t_sum is None and p_sum is not None and c_sum is not None and not (p_partial or c_partial):
        t_sum = p_sum + c_sum
    tokens_partial = p_partial or c_partial or t_partial

    known_costs: list[float] = []
    known_sources: set[str] = set()
    missing_cost = False
    for rec in records:
        cf = _safe_float(rec.cost_usd)
        if cf is not None and rec.cost_source != "unavailable":
            known_costs.append(cf)
            known_sources.add(str(rec.cost_source))
        else:
            missing_cost = True

    if not known_costs:
        cost_usd: float | None = None
        cost_source = "unavailable"
    elif len(known_sources) > 1:
        cost_usd = round(sum(known_costs), 10)
        cost_source = "mixed"
    elif missing_cost:
        cost_usd = round(sum(known_costs), 10)
        cost_source = "partial"
    else:
        cost_usd = round(sum(known_costs), 10)
        cost_source = next(iter(known_sources))

    return AggregatedUsage(
        prompt_tokens=p_sum,
        completion_tokens=c_sum,
        total_tokens=t_sum,
        tokens_partial=tokens_partial,
        cost_usd=cost_usd,
        cost_source=cost_source,
        request_count=req_count,
    )


def compute_critical_path_ms(
    graph_data: dict[str, Any] | None,
    node_runs: list[dict[str, Any]],
) -> float:
    """Compute critical-path node timing (longest dependency chain of node durations)."""
    durations: dict[str, float] = {}
    for nr in node_runs:
        nid = str(nr.get("node_id") or "")
        if not nid:
            continue
        dur = _safe_float(nr.get("duration_ms")) or 0.0
        durations[nid] = durations.get(nid, 0.0) + dur

    if not durations:
        return 0.0
    if not graph_data or not isinstance(graph_data.get("edges"), list):
        return max(durations.values())

    adj: dict[str, list[str]] = {nid: [] for nid in durations}
    in_deg: dict[str, int] = {nid: 0 for nid in durations}
    for edge in graph_data["edges"]:
        if not isinstance(edge, dict):
            continue
        src = str(edge.get("source_node") or "")
        tgt = str(edge.get("target_node") or "")
        if src in adj and tgt in adj and src != tgt:
            adj[src].append(tgt)
            in_deg[tgt] += 1

    queue = deque(nid for nid, deg in in_deg.items() if deg == 0)
    best: dict[str, float] = {nid: durations[nid] for nid in durations}
    visited = 0
    while queue:
        cur = queue.popleft()
        visited += 1
        cur_w = best[cur]
        for nxt in adj.get(cur, ()):
            cand = cur_w + durations[nxt]
            if cand > best[nxt]:
                best[nxt] = cand
            in_deg[nxt] -= 1
            if in_deg[nxt] == 0:
                queue.append(nxt)

    # Cyclic / feedback-edge fallback: max known acyclic critical path & node weights
    return max(best.values()) if visited > 0 else max(durations.values())


def summarize_run_telemetry(
    node_runs: list[dict[str, Any]],
    run_row: dict[str, Any] | None = None,
    graph_data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Summarize tokens, actual vs historical cached cost, cache hits, and wall timing."""
    actual_known: list[float] = []
    cached_hist_known: list[float] = []
    uncached_est_known: list[float] = []
    has_provider_activity = False
    has_missing_actual_cost = False
    has_missing_cached_hist = False
    cache_hits = 0
    bypassed_nodes = 0
    req_count = 0

    p_sum = 0
    c_sum = 0
    t_sum = 0
    any_p = False
    any_c = False
    any_t = False
    tokens_partial = False

    for nr in node_runs:
        is_hit = bool(nr.get("cache_hit"))
        rc = _safe_int(nr.get("request_count")) or 0
        cs = str(nr.get("cost_source") or "unavailable")
        if cs == "bypassed":
            bypassed_nodes += 1
            continue

        if is_hit:
            cache_hits += 1
            hist_cost = _safe_float(nr.get("cached_original_cost_usd"))
            hist_src = str(nr.get("cached_original_cost_source") or "unavailable")
            if hist_cost is not None and hist_src != "unavailable":
                cached_hist_known.append(hist_cost)
                uncached_est_known.append(hist_cost)
                has_provider_activity = True
            else:
                has_missing_cached_hist = True
            continue

        req_count += rc
        if nr.get("tokens_partial"):
            tokens_partial = True
        pt = _safe_int(nr.get("prompt_tokens"))
        ct = _safe_int(nr.get("completion_tokens"))
        tt = _safe_int(nr.get("total_tokens"))
        if pt is not None:
            p_sum += pt
            any_p = True
        elif rc > 0:
            tokens_partial = True
        if ct is not None:
            c_sum += ct
            any_c = True
        elif rc > 0:
            tokens_partial = True
        if tt is not None:
            t_sum += tt
            any_t = True
        elif rc > 0:
            tokens_partial = True

        if rc > 0 or cs != "unavailable":
            has_provider_activity = True
            ac = _safe_float(nr.get("cost_usd"))
            if ac is not None and cs not in ("unavailable",):
                actual_known.append(ac)
                uncached_est_known.append(ac)
                if cs in ("partial",):
                    has_missing_actual_cost = True
            else:
                has_missing_actual_cost = True

    if not has_provider_activity and not cache_hits:
        cost_completeness = "no_provider_calls"
        actual_cost_usd: float | None = 0.0
    elif has_missing_actual_cost and not actual_known:
        cost_completeness = "unavailable"
        actual_cost_usd = None
    elif has_missing_actual_cost:
        cost_completeness = "partial"
        actual_cost_usd = round(sum(actual_known), 10)
    else:
        cost_completeness = "complete"
        actual_cost_usd = round(sum(actual_known), 10)

    cached_original_cost_usd: float | None = (
        round(sum(cached_hist_known), 10)
        if cache_hits > 0 and not has_missing_cached_hist and cached_hist_known
        else (0.0 if cache_hits == 0 else None)
    )
    if (
        has_provider_activity
        and not has_missing_actual_cost
        and not (cache_hits > 0 and has_missing_cached_hist)
    ):
        estimated_uncached_cost_usd: float | None = round(sum(uncached_est_known), 10)
    else:
        estimated_uncached_cost_usd = None

    wall_ms = _safe_float(run_row.get("wall_ms")) if run_row else None
    critical_path_ms = round(compute_critical_path_ms(graph_data, node_runs), 2)

    return {
        "wall_ms": round(wall_ms, 2) if wall_ms is not None else None,
        "critical_path_ms": critical_path_ms,
        "actual_cost_usd": actual_cost_usd,
        "cost_completeness": cost_completeness,
        "cached_original_cost_usd": cached_original_cost_usd,
        "estimated_uncached_cost_usd": estimated_uncached_cost_usd,
        "prompt_tokens": p_sum if any_p else None,
        "completion_tokens": c_sum if any_c else None,
        "total_tokens": t_sum if any_t else None,
        "tokens_partial": tokens_partial if (any_p or any_c or any_t) else False,
        "request_count": req_count,
        "cache_hits": cache_hits,
        "executed_nodes": len(node_runs),
        "bypassed_nodes": bypassed_nodes,
    }
