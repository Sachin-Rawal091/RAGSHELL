<div align="center">

# Ragshell

**Build, debug, and benchmark RAG pipelines locally.**

A visual desktop studio for designing Retrieval-Augmented Generation workflows, inspecting every step in real time, and comparing pipelines side-by-side—on your own machine.

[![CI](https://github.com/Sachin-Rawal091/RAGSHELL/actions/workflows/ci.yml/badge.svg)](https://github.com/Sachin-Rawal091/RAGSHELL/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
![Version](https://img.shields.io/badge/version-0.1.0-informational)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)

[Features](#features) · [Quick Start](#quick-start) · [Templates](#prebuilt-templates) · [Providers](#supported-providers) · [SDK](#wrap-your-own-python-code) · [Development](#development)

</div>

---

Ragshell combines a **desktop visual builder** (Electron + React Flow) with a **local Python execution engine** (FastAPI + SQLite + LanceDB + LiteLLM). Everything runs on loopback (`127.0.0.1`) with no cloud account, no telemetry, and full visibility into retrieved chunks, prompts, timings, token usage, and cost.

> **Early Release (`v0.1.0`):** Windows 10/11 (x64) is the primary live-tested runtime. CI tests and builds run on Windows and Ubuntu; packaged installers for macOS and Linux are planned before GA (see [docs/RELEASE.md](docs/RELEASE.md)).

## Features

| | |
| --- | --- |
| **Visual Dual-Canvas Builder**<br/>Separate **Query** and **Ingestion** canvases with typed port validation, auto-arrange, cut/delete edge controls, undo/redo, and save guards. | **Live Trace & Smart Caching**<br/>Watch tokens and node statuses stream in real time, inspect every input/output, re-run from any node, or bypass cache for fresh results. |
| **Hybrid Retrieval & Reranking**<br/>Combine dense vector search, BM25 full-text search (RRF), MMR diversity, reranking, and query transforms—with embedding mismatch protection. | **A/B Workflow Compare**<br/>Benchmark two pipelines on the same test suite and corpus snapshot with statistical confidence intervals, blind LLM-judge scoring, and latency/cost tie-breaks. |
| **Local + Cloud Models**<br/>Mix local **Ollama** models with **Gemini**, **OpenAI**, **Anthropic**, **Groq**, **OpenRouter**, or any OpenAI-compatible endpoint. | **Local-First Security**<br/>API keys stay in your OS keychain (or optional `.env`), never in workflow files. Privileged nodes, local paths, and wrapped repos require explicit approval. |

## Quick Start

**Prerequisites:** [Python 3.11+](https://www.python.org/) · [`uv`](https://docs.astral.sh/uv/) · [Node.js 22+](https://nodejs.org/) · *(Optional)* [Ollama](https://ollama.com/)

```bash
# 1. Clone and install backend dependencies
git clone https://github.com/Sachin-Rawal091/RAGSHELL.git
cd RAGSHELL
uv sync --all-groups

# 2. Build and launch the desktop app
cd apps/desktop
npm install
npm run build
npm run build:electron
npm start
```

The desktop app automatically starts the local Python engine on a loopback port.

**Connect a model provider:**
- **Desktop UI (recommended):** Open **Settings → Providers** and enter an API key (stored encrypted in your OS keychain) or click **Import .env**.
- **Local with Ollama:** Pull an embedding and chat model, then run out of the box:
  ```bash
  ollama pull nomic-embed-text
  ollama pull llama3.1:8b
  ```

## Prebuilt Templates

Start immediately with 5 ready-to-run pipelines:

| Template | Mode | What it does |
| --- | --- | --- |
| `ingestion` | Ingestion | Loads local files → chunks → embeds → writes vectors + FTS index to LanceDB |
| `naive_rag` | Query | Baseline vector retrieval → prompt formatting → LLM response |
| `hybrid_rerank` | Query | Vector + BM25 search fused with RRF and reranked |
| `hyde_rag` | Query | Dual-branch HyDE expansion fused with the original query |
| `agentic_rag` | Query | Query transform + bounded retry loop when context is weak |

## Supported Providers

| Provider | Chat | Embeddings | Env Variable |
| --- | :---: | :---: | --- |
| **Ollama (Local)** | Yes | Yes | `OLLAMA_API_BASE` *(optional)* |
| **Google Gemini** | Yes | Yes | `GEMINI_API_KEY` *(alt: `GOOGLE_API_KEY`)* |
| **OpenAI** | Yes | Yes | `OPENAI_API_KEY` |
| **Anthropic** | Yes | — | `ANTHROPIC_API_KEY` |
| **Groq** | Yes | — | `GROQ_API_KEY` |
| **OpenRouter** | Yes | Yes | `OPENROUTER_API_KEY` |
| **OpenAI-Compatible** | Yes | Yes | Configured per profile in Settings |

## Wrap Your Own Python Code

Turn any Python pipeline into an isolated Ragshell canvas node using the zero-dependency `ragshell-sdk` (`>=3.9`, located in [`sdk-python/`](sdk-python/)):

```python
from ragshell_sdk import PortSpec, node, serve_node


@node(
    id="custom_retriever",
    inputs=[PortSpec("query", "Query")],
    outputs=[PortSpec("context", "Context")],
)
def run_retriever(inputs, config, ctx):
    ctx.progress("Searching external index...")
    return {"context": [{"text": f"Result for {inputs['query']}"}]}


if __name__ == "__main__":
    serve_node(run_retriever)
```

Register your repo from **Wrap Repo** in the desktop app. Workers run in a scrubbed environment, stream progress and tokens live, support cancellation, and require explicit command approval before launching.

## CLI Usage

```bash
# Run a saved workflow JSON headlessly
uv run ragshell run path/to/graph.json --input "What is Ragshell?"

# Approve privileged nodes (loaders, HTTP, code, custom endpoints) for this single run
uv run ragshell run path/to/graph.json --input "your question" --trust

# Start the local FastAPI engine directly
uv run ragshell serve --port 8000 --host 127.0.0.1

# Preview and import a legacy SQLite / LanceDB store (resets trust approvals)
uv run ragshell migrate-legacy --legacy-db ./ragshell.db --legacy-lancedb ./.ragshell/lancedb
```

<details>
<summary><strong>Architecture & Built-in Nodes (20)</strong></summary>

```mermaid
flowchart LR
    UI["Desktop App<br/>Electron · React Flow · ECharts"]
    API["Local FastAPI Engine<br/>127.0.0.1 · Auth & Trust Gate"]
    EXEC["Execution Engine<br/>DAG + Loop/Router Scheduler"]
    STORE["Local Storage<br/>SQLite Traces + LanceDB"]
    LLM["Providers<br/>Ollama · Gemini · OpenAI · Anthropic · Groq"]
    SDK["Wrapped Workers<br/>ragshell-sdk"]

    UI <-->|"HTTP / WS"| API
    API --> EXEC
    EXEC --> STORE
    EXEC --> LLM
    EXEC --> SDK
```

| Category | Nodes |
| --- | --- |
| **I/O** | `query_input`, `output` |
| **Loaders** | `folder_loader`, `file_loader` |
| **Chunkers** | `recursive_chunker`, `token_chunker` |
| **Models** | `litellm_embedder`, `litellm_llm` |
| **Retrieval & Ranking** | `lancedb_store`, `vector_retriever`, `bm25_retriever`, `hybrid_retriever`, `mmr_retriever`, `reranker`, `query_transform` |
| **Prompting & Flow** | `prompt_template`, `router_node`, `loop_node` |
| **Extensibility** | `http_node`, `code_node` |

</details>

<details>
<summary><strong>Configuration & Local Data Paths</strong></summary>

| Variable | Default | Purpose |
| --- | --- | --- |
| `RAGSHELL_DATA_DIR` | OS `userData` | Root folder for SQLite DB, LanceDB store, and logs |
| `RAGSHELL_LOG_DIR` | `<data_dir>/logs` | Rotating, secret-redacted engine logs (`5 MiB × 5`) |
| `RAGSHELL_STORE_TRACE_PAYLOADS` | `full` | Trace verbosity: `full`, `redacted`, or `off` |
| `RAGSHELL_RETENTION_DAYS` | disabled | Automatic age-based run cleanup |
| `RAGSHELL_MAX_RUNS` | disabled | Automatic count-based run cleanup |
| `RAGSHELL_ENABLE_DOCS` | `0` | Set to `1` to enable `/docs`, `/redoc`, `/openapi.json` |
| `RAGSHELL_EAGER_WARMUP` | `0` | Set to `1` to pre-warm runtime libraries after startup |

Default data locations:
- **Windows:** `%APPDATA%\Ragshell\`
- **macOS:** `~/Library/Application Support/Ragshell/`
- **Linux:** `${XDG_CONFIG_HOME:-~/.config}/Ragshell/`

</details>

## Development

```bash
# Python checks (engine, nodes, SDK, tests)
uv run ruff check
uv run ruff format --check
uv run pytest

# Desktop checks (renderer + Electron main)
cd apps/desktop
npm test
npm run build
npm run build:electron
```

CI runs on both `ubuntu-latest` and `windows-latest` with `pip-audit` and `npm audit`.

## Documentation

- [Security Policy](SECURITY.md) — reporting vulnerabilities and trust boundaries
- [Privacy Policy](PRIVACY.md) — local storage paths and egress rules
- [Release Guide](docs/RELEASE.md) — packaging and signing roadmap
- [Changelog](CHANGELOG.md) — release history

## License

Licensed under the [Apache License 2.0](LICENSE). Copyright 2026 Sachin Rawal.
