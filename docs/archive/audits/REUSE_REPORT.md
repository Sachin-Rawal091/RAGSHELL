# Reuse Before Build Report

> **Date:** 2026-12-24  
> **Mode:** Report only. No code edits, installs, or commits were made.  
> **Skill:** [SKILL.md](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/.agents/skills/reuse-before-build/SKILL.md)

## 1. Workspace & Checkpoint Reconciliation
- **Branch / HEAD:** `main` @ `639b1d8` (`docs(design): add Excalidraw design reference and notes`)
- **Working tree state:** Dirty — 62 tracked modified files (`+14,030 / -5,140` lines across `apps/desktop/`, `engine/`, `nodes/`, `sdk-python/`, `tests/`, `.gitignore`, `README.md`, `skills-lock.json`) plus untracked files including `tests/test_retrieval_upgrades.py`, `AUDIT_REPORT.md`, `MEMORY_AUDIT_REPORT.md`, `Progress.md`, `Memory.md`, `Changes.md`, `AgentLog.md`, `bug.md`, `query.md`, and `docs/`.
- **Stale handoff record noted:** [Progress.md](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/Progress.md) still stops at Phase 4 completion (`Phase 5: Export & Packaging` marked Next Up) and does not record the Rev. 4 retrieval pipeline upgrade, comparison redesign, or audit fixes currently in the working tree. Do not treat it as current truth without updating it.
- **Dependencies checked:**
  - [pyproject.toml](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/pyproject.toml): `lancedb>=0.41.0`, `regex>=2024.11.6`, `litellm>=1.108.2`, `tiktoken>=0.14.0,<0.15.0`, `pydantic>=2.0`, `pytest>=8.0`, `ruff>=0.8`. No new dependencies were added by Stages 1–4.
  - [package.json](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/apps/desktop/package.json): `@xyflow/react ^12.4.2`, `echarts ^6.1.0`, `lucide-react ^0.475.0`, `react ^18.3.1`, `electron ^45.7.0`.

---

## 2. Reuse Decision Table (Rev. 4 Retrieval Pipeline Changes)

| Area | Decision | Evidence Read | Finding |
| --- | --- | --- | --- |
| **Full-text BM25 search** | **Take** (already done) | [pyproject.toml](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/pyproject.toml) (`lancedb>=0.41.0`), [vector_store.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/nodes/vector_store.py) (`_ensure_fts_index_sync`, `search_fts_sync`) | Reused native Rust LanceDB `FTS(with_position=False)` instead of adding `tantivy` or another search index. |
| **Unicode / Hindi negation & tokenization** | **Take** (already done) | [pyproject.toml](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/pyproject.toml) (`regex>=2024.11.6`), [advanced_retrieval.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/nodes/advanced_retrieval.py) (`_get_regex`, `_get_must_keep_re`, `_get_unicode_word_re`) | Reused existing `regex` dependency lazily so cold boot (`test_cold_boot_defers_heavy_runtimes`) stays clean. |
| **Dual-query `hyde_rag` fusion** | **Take** (already done) | [templates.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/engine/templates.py) (`get_hyde_rag_template`), [advanced_retrieval.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/nodes/advanced_retrieval.py) (`HYBRID_RETRIEVER_MANIFEST`) | Reused existing 2-port `hybrid_retriever` (`dense_context`, `sparse_context`) with zero node or schema changes. |
| **Query-mode fingerprint check** | **Borrow** (already done) | [vector_store.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/nodes/vector_store.py#L415-L485) (`validate_index_fingerprint`), [retriever.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/nodes/retriever.py#L17), [vector_store.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/nodes/vector_store.py#L595) | Shared helper now guards both `vector_retriever_run` and `lancedb_store_run` query mode. |
| **Ingest-mode `prefix_scheme` mismatch check** | **Borrow** (small gap) | [vector_store.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/nodes/vector_store.py#L566-L586) vs `validate_index_fingerprint` | Ingest mode builds `FingerprintMismatchError` + two `EmbeddingFingerprint` objects inline instead of calling a shared helper (it also skips `dimension`/`model` checks). Reuse/extend a helper if ingest-mode rules grow. |
| **JSON schema export (`schemas/*.json`)** | **Take** (stale — gap found) | [export_schemas.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/engine/export_schemas.py#L30-L55); `Select-String` on `schemas/*.json` | `engine/export_schemas.py` already exports all 23 Pydantic models, including `EmbeddingFingerprint`, `LiteLLMEmbedderConfig`, `BM25RetrieverConfig`, `VectorRetrieverConfig`, and `LanceDBStoreConfig`, but `schemas/*.json` is missing the new `prefix_scheme`, `nomic_prefix_role`, `bm25_retriever.table_name`, and `metric` fields. Run `export_all()` rather than editing JSON by hand. |
| **In-memory `class BM25`** | **Take** (keep as oracle only) | [advanced_retrieval.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/nodes/advanced_retrieval.py#L70), [test_advanced_retrieval.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/tests/test_advanced_retrieval.py#L17), [test_performance_guards.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/tests/test_performance_guards.py#L192) | `class BM25` is no longer called by `bm25_retriever_run` (which uses an inline postings scorer for `candidates` mode and LanceDB FTS for `table_name` mode); it is used only by tests as a parity reference. Do not expand it; keep only for test parity or replace with a single shared scorer. |
| **Reranker** | **Build deferred / No external pick** | [retrieval_pipeline_upgrade_plan.md](file:///C:/Users/rawal/.gemini/antigravity/brain/65c2d350-df07-4705-a552-f980841e5255/retrieval_pipeline_upgrade_plan.md) | Intentionally skipped (`C: skip for now`) until live `Recall@K` / `MRR@K` are measured. No external reranker candidate was inspected (**unverified**). |

---

## 3. Test Reuse Audit

### Reuse Decision
- **Scope:** Placement and reuse of the Stage 1–4 regression tests.
- **Evidence:**
  - Existing files already cover each area:
    - [test_advanced_retrieval.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/tests/test_advanced_retrieval.py) (30.5 KB) — QueryTransform, BM25, hybrid, reranker
    - [test_fingerprint_check.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/tests/test_fingerprint_check.py) (5.9 KB) — `TestEmbeddingFingerprintGuard`, `lancedb_store_run`, `vector_retriever_run`
    - [test_phase4_migrations.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/tests/test_phase4_migrations.py) (7.6 KB) — legacy SQLite migration tests
    - [test_templates.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/tests/test_templates.py) (2.1 KB) — validates `ALL_TEMPLATES` and `/templates` endpoints
    - [test_control_flow.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/tests/test_control_flow.py) (19.2 KB) — `loop_node` & cyclic scheduler tests
  - New file created: [test_retrieval_upgrades.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/tests/test_retrieval_upgrades.py) (25.2 KB).
  - Duplicate helper found: `test_retrieval_upgrades.py` defines `_default_registry()`, mirroring [cli.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/engine/cli.py#L21) (`_default_registry`) and [test_templates.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/tests/test_templates.py#L15) (`registry` fixture).
  - Coverage overlap: `test_hyde_rag_template_validates_and_wires_distinct_ports` and the `validate_graph` calls in `test_agentic_rag_template_wiring` / `test_hybrid_rerank_template_uses_full_table_bm25` overlap with `test_all_templates_pass_graph_validation` (`tests/test_templates.py:20`), though the new tests add specific edge-wiring and config assertions (`top_k == 30`, `table_name == "knowledge"`, `q.query -> prompt.query`, no duplicate target ports).
- **Decision:** **Borrow** (recommended if consolidating later; no edits made now).
  - Keep the new behavioral assertions (they are genuine gaps not covered elsewhere).
  - Optional cleanup: move each test group into its matching existing test file or extract a shared pytest fixture instead of duplicating `_default_registry()`.

---

## 4. Verification Status

| Check | Command / Scope | State | Result |
| --- | --- | --- | --- |
| Ruff lint | `uv run ruff check` | Executed in this session (last edit: `tests/test_retrieval_upgrades.py`) | Passed (`0` errors) |
| Ruff format | `uv run ruff format --check` | Executed in this session | Passed (`104 files already formatted`) |
| Targeted pytest | `uv run pytest tests/test_retrieval_upgrades.py tests/test_advanced_retrieval.py tests/test_control_flow.py tests/test_performance_guards.py tests/test_phase3_flow.py tests/test_phase4_audit_regressions.py -q` | Executed in this session (after final `async def` fix) | Passed (`63 passed in 17.74s`) |
| Full pytest suite | `uv run pytest -q` | **Historical** (ran before the 1-test `async def` fix in `tests/test_retrieval_upgrades.py`; not rerun afterward) | `277 passed, 1 failed` (20 upstream Pydantic/LiteLLM warnings) |
| Live corpus `Recall@K` / `MRR@K` / `NDCG@K` & HyDE `nomic_prefix_role` | Workflow Comparison on real indexed corpus | **Blocked / Not run** | Requires user's re-ingested Nomic index and live model endpoints |

---

## 5. Recommended Next Steps (No Action Taken)
1. Run `engine/export_schemas.py` (`export_all()`) so `schemas/*.json` matches the updated Pydantic contracts and node configs.
2. Delete and re-ingest existing `nomic-embed-*` LanceDB indices (they have `prefix_scheme=''` and will be blocked by the new guard).
3. Run the full `uv run pytest -q` once after any schema regeneration for a single fresh post-fix baseline.
4. Optionally consolidate `tests/test_retrieval_upgrades.py` into the 5 existing test files above and reuse `engine/cli.py`'s registry helper / a shared fixture (and reuse `validate_index_fingerprint` logic in ingest mode if it grows).
5. Scope note: `engine/providers.py`, `tests/test_providers.py`, `Memory.md`, and `Changes.md` were not audited here; specify the exact scope to run the reuse gate on them or on any planned external candidate (e.g., reranker).
