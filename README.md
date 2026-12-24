# Ragshell

> License: Pending selection (deferred by maintainers)

Local-first visual RAG pipeline builder, execution engine, Compare runner, and isolated Python repo wrapper powered by Electron, React Flow, FastAPI, SQLite, LanceDB, and LiteLLM.

## Architecture Overview

- **`engine/`**: FastAPI server (`server.py`), dual DAG/cyclic execution engine (`executor.py`), typed contracts (`contracts.py`), SQLite persistence with cascading FKs (`store.py`), SSRF/path-confinement/trust controls (`security.py`), runtime path resolution and legacy data migration (`paths.py`), wrapped worker supervisor (`worker.py`), and secret-redacted rotating logging (`logging_config.py`).
- **`nodes/`**: Built-in loaders (`folder_loader`, `file_loader`), chunkers (`recursive_chunker`, `token_chunker`), embedders/LLMs (`litellm_embedder`, `litellm_llm`), vector stores/retrievers (`lancedb_store`, `vector_retriever`, `bm25_retriever`, `mmr_retriever`, `reranker`), control-flow nodes (`router_node`, `loop_node`), `http_node`, and `code_node`.
- **`sdk-python/`**: Standalone `ragshell-sdk` decorator and `ThreadingHTTPServer` runner (also bundled as `engine/assets/ragshell_sdk-0.1.0-py3-none-any.whl`) for wrapping external Python repositories cleanly.
- **`apps/desktop/`**: Sandboxed Electron (`sandbox: true`, custom `app://bundle` protocol + CSP, encrypted OS keychain storage) + React Flow canvas with 50-step Undo/Redo, dirty-state close guard, Query/Ingestion dual canvases, and A/B Compare UI.

## Development & Verification

### Python Backend

```powershell
uv sync --all-groups
uv run ruff check
uv run ruff format --check
uv run pytest --cov=engine --cov=nodes -q
```

### Desktop Shell (Electron + React Flow)

```powershell
cd apps\desktop
npm install
npm test
npm run build
npm run build:electron
npm start
```

### CLI Execution

```powershell
uv run ragshell run graph.json --input "your question"
```

## Runtime Configuration

| Variable | Default | Purpose |
|---|---|---|
| `RAGSHELL_DATA_DIR` | OS `userData` dir | Override root directory for SQLite DB, LanceDB store, and logs |
| `RAGSHELL_LOG_DIR` | `<data_dir>/logs` | Directory for 5 MiB x 5 rotating secret-redacted engine logs |
| `RAGSHELL_STORE_TRACE_PAYLOADS` | `full` | Trace persistence verbosity (`full`, `redacted`, or `off`) |
| `RAGSHELL_RETENTION_DAYS` | unset (disabled) | Optional age-based automatic historical run pruning |
| `RAGSHELL_MAX_RUNS` | unset (disabled) | Optional count-based automatic historical run pruning |
| `RAGSHELL_ENABLE_DOCS` | unset (`0`) | Set to `1` to enable FastAPI `/docs`, `/redoc`, and `/openapi.json` |

## Supported Platforms

- **Windows 10/11 (x64):** Primary tested runtime.
- **macOS / Linux:** Cross-platform storage, signal, and packaging code paths exist, but live runtime verification on macOS and Linux is pending before GA release.

> **Legacy DB note:** Earlier development runs created `ragshell.db` inside the repository root. Automatic migration copies it non-destructively into the OS `userData` directory (`%APPDATA%\Ragshell\ragshell.db` on Windows). You may archive or delete the repo-root `ragshell.db` once verified.

## Documentation

- [Security Policy & Trust Boundaries](SECURITY.md)
- [Privacy & Local Data Handling](PRIVACY.md)
- [Release & Packaging Guide](docs/RELEASE.md)
- [Changelog](CHANGELOG.md)
