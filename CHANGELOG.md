# Changelog

All notable changes to Ragshell will be documented in this file.

## [0.1.0] - 2026-12-15

### Added
- Visual RAG workflow builder (`apps/desktop`) powered by React Flow (`@xyflow/react`) with separate Query and Ingestion canvases, node drag-and-drop, typed animated port connections, node inspector, and native file/folder picker integration.
- Dual execution engine (`engine/executor.py`, `engine/validation.py`) supporting DAG workflows and cyclic control-flow RAG pipelines (`router_node`, `loop_node`) with per-node caching, run snapshots, trace inspection, and WebSocket live streaming.
- Side-by-side Variant A | B Compare Mode with chunk overlap/rank delta diffing and uncached vs cached latency metrics.
- Wrapped external Python repository nodes (`sdk-python`, `engine/worker.py`) with two-step preview & Main-confirmed command approval, prebuilt SDK wheel installation, and streaming NDJSON support.
- Multi-provider LLM and embedding support (`litellm_llm`, `litellm_embedder`) for local Ollama and cloud APIs with live model discovery and OS Keychain encrypted credential storage.
- Local SQLite persistence (`RunStore`) and LanceDB vector storage (`lancedb_store`, `vector_retriever`) with embedding fingerprint compatibility checks, crash recovery (`interrupted` stale runs), and dry-run `/runs/purge` cleanup.
- Canvas 50-step undo/redo (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`), dirty-state close guard (`beforeunload`), and rotating secret-redacted file logging (`engine/logging_config.py`).

### Security
- Electron 45 desktop shell with `sandbox: true`, bundled single-file preload, `app://bundle` protocol handler with exact-port CSP, bidirectional HMAC boot challenge, and single-use `ws-ticket` authentication.
- Hash-bound workflow trust gate (`trust_hash`), OS handle-verified path confinement, SSRF DNS-pinning + redirect suppression on credentialed provider requests, scrubbed child process environments, fail-closed `EncryptedSecretStore` with atomic writes, and SQLite `node_run` `ON DELETE CASCADE` foreign-key enforcement.
