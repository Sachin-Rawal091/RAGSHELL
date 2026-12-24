# Changes Log

This file records all file modifications, additions, deletions, and refactoring made across development sessions.

---

## 2026-10-31 — Project Initialization & Notion Sync

### Files Added / Created

- `agent/` (15 files total):
  - `agent/README.md`: Master index and system highlights for all RAG Builder specifications.
  - `agent/01_overview.md`: Product vision, principles, dual graph modes, and technology stack.
  - `agent/02_architecture.md`: 3-tier architecture, security model, and directory layout.
  - `agent/03_ui_and_ux.md`: React Flow canvas layout, docked run view, and layout decisions (L1-L3).
  - `agent/04_node_contract_and_protocol.md`: Manifest schema, port types, Node Service Protocol, and SDK adapter.
  - `agent/05_customization_and_providers.md`: LiteLLM integration, model discovery, and fingerprint check.
  - `agent/06_execution_engine.md`: Canvas-to-LangGraph compiler, state key mapping, and caching.
  - `agent/07_multimodal_components_and_contracts.md`: Multimodal port types, universal chunk contract, and vector store API.
  - `agent/08_trace_and_compare.md`: Per-node SQLite tracing (`NODE_RUN`) and variant comparison.
  - `agent/09_roadmap.md`: Phases 0 through 5 deliverables and done-when criteria.
  - `agent/10_decision_log.md`: Confirmed architectural decisions (D1–D16).
  - `agent/11_user_defined_pipelines_the_app_owns_only_the_contracts.md`: Decision on contracts vs. fixed pipelines.
  - `agent/12_defer_langfuse_and_instructor.md`: Decision deferring external tracing/structured output dependencies.
  - `agent/13_risks_and_open_questions.md`: Risk mitigations and open items.
  - `agent/14_bug_solution_log.md`: Issue tracking log for development.

### Files Modified

- `AGENT.md`:
  - Incorporated `Changes.md` and root tracking files (`Memory.md`, `Progress.md`, `AgentLog.md`) into source-of-truth priority, repo layout, session workflow, docs reference table, and definition of done.

---

## 2026-11-07 — Phase 0 Implementation (Specs, CLI & Compile Layer)

### Files Added / Created

- `pyproject.toml`:
  - Project definition for `ragshell` (v0.1.0) with dependencies (`pydantic>=2.0`, `langgraph>=0.4`, `langchain-core>=0.3`, `click>=8.0`), dev dependencies (`pytest`, `pytest-asyncio`, `ruff`), and `ragshell` CLI script entry point.
- `README.md`:
  - Development instructions and temporary license notice (`TODO: license`).
- `engine/`:
  - `engine/__init__.py`: Package init.
  - `engine/contracts.py`: Port types (`PortType`), modalities (`Modality`), universal chunk contract (`Chunk`, `ChunkLocation`), embedding fingerprint model (`EmbeddingFingerprint`), and vector store contract (`VectorStoreDescriptor`, `VectorStoreInterface`). Zero LangChain/LangGraph imports (D8).
  - `engine/events.py`: Streaming run events (`RunEventType`, `RunEvent`) with UTC timestamps.
  - `engine/manifest.py`: Node manifest definitions (`NodeCategory`, `PortDef`, `NodeManifest`).
  - `engine/graph.py`: Serializable canvas graph definitions (`GraphNode`, `GraphEdge`, `GraphDefinition`).
  - `engine/registry.py`: Registry (`NodeRegistry`, `RunContext`) mapping node type IDs to manifests and async `run` functions.
  - `engine/validation.py`: Graph validation with Kahn's algorithm cycle detection, port existence, port type compatibility, and missing required input checks with node-addressed errors (D8, Rule 6).
  - `engine/store.py`: Synchronous SQLite database (`RunStore`) managing `RUN` and `NODE_RUN` records and per-node input/output traces.
  - `engine/wrapper.py`: Execution wrapper (`make_wrapped_run`) computing SHA256 cache keys, capturing duration and outputs/errors, writing `NODE_RUN`, and emitting run events.
  - `engine/executor.py`: Compile layer behind `Executor` interface converting canvas graph JSON into LangGraph `StateGraph`, mapping state keys `<node_id>__<port>`, dynamic `TypedDict` state schema, and entry/terminal point wiring. The ONLY module importing `langgraph` (D5, D8).
  - `engine/cli.py`: Click CLI implementation for `ragshell run <graph.json> --input "<query>" --db "<db_path>"` with live stderr event streaming and stdout answer printing.
  - `engine/export_schemas.py`: Schema export script generating JSON schemas from Pydantic models.
- `nodes/`:
  - `nodes/__init__.py`: Deterministic test stub nodes (`query_input`, `stub_retriever`, `stub_prompt`, `stub_llm`, `output`) and `register_stub_nodes`.
- `schemas/`:
  - `schemas/node_manifest.json`: Exported JSON schema for node manifests.
  - `schemas/graph_definition.json`: Exported JSON schema for graph definitions.
  - `schemas/chunk.json`: Exported JSON schema for universal chunk contract.
  - `schemas/embedding_fingerprint.json`: Exported JSON schema for embedding fingerprints.
- `tests/`:
  - `tests/__init__.py`: Package init.
  - `tests/fixtures/test_graph.json`: Hand-written 5-node test RAG graph.
  - `tests/test_phase0.py`: 35 unit and integration tests covering schema round-trips, node registry, graph validation errors, SQLite store, executor compile and run, cache hits, `NODE_RUN` persistence, and import boundary enforcement.

### Files Modified

- `agent/10_decision_log.md`:
  - Appended proposed decision `D17` regarding flat modular structure under `engine/`.
- `agent/14_bug_solution_log.md`:
  - Recorded Bug 001 (entry node output seeding) and Bug 002 (LangGraph parallel fan-in scheduling).

---

## 2026-11-07 — Phase 1 Backend: FastAPI Engine, Model Discovery & Production Nodes

### Files Added / Created

- `engine/server.py`:
  - FastAPI application implementing `create_app` with `Bearer` per-launch token verification (Hard Rule 9).
  - Implemented REST endpoints: `GET /health`, `GET /nodes`, `GET/PUT/DELETE /workflows`, `GET/PUT /providers`, `GET /providers/{id}/models` (model discovery for Ollama and OpenAI-compatible providers), `POST /providers/test`, `POST /runs`, `GET /runs/{id}`, `POST /runs/{id}/cancel`.
  - Implemented WebSocket endpoint `WS /runs/{id}/events` streaming live `RunEvent` instances with policy-violation token enforcement.
- `nodes/prompt.py`:
  - Built-in `prompt_template` node formatting `{context}` and `{query}` into typed `Messages`.
- `nodes/llm.py`:
  - Built-in `litellm_llm` node wrapping LiteLLM `acompletion` with real-time `token` run event emission.
- `nodes/embedder.py`:
  - Built-in `litellm_embedder` node generating vectors and typed `EmbeddingFingerprint` (D10).
- `nodes/vector_store.py`:
  - Built-in `lancedb_store` node and `LanceDBStore` class implementing `VectorStoreInterface` (`upsert`, `query`, `delete`, `describe`) using PyArrow zero-copy `to_list()` (no Pandas dependency).
- `nodes/retriever.py`:
  - Built-in `vector_retriever` node executing dense vector retrieval over LanceDB.
- `tests/test_store_and_server.py`:
  - 10 automated unit tests for workflow/provider profile persistence, token authentication, REST endpoints, and WebSocket event connections.
- `tests/test_production_nodes.py`:
  - 4 automated unit tests verifying prompt formatting, LiteLLM token streaming, embedder fingerprint generation, and LanceDB store contracts.
- `tests/test_phase1_flow.py`:
  - Complete end-to-end integration test executing `Query -> Embed -> Vector store -> Retriever -> Prompt -> LLM -> Output` over local LanceDB vectors.

### Files Modified

- `engine/store.py`:
  - Added `workflow` and `provider_profile` SQLite tables.
  - Added workflow CRUD (`save_workflow`, `get_workflow`, `list_workflows`, `delete_workflow`) and provider profile CRUD (`save_provider_profile`, `get_provider_profile`, `list_provider_profiles`, `delete_provider_profile`).
  - Enabled `check_same_thread=False` for thread-safe SQLite connection sharing across FastAPI threads.
- `engine/executor.py`:
  - Implemented fan-in dependency synchronization check (`if state_k not in state: return {}`) preventing premature execution of nodes with multiple parallel incoming branches.
  - Exposed `run_id` property and accepted optional `run_id` in `compile_and_run` / `acompile_and_run`.
- `engine/cli.py`:
  - Added `ragshell serve` command with loopback check, binding to `127.0.0.1` only.
  - Registered core nodes alongside stub nodes in default CLI registry.
- `engine/export_schemas.py`:
  - Added export for all node configuration models (`LiteLLMConfig`, `LiteLLMEmbedderConfig`, `LanceDBStoreConfig`, `VectorRetrieverConfig`, `PromptTemplateConfig`).
- `nodes/__init__.py`:
  - Added `register_core_nodes` registering all 5 production core nodes.
- `agent/14_bug_solution_log.md`:
  - Appended Bug 003 detailing LangGraph fan-in scheduling and dependency synchronization.
- `Memory.md`:
  - Documented parallel branch synchronization, SQLite thread-safety, and LanceDB zero-copy list querying.
- `Progress.md`:
  - Updated Phase 1 checklist with completed backend tasks.

---

## 2026-11-07 — Phase 1: Electron Desktop App & React Flow Canvas (Complete)

### Files Added

- `apps/desktop/package.json`:
  - Configured dependencies: Electron 34, React 18, `@xyflow/react` 12, `lucide-react`, `clsx`, `vite` 6, and `typescript` 5.
- `apps/desktop/tsconfig.json` & `apps/desktop/tsconfig.electron.json`:
  - TypeScript configurations for Vite renderer (React JSX, ESNext) and Electron main process (CommonJS, Node).
- `apps/desktop/vite.config.ts` & `apps/desktop/index.html`:
  - Vite configuration with `@vitejs/plugin-react` and dark theme HTML entry point.
- `apps/desktop/src/main/main.ts`:
  - Electron main process implementing Hard Rule 9: dynamically finds a free loopback port via `getFreePort()`, generates a cryptographically secure 24-byte per-launch token, spawns `uv run ragshell serve --port <port> --token <token>`, polls health until ready, provides configuration via IPC `get-engine-config`, and terminates the engine process on exit.
- `apps/desktop/src/main/preload.ts`:
  - Secure context-isolated preload script exposing `window.ragshell.getEngineConfig()`.
- `apps/desktop/src/renderer/types.ts`:
  - TypeScript interfaces mirroring engine Pydantic contracts (`PortType`, `NodeCategory`, `PortDef`, `NodeManifest`, `GraphDefinition`, `RunEvent`, `NodeRun`) and port handle color mapping (`PORT_COLORS`).
- `apps/desktop/src/renderer/api.ts`:
  - Typed REST client (`fetchNodes`, `fetchWorkflows`, `saveWorkflow`, `createRun`, `fetchRun`) and WebSocket connection helper (`connectRunEvents`) with bearer token authentication.
- `apps/desktop/src/renderer/components/TopBar.tsx`:
  - Top navigation bar with workflow selector, engine health indicator, workflow save, validation trigger, run trigger, and docked Run View toggle.
- `apps/desktop/src/renderer/components/LeftRail.tsx`:
  - Node palette organized by category (Loaders, Chunkers, Embedders, Stores, Retrievers, LLMs, Prompts, IO) with search filter, port type badges, and HTML5 drag-and-drop support.
- `apps/desktop/src/renderer/components/Canvas.tsx`:
  - React Flow canvas component with custom node and edge registration, drag-and-drop node placement, and port-type compatibility validation preventing invalid connections.
- `apps/desktop/src/renderer/components/CustomNode.tsx`:
  - Visual node component featuring typed input and output handles color-coded by port contract (`PORT_COLORS`), category icons, and active selection border.
- `apps/desktop/src/renderer/components/ConfigPanel.tsx`:
  - Dynamic schema-driven config inspector satisfying Hard Rule 10 (no per-node React components), rendering inputs for strings, numbers, booleans, enums, and JSON objects directly from JSON Schema.
- `apps/desktop/src/renderer/components/RunView.tsx`:
  - Docked run drawer with "Back to Builder" (Decision L1), streaming Answer view, Sources view with similarity scores, and Trace view with `NODE_RUN` timing/error inspect and Live Event Stream.
- `apps/desktop/src/renderer/App.tsx`:
  - Main application component managing graph state, pre-seeding the default Phase 1 pipeline (`Query -> Embed -> Vector Store -> Retriever -> Prompt -> LLM -> Output`), handling validation, WebSocket event streaming, and state synchronization.
- `apps/desktop/src/renderer/main.tsx`:
  - React 18 DOM mount point.

### Files Modified

- `apps/desktop/src/renderer/components/LeftRail.tsx`:
  - Cleaned up unused `NodeCategory` import to ensure 0-warning TypeScript compilation.
- `apps/desktop/src/renderer/components/RunView.tsx`:
  - Rendered live WebSocket events under a Dedicated Live Event Stream sub-view within the Trace tab.
- `apps/desktop/src/main/main.ts`:
  - Integrated `getFreePort()` on `127.0.0.1` and added `process.env.VITE_DEV_SERVER_URL` fallback.
- `agent/14_bug_solution_log.md`:
  - Appended Bug 004 (LanceDB pandas removal via PyArrow `.to_list()`) and Bug 005 (TypeScript compilation cleanups in desktop renderer).
- `Progress.md`:
  - Marked Phase 1 tasks 11-15 complete and updated Phase 1 status to complete.
- `AgentLog.md`:
  - Documented Phase 1 desktop frontend implementation session.

---

## 2026-11-07 — Phase 2: Ingestion & Workers (Complete)

### Files Added

- `nodes/loader.py`:
  - Built-in `folder_loader` and `file_loader` nodes supporting `.pdf` (via pure-python `pypdf`), `.txt`, `.md`, `.markdown`, `.json`, and `.csv` files.
- `nodes/chunker.py`:
  - Built-in `recursive_chunker` and `token_chunker` nodes producing `Chunks` with metadata and deterministic `chunker_hash` (D10).
- `engine/worker.py`:
  - `WorkerManager` supervising isolated Python worker processes implementing the Node Service Protocol (`GET /health`, `GET /manifest`, `POST /run`, `POST /cancel`) on ephemeral loopback ports (Hard Rule 9, D6).
- `tests/test_loaders.py`:
  - Unit tests for recursive and flat folder loading, single file loading, and PDF page-aware text extraction.
- `tests/test_chunkers.py`:
  - Unit tests for recursive hierarchical splitting, token chunk budgeting, and deterministic `chunker_hash` generation.
- `tests/test_fingerprint_check.py`:
  - Unit tests for `EmbeddingFingerprint` index registration and run-blocking mismatch verification (Hard Rule 7, D10).
- `tests/test_worker_manager.py`:
  - Unit tests for worker lifecycle, health check polling, loopback port assignment, manifest fetching, execution, and cancellation.
- `tests/test_phase2_flow.py`:
  - End-to-end integration test verifying PDF folder ingestion, vector storage, matching query retrieval, and model mismatch error blocking.

### Files Modified

- `pyproject.toml` & `uv.lock`:
  - Added `pypdf>=7.0.0` dependency.
- `engine/contracts.py`:
  - Added `Document` contract model and `FingerprintMismatchError` exception.
- `engine/store.py`:
  - Added `index_record` table to SQLite schema with CRUD methods (`save_index_record`, `get_index_record`, `list_index_records`, `update_index_status`, `delete_index_record`).
- `engine/registry.py` & `engine/wrapper.py`:
  - Added `store` reference to `RunContext` allowing nodes direct access to index fingerprints and status records.
- `nodes/vector_store.py`:
  - Added Ingestion mode to `lancedb_store` upserting chunks, storing vectors, and recording index fingerprints.
- `nodes/retriever.py`:
  - Added embedding fingerprint guard to `vector_retriever` verifying model and dimension against SQLite index record, raising `FingerprintMismatchError` on mismatch.
- `nodes/__init__.py`:
  - Registered `folder_loader`, `file_loader`, `recursive_chunker`, and `token_chunker` in `register_core_nodes`.
- `engine/server.py`:
  - Added `/indices`, `/indices/{collection_name}`, and `/workers` endpoints.
- `engine/export_schemas.py`:
  - Exported schemas for `document.json`, `config_folder_loader.json`, `config_file_loader.json`, `config_recursive_chunker.json`, and `config_token_chunker.json`.
- `apps/desktop/src/renderer/types.ts`:
  - Added `IndexRecord` interface.
- `apps/desktop/src/renderer/api.ts`:
  - Added `fetchIndices()` and `deleteIndex()` API client functions.
- `apps/desktop/src/renderer/components/CustomNode.tsx`:
  - Added visual `indexStatus` badge rendering (`fresh`, `stale`, `mismatch`) for store and retriever nodes.
- `apps/desktop/src/renderer/components/LeftRail.tsx`:
  - Implemented real active index inspection, status badges, `+ Folder` loader shortcut, re-index, and delete actions in the Data tab (Decision L3).
- `apps/desktop/src/renderer/App.tsx`:
  - Implemented dual-graph state preservation with TopBar mode toggle (`[Query graph]` and `[Ingestion graph]`), default ingestion pipeline preloading, index synchronization, and node status enrichment.
- `Progress.md`:
  - Marked Phase 2 complete.

## [2026-12-13] - Phase 3: Inspector, Advanced Retrieval, Canvas Management & Instant App Launch

### Features Added & Fixes

- **Fast Non-Blocking Desktop Window Launch (`apps/desktop/src/main/main.ts`, `apps/desktop/src/renderer/App.tsx`)**:
  - Unblocked `createWindow()` from awaiting Python backend cold boot so Electron displays the desktop window in `<1s` (instead of waiting 15–17s invisibly).
  - Added direct virtualenv Python launch (`.venv/Scripts/python.exe -m engine.cli serve`) before falling back to `uv`, dropping backend readiness time from ~17s to ~1s and avoiding orphaned shell subtrees on exit.
  - Added automatic retry & connection status banner in `App.tsx` when waiting for backend nodes.
- **Collapsible Category Accordions / Dropdowns in LeftRail (`LeftRail.tsx`, `types.ts`)**:
  - Completed collapsible dropdown accordions for all categories with chevron indicators (`ChevronDown`/`ChevronRight`), item count badges, live search filter (`description?: string` added to `NodeManifest`), and Expand All / Collapse All controls.
- **Component Deletion & Removal Options (`CustomNode.tsx`, `ConfigPanel.tsx`, `Canvas.tsx`, `App.tsx`)**:
  - Node header trash icon button on canvas cards, "Remove Component" button in inspector panel, and keyboard `Delete`/`Backspace` pruning with automatic edge disconnection.
- **Phase 3 Advanced Retrieval Nodes, Templates & Test Fixes (`nodes/advanced_retrieval.py`, `engine/templates.py`, `tests/test_phase3_flow.py`, `tests/test_templates.py`)**:
  - All 73 pytest tests passing and desktop `tsc && vite build` + `build:electron` compiling with 0 errors.

## [2026-12-13] - Native Browse Option for Data Ingestion

### Features & Security Added
- **Schema-Driven Path & Extension Metadata (`nodes/loader.py`, `schemas/config_folder_loader.json`, `schemas/config_file_loader.json`)**:
  - Annotated `FolderLoaderConfig.folder_path` with `format: "directory"` and `FileLoaderConfig.file_path` with `format: "file"` and optional `filters` via `json_schema_extra`.
  - Re-exported schemas via `python -m engine.export_schemas`.
- **Shared Electron Native Dialog Abstraction (`apps/desktop/src/main/pathDialog.ts`, `main.ts`, `preload.ts`, `api.ts`)**:
  - Added authoritative repo root resolution (`resolveProjectRoot`) and nearest-existing-directory fallback (`resolveDefaultDirectory`) for relative `./data` paths.
  - Added strict IPC validation (`validateSelectPathRequest`) and caller authorization (`isAuthorizedIpcSender`) on `ipcMain.handle("select-path")` and `get-engine-config`.
  - Attached modal `dialog.showOpenDialog(parentWindow, ...)` with conditional macOS `createDirectory` flag and shared `selectLocalPath()` renderer API.
- **Schema-Driven Config Inspector & Restricted String Arrays (`apps/desktop/src/renderer/components/ConfigPanel.tsx`)**:
  - Rendered **Browse** button next to editable path inputs for any `"format": "directory" | "file"` field cleanly under Hard Rule 10.
  - Added restricted `string[]` comma-separated editor (`StringArrayField`) guarded by `isStringArraySchema` so complex/object arrays remain untouched.
- **Data Tab `+ Folder` / `+ File` Shortcuts & Deterministic State Preservation (`apps/desktop/src/renderer/utils/ingestionSource.ts`, `LeftRail.tsx`, `App.tsx`)**:
  - Added `+ File` alongside `+ Folder` in `LeftRail.tsx` Data tab.
  - Added `applyIngestionSourceSelection` in `ingestionSource.ts` implementing inspect-first updates, zero changes on dialog cancel, `queryGraphState` & existing `ingestionGraphState` preservation, and deterministic loader matching (`selected -> single match -> create new`).
- **Automated Tests (`apps/desktop/tests/browseAndIngestion.test.ts`, `tests/test_loaders.py`, `apps/desktop/package.json`)**:
  - Added TypeScript/Node unit tests (`npm test`: 8/8 passing) and loader manifest schema test (`uv run pytest -v`: 74/74 passing).

## [2026-12-13] - Full-Project Systematic Debugging & Hardening

### Root Causes Fixed
- **Streaming WebSocket Event Bus, Run Completion & Cancellation (`engine/server.py`, `engine/executor.py`, `apps/desktop/src/renderer/api.ts`, `App.tsx`, `RunView.tsx`)**:
  - Broadcast `RunEvent`s via per-app queues and bounded `event_history` replay; added `run_id` and `wait` options on `POST /runs` and tracked running tasks in `app.state.active_tasks` for working `POST /runs/{id}/cancel`.
  - Connected WebSocket before launching async runs in `App.tsx`, keyed completion strictly on graph-level `(!event.node_id)` events, added UI Stop/Cancel button in `RunView.tsx`, and extracted Sources dynamically via `extractSourcesFromNodeRuns()`.
- **Nullable Schema Support & `NaN` Prevention (`apps/desktop/src/renderer/components/ConfigPanel.tsx`, `ingestionSource.ts`)**:
  - Added `resolvePropertySchema()` unwrapping Pydantic `anyOf`/`oneOf` nullable fields (`api_base`, `max_tokens`) and `NumberField` + `parseSafeNumber()` eliminating `NaN` state corruption.
- **Node Contracts & LanceDB Lifecycle (`nodes/embedder.py`, `nodes/vector_store.py`, `nodes/advanced_retrieval.py`, `nodes/chunker.py`, `engine/store.py`)**:
  - Prevented empty-chunk ingestion fallback into query mode; added LanceDB table drop on index deletion and dimension-change table replacement during re-indexing; fixed JSON metadata storage and filter quote escaping.
  - Added `None`-safe text/distance handling across `bm25_retriever`, `hybrid_retriever`, `mmr_retriever`, and `reranker`, overlap bound trimming + unique `chunk_id` in `chunker.py`, and `threading.RLock()` thread safety in `RunStore`.
- **Electron Early-Exit Fail-Fast & Code Hygiene (`apps/desktop/src/main/main.ts`, `engine/templates.py`, `tests/test_bugfixes.py`)**:
  - Stopped `pollHealth` immediately when Python child process exits prematurely; formatted and linted all Python files to pass `ruff check` and `ruff format --check` cleanly.

## [2026-12-13] - Visible Node Port Handles & Interactive Connecting Lines

### Features & Fixes Added
- **Unclipped Accessible Node Handles & Highlighting (`apps/desktop/src/renderer/components/CustomNode.tsx`, `styles.css`, `main.tsx`)**:
  - Removed `overflow: "hidden"` from the outer card container (preserving rounded header corners directly on the header bar) so `<Handle>` dots straddling node edges (`left: 0` / `right: 0`, `14px` diameter, `zIndex: 10`) are visibly unclipped and easily clickable.
  - Added `.react-flow__handle-left`/`.react-flow__handle-right` hover/compatible/active scale styles, edge hover/selected glow, and animated connection preview dashes in `styles.css`.
  - Highlighted compatible opposite-side handles and dimmed incompatible handles during drag/click wiring using `useConnectionPreview()` + `canConnectToActive()`.
- **Centralized Port Validation & Atomic Single-Input Wiring (`apps/desktop/src/renderer/utils/edgeUtils.ts`, `Canvas.tsx`)**:
  - Implemented pure utilities `validateConnection`, `resolveConnectionFromStart`, `canConnectToActive`, `applyUniqueTargetConnection`, `applyEdgeReconnect`, `buildTypedEdge`, and `decorateEdgesWithPortColors` with zero `any` casts.
  - Wired drag-to-connect, click-to-connect (`connectOnClick`), edge reconnection (`onReconnect` + `edgesReconnectable`), keyboard edge deletion (`Backspace`/`Delete`), port-colored directional `MarkerType.ArrowClosed` animated edges, and `styledEdges` decoration in `Canvas.tsx`.
  - Decorated default Query and Ingestion graphs in `App.tsx` and `ingestionSource.ts`.
- **Unit Tests (`apps/desktop/tests/edgeUtils.test.ts`, `tsconfig.test.json`, `package.json`)**:
  - Added unit tests for port validation, visual-validation parity, single-input atomic replacement, invalid-drop preservation, reconnect behavior, and metadata-preserving edge decoration (`npm test`: 15/15 passing).

## [2026-12-13] - Hybrid Local & Cloud Provider Profiles (.env + OS Keychain UI)

### Features & Security Added
- **Environment Auto-Loader & Hybrid Provider Catalog (`engine/env_loader.py`, `engine/providers.py`, `.env.example`, `.gitignore`)**:
  - Added `load_project_env` and `parse_env_file` auto-loading `<repo_root>/.env` in CLI (`engine/cli.py`) and engine startup (`engine/server.py`) while respecting explicit shell environment overrides.
  - Added unified `PROVIDER_SPECS` and built-in profiles (`ollama_local`, `gemini_cloud`, `groq_cloud`, `openai_cloud`, `anthropic_cloud`, `openrouter_cloud`, plus `openai_compatible` custom endpoints) covering chat and embedding presets/dimensions.
  - Implemented `resolve_provider_connection` (supporting `"auto"` model-prefix inference or explicit `provider_profile` selection) and shared `probe_provider_models` endpoint checking across Ollama, Gemini, Groq, OpenAI, Anthropic, and OpenRouter.
- **Ephemeral In-Memory Runtime Secret Propagation (`engine/registry.py`, `engine/wrapper.py`, `engine/executor.py`, `engine/server.py`)**:
  - Added in-memory `app.state.runtime_secrets` (`PUT /secrets`, `PUT/DELETE /secrets/{secret_ref}`), `/providers/catalog`, `POST /providers/reload-env`, `DELETE /providers/{profile_id}`, and live auth/model probes in `/providers/{id}/models` and `/providers/test`.
  - Wired `RunContext.resolve_provider(...)` and `Executor(..., runtime_secrets=...)` so secrets flow strictly in RAM without ever touching SQLite `provider_profile`, `workflow.graph`, `node_run`, or cache keys.
- **LiteLLM Node Schemas & Capability Guard (`nodes/llm.py`, `nodes/embedder.py`, `schemas/config_litellm.json`, `schemas/config_litellm_embedder.json`)**:
  - Added `provider_profile` (`format: "provider_profile"`) and model format hints (`llm_model` / `embedding_model`) to `LiteLLMConfig` and `LiteLLMEmbedderConfig`, exported updated JSON schemas, and guarded `litellm_embedder_run` against chat-only providers (`groq`, `anthropic`) with an actionable error.
- **Electron OS Keychain Secret Store (`apps/desktop/src/main/secretStore.ts`, `main.ts`, `preload.ts`)**:
  - Added `EncryptedSecretStore` encrypting keys at rest via Electron `safeStorage` (`<userData>/provider-secrets.enc.json`), hydrating secrets into Python engine RAM upon health readiness, and exposing authorized IPC channels `is-keychain-available`, `save-secret`, and `delete-secret`.
- **Provider Settings UI & Dynamic Inspector Dropdowns (`ProviderSettingsModal.tsx`, `TopBar.tsx`, `ConfigPanel.tsx`, `providerHelpers.ts`, `App.tsx`, `api.ts`, `types.ts`)**:
  - Added **Providers** button in `TopBar` opening `ProviderSettingsModal` (manage built-in & custom endpoints, save keys into OS Keychain, reload `.env`, test connection, and discover live models).
  - Updated `ConfigPanel.tsx` cleanly via JSON Schema `format` tags (`provider_profile`, `llm_model`, `embedding_model`), offering preset model dropdowns, automatic embedding `dimension` sync, and warnings for chat-only embedders.
- **Unit & Integration Tests (`tests/test_providers.py`, `apps/desktop/tests/secretStore.test.ts`, `tsconfig.test.json`, `package.json`)**:
  - Verified `.env` parsing/reload, keychain-over-env priority, SQLite secret non-persistence, chat-only embedder blocking, Electron encrypted secret storage, and UI helper filtering.

## [2026-12-13] - Automatic Provider Model Discovery & Model Name Sync in Inspector

### Features Added
- **Role-Filtered Live + Catalog Model Discovery (`engine/providers.py`, `engine/server.py`)**:
  - Updated `GET /providers/{profile_id}/models` and `probe_provider_models` to separate live `chat_models` vs `embedding_models` (with dimensions, including Gemini `supportedGenerationMethods`, Ollama `/api/tags`, Anthropic, Groq, OpenAI, and OpenRouter) and fall back cleanly to installed `litellm.model_cost` + curated catalog presets when unconfigured/offline.
- **Automatic Model Loading, Name & Dimension Sync (`ConfigPanel.tsx`, `providerHelpers.ts`, `CustomNode.tsx`, `App.tsx`, `types.ts`, `api.ts`)**:
  - Automatically fetches available models for the selected `provider_profile` right inside `ConfigPanel` (for both `litellm_llm` and `litellm_embedder`, plus a manual `Refresh` trigger), removes duplicate provider prefixes from dropdown labels, displays active `config.model` directly on canvas node cards, and automatically syncs `model` (and `dimension` on embedders) when switching `provider_profile` or picking from the model dropdown.
  - Added stale-main-process restart hint in `api.ts` / `ProviderSettingsModal.tsx` when Electron IPC handlers need an app restart.

## [2026-12-13] - Active 2026 Default Presets, Deprecation Filtering & Live Priority Across All Providers

### Features & Fixes Added
- **Updated Default & Preset Priority Across All Providers ([providers.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/engine/providers.py), [llm.py](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/nodes/llm.py), [.env.example](file:///d:/SACHIN%20RAWAL%20FILES/Projects/Ragshell/.env.example))**:
  - Updated active preset priority order across Ollama (`ollama/llama3.1:8b`, `ollama/qwen2.5:7b`, `ollama/mistral:7b`, `ollama/llama3.2`, `ollama/gemma3`), Google Gemini (`gemini/gemini-3.5-flash-lite`, `gemini/gemini-3.5-flash`, `gemini/gemini-3.6-flash`, `gemini/gemini-flash-latest`, `gemini/gemini-pro-latest`; embeddings `gemini/gemini-embedding-001`, `gemini/gemini-embedding-2`), Groq (`groq/llama-3.3-70b-versatile`, `groq/llama-3.1-8b-instant`, `groq/openai/gpt-oss-120b`, `groq/openai/gpt-oss-20b`, `groq/qwen/qwen3.8-27b`), OpenAI (`gpt-5.4-mini`, `gpt-5.4`, `gpt-4.1-mini`, `gpt-4o-mini`, `gpt-4o`), Anthropic (`anthropic/claude-sonnet-4-6`, `anthropic/claude-haiku-4-5`, `anthropic/claude-opus-4-6`, `anthropic/claude-sonnet-5`), and OpenRouter (`openrouter/openai/gpt-5.4-mini`, `openrouter/anthropic/claude-sonnet-4-6`, `openrouter/google/gemini-3.5-flash-lite`, `openrouter/deepseek/deepseek-v4-flash`, `openrouter/openai/gpt-4o-mini`).
  - Added date-aware `deprecation_date` checks (`_is_model_deprecated`) in catalog fallback and live model sorting so retired models (`gemini-2.5-flash`, `claude-sonnet-4-5`, etc.) are omitted from presets and pushed below active models in live discovery.
  - Stopped `getProviderModelsForSchemaFormat()` in `providerHelpers.ts` from mixing unavailable catalog fallbacks when live discovery (`source === "live"`) returns authoritative models.

## [2026-12-15] - Phase 1–3 UI Completion, Persistent Cache, Partial Re-run & Accessibility Polish

### Features & Fixes Added
- **Persistent Node Output Cache & "Re-run from here" (`engine/graph.py`, `engine/wrapper.py`, `engine/executor.py`, `engine/server.py`)**:
  - Added `compute_downstream_nodes(graph, start_node_id)` BFS utility in `engine/graph.py` raising `ValueError` on unknown node IDs, and surfaced `from_node_id` (HTTP 400 on unknown ID) and `bypass_cache` on `RunRequest` in `engine/server.py`.
  - Added persistent bounded `app.state.node_cache` (500-entry FIFO bound in `wrapper.py`) excluding side-effecting nodes (`_UNCACHEABLE_NODE_TYPES`: `folder_loader`, `file_loader`, `lancedb_store`) and clearing automatically on `lancedb_store` execution or `DELETE /indices/{collection_name}`.
  - Fixed cache hits in `engine/wrapper.py` to still persist `NODE_RUN` rows (`duration_ms=0.0`) to SQLite and emit `RunEvent(FINISHED, data={"cache_hit": True, "duration_ms": 0.0})` so Sources and Trace stay complete across cached runs, paired with `extractAnswerFromNodeRuns` fallback in `App.tsx`.
- **Templates, Saved Workflows & Blank Canvas Modal (`WorkflowsModal.tsx`, `TopBar.tsx`, `graphConversion.ts`, `App.tsx`, `api.ts`, `types.ts`)**:
  - Added **Flows** button in `TopBar.tsx` and save confirmation feedback (`justSaved` / `.ragshell-spin`), opening `WorkflowsModal.tsx` to load backend starter templates (`GET /templates`, `GET /templates/{id}`), open or inline-delete saved workflows (`GET /workflows`, `DELETE /workflows/{id}`), or start blank Query / Ingestion pipelines cleanly (protected by `hasSeededInitialRef`).
- **Live Canvas Node Status, `flow (this run)` Snapshot & Run UX (`CustomNode.tsx`, `RunView.tsx`, `ConfigPanel.tsx`, `App.tsx`)**:
  - Surfaced live execution status (`running`, `success`, `cached`, `error`) directly on canvas node cards with accessible semantic icon + text badges and pulsing highlight during execution.
  - Upgraded `RunView.tsx` with an interactive `flow (this run)` topological snapshot strip (click any node to inspect its Trace entry), `Edited since this run` stale detection (`computeSnapshotSignature`), metrics bar (duration, cached node reuse count, index status), `Fresh run`, per-node Trace `Re-run` action, cached badges, and embedding mismatch `Switch to Ingestion & Re-index` CTA.
  - Added missing API key status alert + `Open Providers & Keys` shortcut inside `ConfigPanel.tsx` when configuring cloud profiles without a saved key.
- **`/ui-ux-pro-max` Accessibility & Keyboard Polish (`useAccessibleModal.ts`, `styles.css`, `WorkflowsModal.tsx`, `ProviderSettingsModal.tsx`, `ConfigPanel.tsx`, `LeftRail.tsx`)**:
  - Added reusable `useAccessibleModal` hook (`role="dialog"`, `aria-modal`, `Escape` close, Tab focus trap, opener focus restore), `:focus-visible` focus rings, `@media (prefers-reduced-motion: reduce)`, semantic SVG + text status badges, and explicit `aria-label` / `aria-hidden="true"` attributes on icon-only buttons.
- **Unit & Integration Tests (`tests/test_cache_and_rerun.py`, `apps/desktop/tests/graphConversion.test.ts`, `tsconfig.test.json`, `package.json`)**:
  - Verified persistent cache hits writing `NODE_RUN`, downstream-only `from_node_id` invalidation, index deletion cache clearing, DAG snapshot conversion/ordering, signature stability, cached answer extraction, and mismatch detection.

## [2026-12-15] - Full-Stack Performance Optimization (Backend, SQLite, Retrieval, Electron & React)

### Optimizations & Verification Added
- **23x Faster Cold Python Engine Boot (`engine/cli.py`, `engine/executor.py`, `engine/providers.py`, `engine/server.py`, `nodes/llm.py`, `nodes/embedder.py`, `nodes/vector_store.py`)**:
  - Replaced eager top-level `litellm`, `lancedb`, and `langgraph` imports with PEP 562 lazy module accessors (`__getattr__`) and on-demand getters (preserving `unittest.mock.patch` targets and import boundaries) plus async daemon warm-up in `ragshell serve` and non-blocking thread execution for `/providers/catalog`.
  - Removed duplicate shadowed helpers and added single-pass grouped caching (`_GROUPED_CATALOG_CACHE`) in `engine/providers.py` (`/providers/catalog`: 7.41 ms baseline -> 1.47–2.53 ms cached).
  - Reduced cold import + registry boot latency from **13,859.9 ms -> 581.5–855.6 ms**.
- **SQLite WAL, Secondary Indexes & Compiled LangGraph Caching (`engine/store.py`, `engine/executor.py`, `engine/wrapper.py`, `engine/server.py`)**:
  - Enabled `PRAGMA journal_mode=WAL`, `PRAGMA synchronous=NORMAL`, `PRAGMA temp_store=MEMORY`, `PRAGMA cache_size=-16000`, `PRAGMA busy_timeout=5000`, and secondary indexes (`idx_node_run_run_id`, `idx_run_workflow_id`, `idx_workflow_updated_at`, `idx_index_record_updated_at`), cutting `RunStore` 10-run reads from **0.97 ms -> 0.18–0.23 ms**.
  - Added `ContextVar`-isolated topology compilation caching (`_COMPILED_GRAPH_CACHE`) eliminating per-run LangGraph `dis` bytecode inspection (`76 ms -> 0 ms`) and eliminated redundant JSON serialization across `wrapper.py` and `store.py`, plus `model_dump_json()` Rust-backed WebSocket event streaming in `engine/server.py`.
  - Cut uncached 5-node `Executor` runs from **39.52 ms -> 2.48–3.35 ms** and HTTP `POST /runs` from **43.30 ms -> 4.25–6.88 ms**.
- **Algorithmic RAG Retrieval, Chunking & Vector Store Improvements (`nodes/advanced_retrieval.py`, `nodes/chunker.py`, `nodes/vector_store.py`, `nodes/loader.py`)**:
  - Replaced $O(K^2 N)$ Jaccard recomputation and union allocations in `mmr_retriever_run` with incremental `max_sims` updates (**46.24 ms -> 4.36–8.68 ms**).
  - Added inverted postings index to `BM25` and query-scoped C-level `list.count()` counting + `heapq.nlargest` top-k dict materialization in `bm25_retriever_run` (**15.84 ms -> 11.85–15.85 ms**, bit-exact parity).
  - Eliminated per-chunk intermediate Pydantic instantiation and inner `sum()` loops in `nodes/chunker.py` (`recursive_chunker`: **7.15 ms -> 2.68 ms** unthrottled; `token_chunker`: **4.00 ms -> 1.70 ms** unthrottled).
  - Collapsed `LanceDBStore` multi-hop `asyncio.to_thread` round-trips and redundant `count_rows()`/`list_tables()` calls into single-hop synchronous workers with bounded normalized connection reuse; avoided double disk reads in `_read_pdf` via `io.BytesIO`. (Reverted unconditional `asyncio.to_thread` folder-loader wrapper after measurements showed 10 ms thread-pool regression on local text folders.)
- **Electron, Vite Bundle Splitting & React Memoization (`main.ts`, `vite.config.ts`, `Canvas.tsx`, `CustomNode.tsx`, `TopBar.tsx`, `LeftRail.tsx`, `ConfigPanel.tsx`, `RunView.tsx`, `App.tsx`)**:
  - Replaced fixed 500 ms Electron `/health` polling with adaptive `60 ms -> 150 ms -> 350 ms` backoff; reduced initial Vite bundle chunk from **457.26 kB (`139.67 kB` gzip) -> 85.27 kB (`24.04 kB` gzip)** via `React.lazy` modals and vendor `manualChunks`.
  - Coalesced WebSocket streaming tokens/events per `requestAnimationFrame`, isolated `ConnectionPreviewContext` and edge styling from node `(x, y)` drag frames, memoized panels and per-node `enrichedNodes` object references, and gated `computeSnapshotSignature` stale checks to Run view.
- **Performance Guard Suite (`tests/test_performance_guards.py`)**:
  - Verified lazy boot isolation, SQLite WAL/index `EXPLAIN QUERY PLAN`, concurrent compiled-topology isolation, bit-exact `BM25`/`MMR` parity, valid `Chunk` contract emission, and catalog cache immutability (all **96 Python tests** + **23 desktop tests** passing).

## [2026-12-15] - Phase 4: Compare, Extensibility, SDK & Control Flow

### Features & Security Hardening Added
- **Cross-Cutting Schema Migrations, Timing & Loopback Hardening (`engine/store.py`, `engine/manifest.py`, `engine/contracts.py`, `engine/registry.py`, `engine/wrapper.py`, `engine/server.py`, `tests/test_phase4_migrations.py`)**:
  - Extended SQLite schema cleanly via idempotent `_migrate_schema()` (`ALTER TABLE` before post-migration indexes) adding `node_run.iteration`, `cache_hit`, `original_duration_ms`, `run.variant_id`, `run.compare_group_id`, `variant`, and `wrapped_worker`.
  - Added `NodeManifest.cacheable`, `NodeManifest.code_hash`, `RESERVED_CONTROL_OUTPUT_KEYS` (`__route__`, `__bypassed__`, `__skipped__`), and `RunContext.iteration`.
  - Enforced loopback `Host` header middleware and WebSocket `Origin` guards (`allow_test_hosts` restricted to `PYTEST_CURRENT_TEST` or explicit test config) and synchronized `node_cache_timings` eviction strictly with `node_cache`.
- **Side-by-Side Compare Mode (`engine/compare.py`, `engine/server.py`, `engine/wrapper.py`, `apps/desktop/src/renderer/components/CompareTab.tsx`, `RunView.tsx`, `compareUtils.ts`, `tests/test_compare.py`, `compareUtils.test.ts`)**:
  - Added variant CRUD endpoints (`/workflows/{id}/variants/...`), non-blocking `POST /compare`, `GET /compare/{id}`, and `POST /compare/{id}/cancel`, `apply_variant_config` with single-required-matching-type `__bypass__` validation (`reranker`, `mmr_retriever`, `query_transform`), upfront embedder/index warnings, `shared` vs `cold` (`bypass_cache`) modes, `ab` / `ba` execution ordering, and split A | B Answer/Sources/Trace diff view.
- **Zero-Dependency Python Adapter SDK & Streaming Worker Supervision (`sdk-python/`, `engine/worker.py`, `engine/sdk_installer.py`, `engine/server.py`, `WrapRepoModal.tsx`, `LeftRail.tsx`, `App.tsx`, `tests/test_sdk_and_wrap.py`)**:
  - Created zero-dependency Python `>=3.9` `sdk-python/` (`ragshell_sdk`) with `@node`, sync/generator/`async def` worker execution on `ThreadingHTTPServer`, chunked HTTP/1.1 NDJSON streaming, concurrent `POST /cancel`, `Host` + `RAGSHELL_WORKER_TOKEN` bearer auth, and `--port 0` `RAGSHELL_WORKER_READY` handshake.
  - Upgraded `WorkerManager` with daemon stdout/stderr draining threads + bounded log buffers, streaming NDJSON event relay, Windows `taskkill /T /F` process-tree kill, opt-in bundled SDK venv installation (`409 SDK_NOT_INSTALLED` consent gate), lazy boot without auto-spawning saved workers, command-hash approval gate, and `WrapRepoModal.tsx` desktop UI.
- **`code_node` & `http_node` (`nodes/code_node.py`, `nodes/http_node.py`, `engine/cli.py`, `ConfigPanel.tsx`, `tests/test_code_and_http_nodes.py`)**:
  - Added isolated `code_node` subprocess execution with scrubbed environment, `sys.stdout = sys.stderr` log isolation, `--result-file` output/log caps, tree termination on timeout/cancel, and generic `format: "code_python"` editor + enum dropdown rendering in `ConfigPanel.tsx`.
  - Added async `http_node` with RAM-only `${SECRET:...}` / `${ENV:...}` interpolation, error secret redaction, redirect cap (`<= 3`), streaming `max_response_bytes` limit, and single-resolution DNS-pinned SSRF checks blocking metadata CIDRs, IPv4-mapped IPv6, and `RAGSHELL_ENGINE_PORT`.
- **Router, Bounded Loop & `agentic_rag` Template (`nodes/control_flow.py`, `engine/validation.py`, `engine/executor.py`, `engine/templates.py`, `edgeUtils.ts`, `RunView.tsx`, `edgeUtils.test.ts`, `tests/test_control_flow.py`)**:
  - Added `router_node` and `loop_node` (`max_iterations` `1..10`, `cacheable=False`), strict remove-`loop_node` acyclicity + entry/exit validation, isolated async control-flow wave scheduler with dormant-branch `"skipped"` traces and multi-source fan-in merges (leaving `_COMPILED_GRAPH_CACHE` untouched for standard DAGs), `agentic_rag` template (`query_input -> litellm_embedder -> vector_retriever -> loop_node --retry--> query_transform -> litellm_embedder`, exiting `final_query`/`final_context` to `prompt_template`), control-flow edge badges/dash styling, and updated exported schemas (`schemas/`).

## [2026-12-15] - Phase 4 Deep Audit & Full-Stack Regression Hardening

### Bugs & Gaps Resolved
- **`http_node`, `code_node`, `worker.py` & `sdk_installer.py` Hardening (`nodes/http_node.py`, `nodes/code_node.py`, `engine/worker.py`, `engine/sdk_installer.py`)**:
  - Checked `is_loopback` before `is_reserved` (fixing Python 3.13 `::1` rejection), blocked `0.0.0.0/8` & `fd00:ec2::254`, preferred IPv4 ahead of IPv6 with multi-IP `ConnectError` fallback, stripped auth/cookie headers on cross-origin redirects, fixed `HTTPStatusError`/`RequestError` secret-redacted recreation, enforced `trust_env=False`, and fixed JSON/quoted placeholder edge cases.
  - Fixed `code_node` temp file leaks, broken-pipe stdin writes on syntax errors via concurrent stream readers, and POSIX `SIGKILL` timeout escalation.
  - Scrubbed parent `RAGSHELL_AUTH_TOKEN`, `RAGSHELL_ENGINE_PORT`, and host `*_API_KEY`/`*_SECRET`/`*_TOKEN` env vars in `build_worker_env`; hardened `scaffold_worker_file` filename/ID validation returning `(path, created)`.
- **SDK Decorator, Streaming Server, Store & Wrapper (`sdk-python/ragshell_sdk/`, `engine/server.py`, `engine/wrapper.py`, `engine/store.py`, `engine/executor.py`)**:
  - Added `get_type_hints()` + PEP 563 string annotation unwrapping in `decorator.py`, reserved `"ctx"` exclusively (allowing `"context"` RAG ports), hardened `_LoopbackThreadingHTTPServer` + IPv6/Host/`Content-Length` checks, added `ctx.is_cancelled()` in async generators, keyed `active_cancels` per request token, and triggered cancellation on stream disconnects.
  - Fixed `provider_key:` secret-ref resolution, strict IPv6/empty `Host` & `urlsplit` `Origin` guards (HTTP + WS), atomic temp-probe re-registration, `cacheable=None` preserving `@node(cacheable=True)`, worker stop on re-approval, manifest persistence on lazy start, explicit `asyncio.CancelledError` logging in `wrapper.py`, pre-`create_run` `__bypass__` validation, and nullable `workflow_id`/`approved_hash` alignment in `store.py`.
- **Backend & Frontend Compare Mode (`engine/compare.py`, `engine/server.py`, `engine/store.py`, `SchemaPrimitives.tsx`, `CompareTab.tsx`, `ConfigPanel.tsx`, `compareUtils.ts`, `ingestionSource.ts`, `RunView.tsx`)**:
  - Checked `table_name` alongside `collection_name` and all embedders across variants, blocked `__bypass__` on `router_node`/`loop_node`/`control-flow`, extracted `final_context` & empty downstream contexts with multi-key relevance scoring, fixed `execution_order="ba"` slot identification after cache eviction, surfaced failed variant status as `"error"`, scoped `delete_variant` by `workflow_id`, and deep-merged node overrides.
  - Replaced zombie `setInterval` with sequence-guarded polling + WebSocket live events, reset state on workflow switch, extracted shared `SchemaPrimitives.tsx` (`$defs`/`$ref` unwrapping in `resolvePropertySchema`) across `ConfigPanel.tsx` and `CompareTab.tsx` (removing the 4-field cap), sorted Sources chunks by variant rank with scores, added explicit error indicators, and integrated RunView's bottom bar `[Send]` with Compare mode.
- **Control-Flow Validation, Scheduler & Canvas Wiring (`nodes/advanced_retrieval.py`, `nodes/control_flow.py`, `engine/templates.py`, `engine/validation.py`, `engine/executor.py`, `edgeUtils.ts`, `graphConversion.ts`, `CustomNode.tsx`, `WrapRepoModal.tsx`, `api.ts`, `main.ts`)**:
  - Fixed `agentic_rag` `query_transform` (`hyde`/`expand`/`expansion`/`rewrite`), rejected `loop -> loop` self-loops & `done`-path cycles, cleared `skipped_nodes` & propagated dormant skips per retry wave for `router_node`-inside-`loop_node`, added deadlock detection, sibling wave cancellation, and multiplicative nested loop budgets.
  - Enabled multi-source canvas fan-in for `agentic_rag` and router merges (`edgeUtils.ts`), cleared stale edge labels/dashes on reconnect with dark-mode label styling, added `"skipped"` styling & live manifest resolution in `CustomNode.tsx`, fixed `computeRunMetrics` cache counting, fixed `409` body double-read (`api.ts`), surfaced `command`/`cwd`/`secret_refs` before worker approval & live log refresh (`WrapRepoModal.tsx`), moved engine tokens/SDK path into `env`, and enabled unconditional `win32` `taskkill /T /F` in `main.ts`.
- **Verification Regressions Added (`tests/test_phase4_audit_regressions.py`, `apps/desktop/tests/compareUtils.test.ts`, `edgeUtils.test.ts`, `graphConversion.test.ts`)**:
  - Added 9 backend audit regression tests (`pytest`: 127 total passing) and 6 new desktop unit assertions (`npm test`: 31 total passing).
