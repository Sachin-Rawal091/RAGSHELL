"""Asynchronous comparison lifecycle recovery manager and child-derived status logic.

Never infers 'cancelled' merely from persisted parent 'cancelling' intent; reconciles every
child execution in SQLite first and never auto-replays interrupted side-effecting graphs.
"""

from __future__ import annotations

import logging
import os
from typing import Any, Literal

logger = logging.getLogger(__name__)

ComparisonStatus = Literal[
    "queued",
    "running",
    "cancelling",
    "finished",
    "partial",
    "failed",
    "cancelled",
    "interrupted",
]

CaseStatus = Literal[
    "pending",
    "running",
    "finished",
    "partial",
    "failed",
    "cancelled",
    "interrupted",
]

SwapStatus = Literal[
    "queued",
    "running",
    "cancelling",
    "finished",
    "partial",
    "failed",
    "cancelled",
    "interrupted",
]

SIDE_EFFECT_NODE_TYPES = frozenset(
    {"http_node", "code_node", "lancedb_store", "folder_loader", "file_loader"}
)
ACTIVE_COMPARISON_STATUSES = frozenset({"queued", "running", "cancelling"})


def graph_has_side_effects(graph_data: dict[str, Any] | None, registry: Any = None) -> bool:
    """Return True if a graph contains side-effecting or external worker nodes."""
    if not isinstance(graph_data, dict):
        return False
    for node in graph_data.get("nodes") or []:
        if not isinstance(node, dict):
            continue
        ntype = str(node.get("type") or "")
        if ntype in SIDE_EFFECT_NODE_TYPES:
            return True
        if registry is not None and ntype in registry:
            mfst = registry.get_manifest(ntype)
            if not getattr(mfst, "cacheable", True):
                return True
    return False


def reconcile_child_run_outcome(run_row: dict[str, Any] | None) -> str:
    """Map a SQLite `run` row status to deterministic comparison child state.

    Any missing/running/pending child after process restart is strictly `interrupted`
    — never guessed as `cancelled`.
    """
    if run_row is None:
        return "interrupted"
    st = str(run_row.get("status") or "").strip().lower()
    if st == "finished":
        return "finished"
    if st == "error":
        return "failed"
    if st == "cancelled":
        return "cancelled"
    return "interrupted"


def derive_case_status(trial_outcomes: list[str]) -> CaseStatus:
    """Derive case status from reconciled A/B trial outcomes."""
    if not trial_outcomes:
        return "interrupted"
    outcomes = set(trial_outcomes)
    if "interrupted" in outcomes or "running" in outcomes or "pending" in outcomes:
        return "interrupted"
    if outcomes == {"finished"}:
        return "finished"
    if outcomes == {"cancelled"}:
        return "cancelled"
    if outcomes == {"failed"}:
        return "failed"
    if "finished" in outcomes:
        return "partial"
    return "failed"


def derive_parent_comparison_status(case_statuses: list[str]) -> ComparisonStatus:
    """Derive parent comparison status strictly from reconciled case evidence."""
    if not case_statuses:
        return "interrupted"
    statuses = set(case_statuses)
    if statuses & {"interrupted", "pending", "running"}:
        return "interrupted"
    if statuses == {"finished"}:
        return "finished"
    if statuses == {"cancelled"}:
        return "cancelled"
    if statuses == {"failed"}:
        return "failed"
    if statuses & {"finished", "partial"}:
        return "partial"
    return "failed"


class ComparisonRecoveryManager:
    """Startup reconciler for interrupted or cancelling workflow comparisons."""

    def __init__(self, store: Any) -> None:
        self._store = store

    def recover_unfinished_comparisons(self) -> dict[str, int]:
        """Reconcile every unfinished comparison, case, trial, and swap against SQLite runs."""
        unfinished = self._store.list_unfinished_comparisons()
        reconciled_count = 0
        interrupted_swaps = 0

        for cmp_row in unfinished:
            cmp_id = str(cmp_row["id"])
            cases = self._store.get_comparison_cases(cmp_id)
            case_outcomes: list[str] = []

            for case_row in cases:
                cid = str(case_row["id"])
                trials = self._store.get_case_trials(cid)
                trial_outcomes: list[str] = []

                for tr in trials:
                    tid = str(tr["id"])
                    run_id = tr.get("run_id")
                    t_status = str(tr.get("status") or "").lower()
                    if t_status in ("finished", "failed", "cancelled", "interrupted"):
                        trial_outcomes.append(t_status)
                        continue
                    run_row = self._store.get_run(str(run_id)) if run_id else None
                    # Mark leftover 'running' or 'pending' child run interrupted cleanly
                    if run_row and str(run_row.get("status") or "").lower() in (
                        "running",
                        "pending",
                    ):
                        self._store.finish_run(str(run_id), status="interrupted")
                        run_row = self._store.get_run(str(run_id))
                    outcome = reconcile_child_run_outcome(run_row)
                    hydrated_traces = None
                    hydrated_result = None
                    if outcome in ("finished", "failed") and not tr.get("result") and run_row:
                        # Crash recovery: child run completed before trial row updated
                        from engine.comparison_scoring import extract_answer_and_chunks
                        from engine.comparison_telemetry import summarize_run_telemetry
                        from engine.logging_config import scrub_log_text
                        from engine.workflow_compare import build_bounded_trace_previews

                        env_secrets = {
                            k: v
                            for k, v in os.environ.items()
                            if v
                            and any(
                                k.upper().endswith(sfx)
                                for sfx in ("_API_KEY", "_SECRET", "_TOKEN")
                            )
                        }
                        node_runs = self._store.get_node_runs(str(run_id))
                        g_key = "graph_a" if tr.get("side") == "a" else "graph_b"
                        tel = summarize_run_telemetry(node_runs, run_row, cmp_row.get(g_key))
                        ans, _ = extract_answer_and_chunks(node_runs, None)
                        hydrated_traces = build_bounded_trace_previews(
                            node_runs, runtime_secrets=env_secrets
                        )
                        safe_ans = (
                            scrub_log_text(ans, list(env_secrets.values()))
                            if isinstance(ans, str)
                            else ans
                        )
                        hydrated_result = {"answer": safe_ans, "telemetry": tel}
                    self._store.update_comparison_trial(
                        tid,
                        status=outcome,
                        traces=hydrated_traces,
                        result=hydrated_result,
                    )
                    trial_outcomes.append(outcome)

                if not trials:
                    # Case had not even launched trials before shutdown
                    derived_case: CaseStatus = "interrupted"
                else:
                    derived_case = derive_case_status(trial_outcomes)

                # Re-score case if all trials finished/failed cleanly yet case summary hadn't saved
                if derived_case in ("finished", "partial", "failed") and not case_row.get(
                    "deterministic_a"
                ):
                    from engine.comparison_scoring import extract_answer_and_chunks
                    from engine.workflow_compare import (
                        _aggregate_side_operational,
                        aggregate_side_deterministic,
                    )

                    refreshed_trials = [
                        t for t in self._store.get_case_trials(cid) if not t.get("warmup_excluded")
                    ]
                    built: dict[str, list[dict[str, Any]]] = {"a": [], "b": []}
                    for rt in refreshed_trials:
                        r_id = str(rt.get("run_id") or "")
                        nrs = self._store.get_node_runs(r_id) if r_id else []
                        ans, chunks = extract_answer_and_chunks(nrs, None)
                        res_obj = rt.get("result") or {}
                        tel_obj = res_obj.get("telemetry") or {}
                        built_side = str(rt.get("side") or "a")
                        if built_side in built:
                            built[built_side].append(
                                {
                                    "outcome": rt.get("status") or "failed",
                                    "wall_ms": tel_obj.get("wall_ms") or rt.get("elapsed_ms"),
                                    "answer": res_obj.get("answer") or ans,
                                    "chunks": chunks,
                                    "telemetry": tel_obj,
                                    "traces_preview": rt.get("traces") or [],
                                }
                            )
                    det_a, _ = aggregate_side_deterministic(
                        query=str(case_row["query"]),
                        expected_answer=case_row.get("expected_answer"),
                        trials=built["a"],
                    )
                    det_b, _ = aggregate_side_deterministic(
                        query=str(case_row["query"]),
                        expected_answer=case_row.get("expected_answer"),
                        trials=built["b"],
                    )
                    op_a = _aggregate_side_operational(built["a"])
                    op_b = _aggregate_side_operational(built["b"])
                    self._store.update_comparison_case_results(
                        cid,
                        status=derived_case,
                        deterministic_a=det_a,
                        deterministic_b=det_b,
                        judge=case_row.get("judge"),
                        operational_a=op_a,
                        operational_b=op_b,
                    )
                else:
                    self._store.update_comparison_case_status(cid, status=derived_case)
                case_outcomes.append(derived_case)

            swaps = self._store.get_comparison_swaps(cmp_id)
            for sw in swaps:
                sw_status = str(sw.get("status") or "").lower()
                if sw_status in ACTIVE_COMPARISON_STATUSES:
                    sw_run_id = sw.get("swapped_run_id")
                    run_row = self._store.get_run(str(sw_run_id)) if sw_run_id else None
                    if run_row and str(run_row.get("status") or "").lower() in (
                        "running",
                        "pending",
                    ):
                        self._store.finish_run(str(sw_run_id), status="interrupted")
                        run_row = self._store.get_run(str(sw_run_id))
                    sw_outcome = reconcile_child_run_outcome(run_row)
                    self._store.update_comparison_swap(str(sw["id"]), status=sw_outcome)
                    interrupted_swaps += 1

            parent_status = derive_parent_comparison_status(case_outcomes)
            recovered_summary = None
            if parent_status in ("finished", "partial", "failed") and not cmp_row.get("summary"):
                from engine.comparison_scoring import synthesize_comparison_verdict

                final_cases = self._store.get_comparison_cases(cmp_id)
                proto = cmp_row.get("protocol") or {}
                recovered_summary = synthesize_comparison_verdict(
                    case_results=final_cases,
                    corpus_snapshot_consistent=bool(cmp_row.get("corpus_snapshot_consistent")),
                    snapshot_policy=str(cmp_row.get("snapshot_policy") or "warn_and_qualify"),
                    cache_mode=str(proto.get("cache_mode") or "cold"),
                    repetitions=int(proto.get("repetitions") or 1),
                )
            self._store.update_comparison_parent_status(
                cmp_id,
                status=parent_status,
                summary=recovered_summary,
                mark_finished=parent_status
                in ("finished", "partial", "failed", "cancelled", "interrupted"),
            )
            reconciled_count += 1
            logger.info(
                "Recovered comparison %s -> %s (cases=%s)",
                cmp_id,
                parent_status,
                case_outcomes,
            )

        # Also reconcile any active counterfactual swaps on already finished/partial comparisons
        list_swaps_fn = getattr(self._store, "list_unfinished_swaps", None)
        if callable(list_swaps_fn):
            for sw in list_swaps_fn():
                sw_run_id = sw.get("swapped_run_id")
                run_row = self._store.get_run(str(sw_run_id)) if sw_run_id else None
                if run_row and str(run_row.get("status") or "").lower() in (
                    "running",
                    "pending",
                ):
                    self._store.finish_run(str(sw_run_id), status="interrupted")
                    run_row = self._store.get_run(str(sw_run_id))
                sw_outcome = reconcile_child_run_outcome(run_row)
                self._store.update_comparison_swap(str(sw["id"]), status=sw_outcome)
                interrupted_swaps += 1

        return {
            "comparisons_reconciled": reconciled_count,
            "swaps_reconciled": interrupted_swaps,
        }
