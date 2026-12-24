"""Deterministic statistical analysis helpers for RAG Workflow Comparison.

Pure Python stdlib (zero SciPy/NumPy dependency):
  - Paired bootstrap 95% confidence intervals (deterministic seeded RNG)
  - Tukey box-plot stats & optional bounded Gaussian KDE violin curve
  - Latency percentiles (P50, P90, P95, sample-gated P99 when n >= 20, Max)
  - Alternating trial-order series & execution outcome / failing-node frequency
LangChain and LangGraph must NEVER be imported here (D8).
"""

from __future__ import annotations

import math
import random
import statistics
from typing import Any

STATS_VERSION = "stats-v1.1"
# P99 requires >= 100 observations to avoid presenting sample max as a reliable percentile.
MIN_P99_SAMPLES = 100
MIN_P95_RELIABLE_SAMPLES = 20


def _percentile(sorted_vals: list[float], p: float) -> float:
    """Linear-interpolated percentile matching numpy default for `p` in [0, 100]."""
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    k = (len(sorted_vals) - 1) * (p / 100.0)
    lo = math.floor(k)
    hi = math.ceil(k)
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (k - lo)


def compute_paired_bootstrap_ci(
    values_a: list[float],
    values_b: list[float],
    *,
    n_resamples: int = 1000,
    confidence: float = 0.95,
    seed: int = 42,
    equivalence_margin: float | None = None,
    metric_id: str = "",
) -> dict[str, Any]:
    """Compute paired bootstrap confidence interval for `delta = B - A` across matched cases."""
    n = min(len(values_a), len(values_b))
    if n < 2:
        return {
            "metric_id": metric_id,
            "status": "unavailable",
            "n": n,
            "mean_delta": None,
            "median_delta": None,
            "ci_low": None,
            "ci_high": None,
            "confidence": confidence,
            "crosses_zero": None,
            "equivalence_margin": equivalence_margin,
            "equivalent": None,
            "missing_reason": "Need at least 2 paired cases for bootstrap CI.",
            "warnings": [],
        }

    diffs = [float(values_b[i]) - float(values_a[i]) for i in range(n)]
    obs_mean = sum(diffs) / n
    obs_median = statistics.median(diffs)

    rng = random.Random(seed)
    # Pre-bind locals for fast resampling loop (O(n_resamples * n))
    choices = rng.choices
    boot_means = [sum(choices(diffs, k=n)) / n for _ in range(n_resamples)]
    boot_means.sort()

    alpha = max(0.001, 1.0 - confidence)
    lo = _percentile(boot_means, (alpha / 2.0) * 100.0)
    hi = _percentile(boot_means, (1.0 - alpha / 2.0) * 100.0)
    crosses_zero = lo <= 0.0 <= hi

    equivalent: bool | None = None
    warnings: list[str] = []
    if equivalence_margin is not None and equivalence_margin >= 0.0:
        equivalent = (lo >= -equivalence_margin) and (hi <= equivalence_margin)
    if crosses_zero and not equivalent:
        warnings.append("CI crossing zero does not establish equivalence.")

    return {
        "metric_id": metric_id,
        "status": "ok",
        "n": n,
        "mean_delta": round(obs_mean, 4),
        "median_delta": round(obs_median, 4),
        "ci_low": round(lo, 4),
        "ci_high": round(hi, 4),
        "confidence": confidence,
        "crosses_zero": crosses_zero,
        "equivalence_margin": equivalence_margin,
        "equivalent": equivalent,
        "missing_reason": None,
        "warnings": warnings,
    }


def compute_distribution_summary(
    values: list[float],
    *,
    include_kde: bool = False,
    kde_points: int = 24,
) -> dict[str, Any]:
    """Compute Tukey box-plot quantiles, whiskers, outliers, and optional KDE curve."""
    clean = sorted(float(v) for v in values if v is not None and math.isfinite(float(v)))
    n = len(clean)
    if n == 0:
        return {"status": "unavailable", "n": 0, "outliers": [], "kde": []}

    q1 = _percentile(clean, 25.0)
    med = _percentile(clean, 50.0)
    q3 = _percentile(clean, 75.0)
    iqr = max(0.0, q3 - q1)
    lo_fence = q1 - 1.5 * iqr
    hi_fence = q3 + 1.5 * iqr

    inliers = [v for v in clean if lo_fence <= v <= hi_fence] or clean
    outliers = [round(v, 4) for v in clean if v < lo_fence or v > hi_fence]

    kde: list[list[float]] = []
    if include_kde and n >= 2 and clean[-1] > clean[0]:
        mean = sum(clean) / n
        var = sum((x - mean) ** 2 for x in clean) / n
        std = math.sqrt(var) if var > 0 else (clean[-1] - clean[0]) * 0.1
        # Silverman bandwidth
        bw = max(1e-6, 1.06 * std * (n ** (-0.2)))
        lo_x = clean[0]
        span = clean[-1] - lo_x
        inv_norm = 1.0 / (n * bw * math.sqrt(2.0 * math.pi))
        for i in range(max(8, kde_points)):
            x = lo_x + (span * i) / (max(8, kde_points) - 1)
            density = inv_norm * sum(math.exp(-0.5 * ((x - v) / bw) ** 2) for v in clean)
            kde.append([round(x, 4), round(density, 6)])

    return {
        "status": "ok",
        "n": n,
        "min": round(clean[0], 4),
        "whisker_low": round(inliers[0], 4),
        "q1": round(q1, 4),
        "median": round(med, 4),
        "q3": round(q3, 4),
        "whisker_high": round(inliers[-1], 4),
        "max": round(clean[-1], 4),
        "iqr": round(iqr, 4),
        "outliers": outliers,
        "kde": kde,
    }


def compute_latency_percentiles(values_ms: list[float]) -> dict[str, Any]:
    """Compute P50/P90/P95/Max and sample-size-gated P99 (`n >= 100`)."""
    clean = sorted(
        float(v) for v in values_ms if v is not None and math.isfinite(float(v)) and v >= 0
    )
    n = len(clean)
    if n == 0:
        return {
            "status": "unavailable",
            "n": 0,
            "p50": None,
            "p90": None,
            "p95": None,
            "p99": None,
            "max": None,
            "p99_reason": "No latency observations available.",
            "p95_warning": None,
            "min_p99_samples": MIN_P99_SAMPLES,
        }
    p99 = round(_percentile(clean, 99.0), 2) if n >= MIN_P99_SAMPLES else None
    p99_reason = (
        None
        if n >= MIN_P99_SAMPLES
        else (
            f"Requires at least {MIN_P99_SAMPLES} observations for a reliable "
            f"P99 estimate (got {n})."
        )
    )
    p95_warning = (
        None
        if n >= MIN_P95_RELIABLE_SAMPLES
        else (
            f"Small sample (n={n}); P95 estimate has high variance below "
            f"{MIN_P95_RELIABLE_SAMPLES} observations."
        )
    )
    return {
        "status": "ok",
        "n": n,
        "p50": round(_percentile(clean, 50.0), 2),
        "p90": round(_percentile(clean, 90.0), 2),
        "p95": round(_percentile(clean, 95.0), 2),
        "p99": p99,
        "max": round(clean[-1], 2),
        "p99_reason": p99_reason,
        "p95_warning": p95_warning,
        "min_p99_samples": MIN_P99_SAMPLES,
    }


def build_trial_order_series(trials: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Build latency series preserving ACTUAL alternating execution order (never grouped)."""
    series: list[dict[str, Any]] = []
    for seq_idx, tr in enumerate(trials, start=1):
        res_obj = tr.get("result") if isinstance(tr.get("result"), dict) else {}
        tel = res_obj.get("telemetry") if isinstance(res_obj.get("telemetry"), dict) else {}
        wall = tel.get("wall_ms")
        if wall is None:
            wall = tr.get("elapsed_ms")
        series.append(
            {
                "seq": seq_idx,
                "side": str(tr.get("side") or ""),
                "case_index": int(tr.get("case_index") or 0),
                "trial_index": int(tr.get("trial_index") or 0),
                "wall_ms": round(float(wall), 2) if isinstance(wall, (int, float)) else None,
                "cache_hits": int(tr.get("cache_hits") or 0),
                "warmup_excluded": bool(tr.get("warmup_excluded")),
                "status": str(tr.get("status") or ""),
            }
        )
    return series


def build_outcome_breakdown(case_results: list[dict[str, Any]]) -> dict[str, dict[str, int]]:
    """Aggregate succeeded / partial / failed / cancelled / interrupted counts per side."""
    counts = {
        "a": {"succeeded": 0, "partial": 0, "failed": 0, "cancelled": 0, "interrupted": 0},
        "b": {"succeeded": 0, "partial": 0, "failed": 0, "cancelled": 0, "interrupted": 0},
    }
    for c in case_results:
        for side in ("a", "b"):
            op = c.get(f"operational_{side}") or {}
            if op.get("succeeded"):
                counts[side]["succeeded"] += 1
            elif op.get("partial_success"):
                counts[side]["partial"] += 1
            else:
                st = str(c.get("status") or "failed").lower()
                if st in ("cancelled", "interrupted"):
                    counts[side][st] += 1
                else:
                    counts[side]["failed"] += 1
    return counts


def build_failing_node_frequency(
    case_results: list[dict[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    """Count failing `node_id` occurrences per side across cases."""
    out: dict[str, list[dict[str, Any]]] = {"a": [], "b": []}
    for side in ("a", "b"):
        freq: dict[str, int] = {}
        for c in case_results:
            op = c.get(f"operational_{side}") or {}
            for nid in op.get("failing_nodes") or []:
                key = str(nid)
                freq[key] = freq.get(key, 0) + 1
        out[side] = [
            {"node_id": nid, "count": cnt}
            for nid, cnt in sorted(freq.items(), key=lambda kv: (-kv[1], kv[0]))
        ]
    return out
