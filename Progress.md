# Project Progress Tracker

## Phase Overview

| Phase | Description                    |   Status   | Done When Criteria                                                                                     |
| :---: | :----------------------------- | :--------: | :----------------------------------------------------------------------------------------------------- |
| **0** | Specs, CLI, & Compile Layer    |  ✅ Done   | Hand-written graph JSON runs from the CLI                                                              |
| **1** | Canvas & First End-to-End Flow |  ✅ Done   | Drag, wire, run Query -> Embed -> Vector store -> Retriever -> Prompt -> LLM -> Output over local data |
| **2** | Ingestion & Workers            |  ✅ Done   | Ingest a PDF folder, query it, clear error on mismatch                                                 |
| **3** | Inspector & Advanced Retrieval |  ✅ Done   | See why an answer was bad and swap in a better technique                                               |
| **4** | Compare & Extensibility        |  ✅ Done   | Wrap an own RAG repo and compare two configs                                                           |
| **5** | Export & Packaging             | ⏳ Next Up | Standalone service; install on a clean machine                                                         |

---

## Phase 4 Checklist (Complete)

- [x] 1. Section 0 hardening & schema migrations: multi-iteration `node_run` persistence (`iteration`, `cache_hit`, `original_duration_ms`), `variant` and `wrapped_worker` SQLite tables with idempotent Phase 3 DB upgrades (`engine/store.py`), `NodeManifest.cacheable` + `code_hash`, `RunContext.iteration`, synchronized `node_cache_timings`, and loopback `Host` + WebSocket `Origin` validation with `testserver` gated strictly to tests (`engine/server.py`, `tests/test_phase4_migrations.py`).
- [x] 2. Side-by-side Compare Mode (`engine/compare.py`, `engine/server.py`, `engine/wrapper.py`, `CompareTab.tsx`, `RunView.tsx`, `compareUtils.ts`): named variant overrides CRUD (`/workflows/{id}/variants/...`), shape-preserving `__bypass__` ablation toggle (`reranker`, `mmr_retriever`, `query_transform`), upfront embedder/index warnings, shared-cache vs cold isolated mode, `ab` / `ba` execution ordering, non-blocking async `POST /compare` + `POST /compare/{id}/cancel`, honest wall vs uncached `effective_ms` metrics, chunk overlap & rank deltas, and Desktop split A | B diff UI (`tests/test_compare.py`, `compareUtils.test.ts`).
- [x] 3. Zero-dependency Python Adapter SDK (`sdk-python/` >=3.9) and streaming `WorkerManager` (`engine/worker.py`, `engine/sdk_installer.py`): `@node` decorator with dataclass/signature/Pydantic-optional schema generation (`cacheable=False` default), `ThreadingHTTPServer` HTTP/1.1 chunked NDJSON streaming supporting sync, generator, and `async def` functions, concurrent `/cancel`, `Host` + `RAGSHELL_WORKER_TOKEN` bearer auth, atomic `--port 0` `RAGSHELL_WORKER_READY` handshake tolerant of startup stdout noise, daemon stdout/stderr draining ring buffers, Windows `taskkill /T /F` process-tree cleanup, opt-in bundled SDK provisioning (`409 SDK_NOT_INSTALLED`), lazy boot without spawning saved commands, and `(command, cwd, secret_refs)` approval hashing (`tests/test_sdk_and_wrap.py`).
- [x] 4. Wrap-My-Repo Desktop workflow (`WrapRepoModal.tsx`, `LeftRail.tsx`, `App.tsx`, `api.ts`, `types.ts`): `+ Wrap Repo` entry point, native repo/Python path picking, starter `ragshell_node.py` scaffolding, opt-in SDK install prompt, keychain `secret_refs` binding, approval & log viewer UI, and real isolated `.venv` external repo registration + side-by-side `/compare` E2E test.
- [x] 5. Extensibility nodes & schema UI (`nodes/code_node.py`, `nodes/http_node.py`, `ConfigPanel.tsx`): scrubbed-env isolated Python subprocess `code_node` (`sys.stdout = sys.stderr`, `--result-file`, output/log size caps, tree-kill timeout, generic `format: "code_python"` editor + enum dropdowns in `ConfigPanel.tsx`), and async `http_node` with RAM-only `${SECRET:...}` / `${ENV:...}` resolution, error secret redaction, redirect cap (`<= 3`), streaming byte cap, and DNS-pinned SSRF protection blocking metadata & engine loopback ports (`tests/test_code_and_http_nodes.py`).
- [x] 6. Control flow & Agentic RAG (`nodes/control_flow.py`, `engine/validation.py`, `engine/executor.py`, `engine/templates.py`, `edgeUtils.ts`, `RunView.tsx`): `router_node` (DAG conditional branching with `"skipped"` dormant-branch trace recording) and bounded `loop_node` (`cacheable=False`, `ctx.iteration`, required `query`+`context`), strict remove-`loop_node` acyclicity + entry/exit validation, isolated async control-flow wave scheduler preserving `_COMPILED_GRAPH_CACHE` for standard DAGs, iteration-scoped caching across retry passes, `agentic_rag` template feeding `loop_node.final_query` & `final_context` to `prompt_template`, loop/branch canvas edge styling, and 24 exported JSON schemas (`tests/test_control_flow.py`).

---

## Phase 3 Checklist (Complete)

- [x] 1. Advanced retrieval nodes in `nodes/advanced_retrieval.py`: pure-Python `BM25`, `bm25_retriever`, `hybrid_retriever` (Reciprocal Rank Fusion `1 / (60 + rank)`), `mmr_retriever` (Maximal Marginal Relevance diversity selection), `reranker` (cross-scoring and exact phrase boosting), and `query_transform` (HyDE & expansion).
- [x] 2. Prebuilt standard workflow templates in `engine/templates.py`: `naive_rag`, `hybrid_rerank`, `hyde_rag`, and `ingestion`.
- [x] 3. Engine endpoints `GET /templates` and `GET /templates/{template_id}` in `engine/server.py`.
- [x] 4. Exported all 19 Pydantic JSON schemas to `schemas/`.
- [x] 5. Registered all 19 nodes in `register_core_nodes` with collision-safe guards in `register_stub_nodes`.
- [x] 6. LeftRail component palette redesigned with collapsible dropdown accordions per category, item count badges, Expand/Collapse all controls, and quick search filter (`LeftRail.tsx`).
- [x] 7. Canvas component deletion: quick remove trash icon button on node card header (`CustomNode.tsx`), prominent "Remove Component" button in inspector (`ConfigPanel.tsx`), and keyboard Backspace/Delete pruning (`Canvas.tsx` & `App.tsx`).
- [x] 8. Fast non-blocking Electron startup in `main.ts` (opens window immediately, launches `.venv` Python directly, and includes renderer retry/connection banner in `App.tsx`).
- [x] 9. Automated unit & end-to-end integration tests: `tests/test_advanced_retrieval.py`, `tests/test_templates.py`, and `tests/test_phase3_flow.py`. All 73 tests passing.

---

## Phase 2 Checklist (Complete)

- [x] 1. Pure-Python PDF extraction dependency (`pypdf`) with zero native/torch dependencies.
- [x] 2. `Document` contract model and `FingerprintMismatchError` exception in `engine/contracts.py`.
- [x] 3. SQLite `index_record` table in `engine/store.py` tracking active index fingerprints and status.
- [x] 4. Document loader nodes (`folder_loader` and `file_loader` in `nodes/loader.py`) supporting PDF, text, and markdown files.
- [x] 5. Chunker nodes (`recursive_chunker` and `token_chunker` in `nodes/chunker.py`) with deterministic `chunker_hash` generation.
- [x] 6. Ingestion support in `lancedb_store` (`nodes/vector_store.py`) upserting chunks and recording fingerprints.
- [x] 7. Fingerprint guard in `vector_retriever` (`nodes/retriever.py`) blocking queries on dimension/model mismatch (Hard Rule 7, D10).
- [x] 8. Worker manager (`engine/worker.py`) supervising isolated Python worker processes over Node Service Protocol on loopback.
- [x] 9. Engine endpoints for index management (`GET /indices`, `DELETE /indices/{collection}`) and worker listing (`GET /workers`).
- [x] 10. Desktop UI: `TopBar` mode toggle (`[Query graph]` vs `[Ingestion graph]`), `LeftRail` Data tab (Decision L3) displaying active indices and `+ Folder` trigger, and `CustomNode` index status badges.
- [x] 11. Automated unit and end-to-end integration tests verifying PDF folder ingestion, querying, and model mismatch error blocking (`tests/test_phase2_flow.py`).

---

## Phase 1 Checklist (Complete)

- [x] 1. FastAPI engine server (`engine/server.py`) with per-launch token security (Hard Rule 9).
- [x] 2. Engine endpoints: health, nodes, workflows, runs, cancel, and WebSocket event streaming (`/runs/{id}/events`).
- [x] 3. Provider profile storage in SQLite and model discovery (`GET /providers/{id}/models`).
- [x] 4. Core node: `prompt_template` formatting messages from query and context passages.
- [x] 5. Core node: `litellm_llm` wrapping LiteLLM with streaming token events.
- [x] 6. Core node: `litellm_embedder` generating vectors and `EmbeddingFingerprint` (D10).
- [x] 7. Core node: `lancedb_store` implementing `VectorStoreInterface` (upsert, query, delete, describe) with zero Pandas dependency.
- [x] 8. Core node: `vector_retriever` querying LanceDB vectors and returning context chunks.
- [x] 9. Automated end-to-end integration test running `Query -> Embed -> Vector store -> Retriever -> Prompt -> LLM -> Output`.
- [x] 10. CLI `ragshell serve` command for loopback server execution.
- [x] 11. Scaffold Electron + React Flow desktop app in `apps/desktop/`.
- [x] 12. Component palette with category groups (Loaders, Chunkers, Embedders, Stores, Retrievers, LLMs, Prompts, IO).
- [x] 13. React Flow canvas with custom nodes, typed port handles, and connection validation.
- [x] 14. Node config inspector generated dynamically from JSON Schemas (Hard Rule 10).
- [x] 15. Docked Run view with Answer streaming, Sources, and Trace tabs (D12, D13).

---

## Phase 0 Checklist (Complete)

- [x] 1. Scaffold layout with `uv` (pinned lockfile) and `pytest`.
- [x] 2. Pydantic models for node manifest, port types, graph JSON, chunk contract, vector store interface; export JSON Schema to `schemas/`.
- [x] 3. Node registry: register a node from manifest, export all manifests.
- [x] 4. Graph validation with node-addressed errors.
- [x] 5. Compile layer behind `Executor`: graph JSON -> `StateGraph` (one state key per output port `<node_id>__<port>`).
- [x] 6. Node wrapper that records `NODE_RUN` and emits run events.
- [x] 7. Verify LangGraph node-cache support in pinned version (or fall back to wrapper cache).
- [x] 8. CLI: `ragshell run graph.json --input "..."` streams events and prints answer.
- [x] 9. Minimal stub nodes for test flow.
- [x] 10. Automated tests: schema round-trip, validation errors, compile/run, cancel, cache hit, `NODE_RUN` rows written.
