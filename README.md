<div align="center">

# Ragshell

**A local-first visual RAG pipeline builder, execution engine, and A/B benchmark studio.**

Build, inspect, compare, and debug Retrieval-Augmented Generation workflows on your own machine—without locking into a cloud platform or losing visibility into what every node actually did.

[![CI](https://github.com/Sachin-Rawal091/RAGSHELL/actions/workflows/ci.yml/badge.svg)](https://github.com/Sachin-Rawal091/RAGSHELL/actions/workflows/ci.yml)
![Version](https://img.shields.io/badge/version-0.1.0-blue)
![Python](https://img.shields.io/badge/python-3.11%2B-3776AB?logo=python&logoColor=white)
![Node.js](https://img.shields.io/badge/node-22%2B-339933?logo=nodedotjs&logoColor=white)
![Electron](https://img.shields.io/badge/electron-45-47848F?logo=electron&logoColor=white)
![License](https://img.shields.io/badge/license-Apache--2.0-blue)

[Features](#key-features) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Nodes & Templates](#built-in-nodes--templates) · [Providers](#supported-providers) · [CLI](#cli-reference) · [SDK](#wrapping-external-python-repos) · [Development](#development--testing)

</div>

---

## Overview

Ragshell pairs a **sandboxed Electron + React Flow desktop app** with a **local Python FastAPI execution engine**, **SQLite** trace storage, **LanceDB** vector & full-text search, and **LiteLLM** multi-provider routing.

Every workflow runs locally against loopback (`127.0.0.1`), records full per-node execution traces (`inputs`, `outputs`, timings, token usage, cost, and cache hits), and lets you compare two pipelines side-by-side with honest statistical and LLM-judge scoring.

> **Status:** Early release (`v0.1.0`). Windows 10/11 (x64) is the primary live-tested desktop runtime. CI runs Python and desktop tests/builds on both Windows and Ubuntu; live desktop packaging verification on macOS and Linux is planned before GA (see [Release & Packaging Guide](docs/RELEASE.md)).

---

## Key Features

- **Visual Dual-Canvas Builder (`apps/desktop`)**
  - Separate **Query** and **Ingestion** canvases powered by React Flow (`@xyflow/react`).
  - Typed, color-coded port connections with compatibility validation, on-line cut/delete buttons, cycle-safe **Auto-arrange**, 50-step Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`), and dirty-state close protection.
- **Dual Execution Engine (`engine/executor.py`)**
  - Standard DAG workflows compile to cached topologies via LangGraph (`engine/executor.py` is the only module permitted to import `langgraph`/`langchain-core`).
  - Workflows containing `router_node` or `loop_node` execute on a dedicated bounded wave scheduler with dormant-branch skipping, retry loops, and deadlock protection.
- **Run Inspector, Chat & Smart Caching**
  - Live WebSocket streaming of tokens, progress events, and per-node statuses.
  - Full SQLite `NODE_RUN` history with cache-hit detection, original vs. cached latency, `Re-run from here`, and cache-bypassing `Rerun` / `Fresh` actions.
- **A/B Workflow Compare Mode**
  - Compare any two saved workflows, templates, or variants on the same test cases and corpus snapshot (`cold`, `warm_isolated`, or `shared` cache policies; alternating execution order).
  - Separate **Deterministic** and blind randomized **LLM Judge** quality verdicts gated by paired bootstrap 95% confidence intervals (`verdict-v2.0`), plus a separate operational recommendation (trial failures → finished-trial median latency → complete non-zero cost).
  - Interactive ECharts dashboards, Markdown-rendered side-by-side answers, and counterfactual node-swap analysis.
- **Hybrid Retrieval & Embedding Safety**
  - Dense cosine vector search + native LanceDB FTS BM25 + Reciprocal Rank Fusion (RRF), MMR diversity selection, cross-score reranking, and query transforms (`rewrite`, `expand`, `step_back`, `hyde`).
  - **Embedding fingerprint checks** block mismatched query/index models or dimensions before returning silently bad results.
- **External Python Repo Wrapping (`sdk-python`)**
  - Zero-dependency `ragshell-sdk` (`>=3.9`) wraps external Python pipelines into isolated loopback worker processes with streaming progress/tokens, cancellation, and explicit user command approval.
- **Local-First Security**
  - No cloud account or telemetry required. API keys are encrypted with Electron `safeStorage` (OS keychain) and held in engine RAM only.
  - Hash-bound workflow trust gates (`trust_hash`), dialog-authorized path confinement, DNS-pinned SSRF guards, scrubbed child environments, and secret-redacted rotating logs. See [SECURITY.md](SECURITY.md) and [PRIVACY.md](PRIVACY.md).

---

## Architecture

```mermaid
flowchart LR
    UI["Electron Desktop App<br/>React 18 · React Flow · ECharts<br/>(sandboxed, app://bundle + CSP)"]
    API["Local FastAPI Engine<br/>127.0.0.1 ephemeral port<br/>HMAC Boot Nonce · Bearer · ws-ticket"]
    EXEC["Dual Executor<br/>DAG (LangGraph) + Control-Flow Scheduler<br/>Caching · Tracing · Trust Gate"]
    NODES["Built-in Nodes (20)<br/>Loaders · Chunkers · Retrieval<br/>Query Transform · Router/Loop · HTTP/Code"]
    STORE["Local Persistence<br/>SQLite (ragshell.db, WAL + FK Cascade)<br/>LanceDB (Vectors + FTS)"]
    LLM["LiteLLM Providers<br/>Ollama (Local) · Gemini · OpenAI<br/>Anthropic · Groq · OpenRouter · Custom"]
    SDK["Wrapped Python Workers<br/>ragshell-sdk (isolated subprocess)<br/>Scrubbed Env · NDJSON Streaming"]

    UI <-->|"HTTP + WebSocket"| API
    API --> EXEC
    EXEC --> NODES
    EXEC --> STORE
    NODES --> STORE
    NODES --> LLM
    NODES --> SDK
```

---

## Quick Start

### Prerequisites

- **Python** `3.11+` and [`uv`](https://docs.astral.sh/uv/)
- **Node.js** `22+` and `npm`
- **Optional (local models):** [Ollama](https://ollama.com/) running at `http://127.0.0.1:11434`

### 1. Clone the repository

```bash
git clone https://github.com/Sachin-Rawal091/RAGSHELL.git
cd RAGSHELL
```

### 2. Install Python dependencies

```bash
uv sync --all-groups
```

### 3. Configure a model provider (optional for tests/stubs)

Either add keys securely through **Settings → Providers** inside the desktop app (stored in your OS keychain), **or** copy `.env.example` to `.env` and fill in only the provider(s) you use:

```bash
# Windows PowerShell
Copy-Item .env.example .env

# macOS / Linux
cp .env.example .env
```

For fully local operation with Ollama:

```bash
ollama pull nomic-embed-text
ollama pull llama3.1:8b
```

### 4. Build and launch the desktop app

```bash
cd apps/desktop
npm install
npm run build
npm run build:electron
npm start
```

Electron spawns the local Python engine automatically on an ephemeral loopback port, performs the HMAC boot handshake, and opens the Ragshell desktop workspace.

---

## Built-in Nodes & Templates

### Core Nodes (20)

| Category | Node IDs |
| --- | --- |
| **I/O & Terminal** | `query_input`, `output` |
| **Loaders** | `folder_loader`, `file_loader` |
| **Chunkers** | `recursive_chunker`, `token_chunker` |
| **Models (LiteLLM)** | `litellm_embedder`, `litellm_llm` |
| **Vector Store & Retrieval** | `lancedb_store`, `vector_retriever`, `bm25_retriever`, `hybrid_retriever`, `mmr_retriever`, `reranker`, `query_transform` |
| **Prompting** | `prompt_template` |
| **Control Flow** | `router_node`, `loop_node` |
| **Extensibility** | `http_node`, `code_node` |

Deterministic stub nodes (`stub_retriever`, `stub_prompt`, `stub_llm`) are also registered for offline CI and smoke tests.

### Prebuilt Workflow Templates (5)

| Template ID | Mode | Description |
| --- | --- | --- |
| `naive_rag` | Query | Baseline dense vector retrieval + prompt formatting + LLM answer |
| `hybrid_rerank` | Query | Dense vector search + native LanceDB BM25 fused with RRF and reranked |
| `hyde_rag` | Query | Dual-branch HyDE query expansion fused with the original query via RRF |
| `agentic_rag` | Query | Pre-retrieval query transform + bounded `loop_node` retry/re-embed loop |
| `ingestion` | Ingestion | Folder loader → recursive chunker → embedder → LanceDB upsert + FTS index |

---

## Supported Providers

Configured via `engine/providers.py` and routed through LiteLLM:

| Provider | ID | Chat | Embeddings | Environment Variable |
| --- | --- | :---: | :---: | --- |
| **Ollama (Local)** | `ollama` | Yes | Yes | `OLLAMA_API_BASE` *(optional)* |
| **Google Gemini** | `gemini` | Yes | Yes | `GEMINI_API_KEY` *(alt: `GOOGLE_API_KEY`)* |
| **OpenAI** | `openai` | Yes | Yes | `OPENAI_API_KEY` |
| **Anthropic** | `anthropic` | Yes | — | `ANTHROPIC_API_KEY` |
| **Groq** | `groq` | Yes | — | `GROQ_API_KEY` |
| **OpenRouter** | `openrouter` | Yes | Yes | `OPENROUTER_API_KEY` |
| **OpenAI-Compatible** | `openai_compatible` | Yes | Yes | Configured per profile in UI |

> **Tip:** Chat-only providers (Anthropic, Groq) pair seamlessly with Ollama, Gemini, OpenAI, or OpenRouter for embeddings.

---

## CLI Reference

Run workflows headlessly, launch the local FastAPI engine directly, or import legacy stores:

```bash
# Run a graph JSON file from the command line
uv run ragshell run path/to/graph.json --input "What is Ragshell?"

# Persist traces to a SQLite database
uv run ragshell run path/to/graph.json --input "your question" --db ./ragshell.db

# Explicitly approve privileged nodes (loaders, HTTP, code_node, custom api_base) for one run
uv run ragshell run path/to/graph.json --input "your question" --trust

# Start the loopback FastAPI engine server directly
uv run ragshell serve --port 8000 --host 127.0.0.1

# Preview and import a legacy SQLite/LanceDB store (resets trust approvals)
uv run ragshell migrate-legacy --legacy-db ./ragshell.db --legacy-lancedb ./.ragshell/lancedb
```

Event streams print to `stderr` and the final answer prints to `stdout`.

---

## Wrapping External Python Repos

`sdk-python/` ships a standalone, zero-dependency adapter SDK (`ragshell-sdk`, Python `>=3.9`, also bundled as `engine/assets/ragshell_sdk-0.1.0-py3-none-any.whl`) so you can expose existing Python pipelines as isolated Ragshell canvas nodes:

```python
from ragshell_sdk import PortSpec, node, serve_node


@node(
    id="custom_retriever",
    inputs=[PortSpec("query", "Query")],
    outputs=[PortSpec("context", "Context")],
)
def run_retriever(inputs, config, ctx):
    ctx.progress("Searching external index...")
    return {"context": [{"text": f"Match for {inputs['query']}"}]}


if __name__ == "__main__":
    serve_node(run_retriever)
```

Register the repo inside the desktop app via **Wrap Repo**. Workers run in a scrubbed child environment, stream NDJSON progress/tokens back into Trace, support concurrent cancellation, and require explicit user approval hashed over the launch command before spawning.

---

## Runtime Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `RAGSHELL_DATA_DIR` | OS `userData` dir | Override root directory for SQLite DB, LanceDB store, and logs |
| `RAGSHELL_LOG_DIR` | `<data_dir>/logs` | Directory for rotating secret-redacted engine logs (`5 MiB × 5`) |
| `RAGSHELL_STORE_TRACE_PAYLOADS` | `full` | Trace persistence verbosity (`full`, `redacted`, or `off`) |
| `RAGSHELL_RETENTION_DAYS` | unset (disabled) | Optional age-based automatic historical run pruning |
| `RAGSHELL_MAX_RUNS` | unset (disabled) | Optional count-based automatic historical run pruning |
| `RAGSHELL_ENABLE_DOCS` | unset (`0`) | Set to `1` to expose FastAPI `/docs`, `/redoc`, and `/openapi.json` |
| `RAGSHELL_EAGER_WARMUP` | unset (`0`) | Set to `1` to warm `langgraph`, `lancedb`, and `litellm` after boot |
| `RAGSHELL_QUERY_TRANSFORM_PROFILE` | unset | Optional default provider profile for `query_transform` (`auto` mode) |
| `RAGSHELL_QUERY_TRANSFORM_MODEL` | unset | Optional default chat model for `query_transform` (pair with profile above) |

### Local Data Paths & Legacy Migration

- **Windows:** `%APPDATA%\Ragshell\`
- **macOS:** `~/Library/Application Support/Ragshell/`
- **Linux:** `${XDG_CONFIG_HOME:-~/.config}/Ragshell/`

> **Legacy DB note:** Earlier development runs created `ragshell.db` inside the repository root. Ragshell non-destructively migrates it to the OS `userData` directory on startup (or explicitly via `ragshell migrate-legacy`). Once verified, you can archive or delete the repo-root `ragshell.db`.

---

## Repository Structure

```text
Ragshell/
├── apps/desktop/        # Sandboxed Electron 45 main process + React 18 / React Flow UI
├── engine/              # FastAPI server, dual executor, SQLite store, compare & security
│   └── assets/          # Bundled ragshell_sdk wheel for wrapped worker installation
├── nodes/               # 20 built-in core nodes (+ 3 deterministic CI stub nodes)
├── sdk-python/          # Standalone zero-dependency ragshell-sdk (>=3.9)
├── schemas/             # Exported JSON Schemas for graph definitions and node configs
├── scripts/             # Evaluation and utility scripts
├── tests/               # Python pytest + hypothesis test suite
├── docs/                # Release & packaging guide
├── SECURITY.md          # Vulnerability reporting and trust boundaries
├── PRIVACY.md           # Local storage paths, retention controls, and egress rules
└── CHANGELOG.md         # Release history
```

---

## Development & Testing

### Python Backend

```bash
uv sync --all-groups
uv run ruff check
uv run ruff format --check
uv run pytest --cov=engine --cov=nodes --cov-report=term-missing
```

### Desktop App (Electron + React Flow)

```bash
cd apps/desktop
npm ci
npm test
npm run build
npm run build:electron
```

CI (`.github/workflows/ci.yml`) runs these exact checks on `ubuntu-latest` and `windows-latest`, along with `pip-audit` and `npm audit --audit-level=high`.

---

## Documentation

- [Security Policy & Trust Boundaries](SECURITY.md)
- [Privacy & Local Data Handling](PRIVACY.md)
- [Release & Packaging Guide](docs/RELEASE.md)
- [Changelog](CHANGELOG.md)

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Copyright 2026 Sachin Rawal.
