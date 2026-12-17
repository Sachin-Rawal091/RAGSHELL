---
title: "bug_solution log"
order: 14
type: ""
status: "In discussion"
phase: []
notion_id: "408b9154-df74-80f1-8a60-f7feba6dc04d"
notion_url: "https://app.notion.com/p/bug_solution-log-408b9154df7480f18a60f7feba6dc04d"
summary: "This store the bug with their solutions during development "
---

# bug_solution log

> **Summary**: This store the bug with their solutions during development 

# This file store the bugs with their solution(if any) during development . All new bugs are store here for development.

---

## Bug 001: Entry Node Output Seeding in LangGraph State
- **Symptom**: During initial compile and run of the test graph, `stub_prompt` failed with `TypeError: 'NoneType' object is not iterable` because the entry node `query_input` (which has no incoming edges) had an empty `node_inputs` map and emitted `{"query": ""}`, causing downstream prompt inputs to be empty.
- **Root Cause**: Future output keys (`q__query`) were being pre-seeded into LangGraph's `initial_state` before entry nodes actually ran. This violated state invariants (state keys must represent outputs of completed nodes) and caused entry nodes to awkwardly attempt reading from their own future outputs.
- **Root Fix**: `initial_state` starts clean and empty `{}`. The executor passes external graph inputs (`inputs`) directly to entry nodes (`inp_map == {}`), which execute naturally, populate their output keys, and write valid `NODE_RUN` records.

## Bug 002: LangGraph Fan-In Re-Execution Multiplied NODE_RUN Rows
- **Symptom**: `test_node_run_rows_written` expected exactly 5 rows (one per node), but 7 rows were written.
- **Root Cause**: In DAG graphs where a node (`prompt`) has inputs from multiple upstream paths with different topological depths (`q` at depth 1 and `ret` at depth 2), LangGraph scheduled the fan-in node as soon as the first dependency completed, and then scheduled it again when the second completed.
- **Root Fix**: Replaced the temporary loosened assertion (`assert len(node_runs) >= 5`) with a strict root fix: in `_node_fn`, verify all incoming state keys exist before execution (`if state_k not in state: return {}`). Each node in the DAG now executes exactly once, and `assert len(node_runs) == 5` passes cleanly.

## Bug 003: Premature Scheduling of Multi-Input Fan-In Nodes in LangGraph
- **Symptom**: In end-to-end RAG graphs (`q -> emb -> ret -> prompt` and `q -> prompt`), `prompt` executed twice: once when `q` completed (with `context: null`), triggering `llm` prematurely and exhausting stream generators, and again when `ret` completed.
- **Root Cause**: LangGraph is a bulk-synchronous parallel (BSP) engine where edges act as triggers rather than in-degree barriers. Without an upstream completeness check, any incoming branch triggers premature downstream execution.
- **Root Fix**: In `engine/executor.py` (`_node_fn`), check that every upstream state key in `inp_map` is present in `state`. If any upstream dependency has not yet completed, the node yields empty state `{}` without invoking the node wrapper, without logging to `NODE_RUN`, and without scheduling downstream nodes. Once all dependencies finish, the node executes cleanly with all inputs present.

## Bug 004: LanceDB Dependency on Pandas in Zero-Shot Search Queries
- **Symptom**: `ModuleNotFoundError: No module named 'pandas'` occurred when `lancedb_store` executed vector queries via `.to_pandas().to_dict(orient="records")`.
- **Root Cause**: LanceDB's `.to_pandas()` method converts PyArrow record batches through pandas DataFrames, requiring pandas in the runtime environment contrary to minimal local-first dependency principles.
- **Root Fix**: Replaced `.to_pandas().to_dict()` with LanceDB's native zero-copy PyArrow conversion `.to_list()`. This eliminated the pandas requirement, reduced memory overhead, and accelerated query result serialization.

## Bug 005: TypeScript Compilation Warnings in Electron Desktop Renderer
- **Symptom**: `npm run build` failed under strict TypeScript compiler options with `TS6133: 'NodeCategory' is declared but its value is never read` in `LeftRail.tsx` and `'events' is declared but its value is never read` in `RunView.tsx`.
- **Root Cause**: Dead imports in the palette component and an unrendered prop in `RunView.tsx`.
- **Root Fix**: Pruned unused imports in `LeftRail.tsx` and integrated `events` into a dedicated Live Event Stream panel inside the Trace tab of `RunView.tsx`, providing visual real-time inspection of WebSocket events.

## Bug 006: Duplicate Node Registration in CLI Default Registry
- **Symptom**: Spawning the engine via `ragshell serve` failed with `ValueError: Node type already registered: 'query_input'`.
- **Root Cause**: `_default_registry` in `engine/cli.py` invoked both `register_core_nodes` and `register_stub_nodes`, both of which unconditionally attempted to register `query_input` and `output`.
- **Root Fix**: Added `if manifest.id not in registry._manifests:` guards in `register_stub_nodes` in `nodes/__init__.py`, ensuring production core nodes take precedence without duplicate registration crashes.

## Bug 007: ELECTRON_RUN_AS_NODE Inheritance in Electron Main Process
- **Symptom**: Running `npm start` failed with `TypeError: Cannot read properties of undefined (reading 'whenReady')`.
- **Root Cause**: The parent development environment exported `ELECTRON_RUN_AS_NODE=1`. When this variable is present, `electron.exe` runs in bare Node.js mode and `require("electron")` exports a string path instead of the framework API.
- **Root Fix**: Created `apps/desktop/scripts/start.js` which deletes `ELECTRON_RUN_AS_NODE` from `process.env` before spawning `electron dist-electron/main.js`.

## Bug 008: Disconnected WebSocket Event Bus, Unpopulated Cancel Tasks & Stuck Running State
- **Symptom**: Clicking **Run** in the desktop UI could leave the button stuck on `"Running..."`, never streamed live tokens over WebSocket, always returned `{"status": "not_running"}` on `/runs/{id}/cancel`, and dropped `NODE_RUN`/Sources extraction whenever retriever nodes had generated IDs (`vect_*`, `hybr_*`, `rera_*`).
- **Root Cause**: Four compounding defects: (1) `engine/server.py` `_emit` wrote to a local throwaway queue instead of broadcasting to WebSocket subscribers in `active_event_queues`, (2) `POST /runs` never tracked an `asyncio.Task` in `active_tasks`, (3) `App.tsx` subscribed to WebSocket *after* synchronous `POST /runs` completed and treated individual node `finished` events (`node_id != null`) as graph-run completion, and (4) `App.tsx` searched `node_runs` by substring `"retriever"` rather than inspecting parsed `outputs.context`.
- **Root Fix**: Added per-app `event_history` replay + fan-out broadcasting, `run_id` + `wait=false` background execution tracked in `app.state.active_tasks` with `asyncio.CancelledError` handling in `executor.py`, pre-run WebSocket subscription + graph-level `!event.node_id` completion checks + UI Cancel button in `RunView.tsx` + topological `extractSourcesFromNodeRuns()`.

## Bug 009: Missing Optional (`anyOf`) Config Inputs & `NaN` Numeric Corruption in Inspector
- **Symptom**: Optional (`| None`) Pydantic fields (`api_base` on `litellm_llm`/`litellm_embedder`, `max_tokens` on `litellm_llm`) did not render input controls in `ConfigPanel.tsx`, and clearing numeric inputs serialized `NaN` as `null` to Pydantic.
- **Root Cause**: Pydantic v2 exports `T | None` as `anyOf: [{"type": ...}, {"type": "null"}]` with no top-level `type` field, and `parseFloat("")` produced `NaN`.
- **Root Fix**: Added `resolvePropertySchema()` to unwrap nullable `anyOf`/`oneOf` variants cleanly and `NumberField` + `parseSafeNumber()` rejecting `NaN` and respecting `minimum`/`maximum`/nullable defaults.

## Bug 010: Empty Ingestion Batch Fallback to Vector Query Mode
- **Symptom**: Running ingestion over an empty document folder still called `litellm.aembedding(input=[""])` and caused `lancedb_store` to execute vector similarity search instead of stopping cleanly.
- **Root Cause**: `nodes/embedder.py` fell back to `[""]` when `inputs["chunks"]` was `[]`, and `nodes/vector_store.py` only entered ingestion if `chunks` was truthy, falling through into query mode when `chunks == []`.
- **Root Fix**: Explicit empty-list short-circuiting in both `litellm_embedder_run` and `lancedb_store_run` when `"chunks" in inputs` and `chunks` is empty.

## Bug 011: Stale LanceDB Vector Schema Dimension Crashes on Re-Index or Delete
- **Symptom**: Re-indexing into a table or deleting an index via `DELETE /indices/{collection}` and re-ingesting with a different embedding dimension crashed with `LanceError(Arrow): Cast error: Cannot cast to FixedSizeList`.
- **Root Cause**: `DELETE /indices/{collection}` only removed the SQLite row without dropping the backing LanceDB table, and `LanceDBStore.upsert` tried merging mismatched dimensions.
- **Root Fix**: Added `LanceDBStore.drop_table()`, wired `DELETE /indices/{collection}` to drop the backing table too, replaced `str(meta)` with valid JSON (`json.dumps`), escaped quotes in LanceDB filter expressions, and recreated the table cleanly in `upsert` when vector dimensions change.

## Bug 012: Advanced Retrieval Crashes on `None` Chunk Fields & Chunker Overlap Invariant
- **Symptom**: Passing chunks with `text=None` or `_distance=None` (allowed by `Chunk` contract) raised `AttributeError`/`TypeError` across `bm25_retriever`, `hybrid_retriever`, `mmr_retriever`, and `reranker`; setting `chunk_overlap >= chunk_size` caused chunks longer than `chunk_size`.
- **Root Cause**: Direct unguarded `.lower()` / `float(...)` calls and overlap retention exceeding `chunk_size - split_len`.
- **Root Fix**: Shared `_safe_text()`, `_safe_distance()`, `_coerce_chunk_dict()`, non-zero `BM25.avg_doc_len` guard, plus bounded overlap trimming and unique `chunk_id` hashing in `nodes/chunker.py`.

## Bug 013: SQLite Lock Safety & Electron Startup Fail-Fast
- **Symptom**: Shared SQLite `sqlite3.Connection` across async threads lacked a lock, and Electron waited 30s if the Python backend exited prematurely on startup.
- **Root Cause**: `RunStore` used `check_same_thread=False` without a lock, and `pollHealth` retried blindly after child process exit.
- **Root Fix**: Added `threading.RLock()` across all `RunStore` DB operations, aborted `pollHealth` immediately on child process `exit` in `main.ts`, and surfaced early startup errors in `App.tsx`.

## Bug 014: Code Quality / Ruff Lint & Format Violations
- **Symptom**: `uv run ruff check engine/ nodes/ tests/` failed with 71 errors (line lengths > 99 and unsorted imports).
- **Root Fix**: Ran `ruff format` and wrapped remaining string literals cleanly across `engine/templates.py`, `nodes/advanced_retrieval.py`, `tests/test_advanced_retrieval.py`, and `tests/test_phase3_flow.py`.




