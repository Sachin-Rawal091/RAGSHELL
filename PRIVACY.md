# Ragshell Privacy & Local Data Handling

Ragshell is designed to run **local-first** on your machine with no telemetry or cloud account required.

## What Is Stored Locally
All runtime state lives under your OS user-data directory (override with `RAGSHELL_DATA_DIR`):
- **Windows:** `%APPDATA%\Ragshell\`
- **macOS:** `~/Library/Application Support/Ragshell/`
- **Linux:** `${XDG_CONFIG_HOME:-~/.config}/Ragshell/`

Contents:
- **SQLite database (`ragshell.db`):** Workflows, run history, node traces, comparison results, and provider profile metadata (excluding API keys).
- **LanceDB vector store (`lancedb/`):** Indexed document chunks and embeddings for local retrieval.
- **Encrypted secrets (`provider-secrets.enc.json` + `.bak`):** Provider API keys encrypted via OS keychain (`Electron safeStorage`). On POSIX systems, secret files, SQLite files, and log files are restricted to owner-only (`0o600` / `0o700` dir).
- **Rotating logs (`logs/ragshell-engine.log`, `logs/electron-main.log`):** Secret-redacted engine and Electron Main diagnostics (`5 MiB × 5` rotation for engine logs).

> **Legacy Repository DB:** Earlier development runs created a `ragshell.db` inside the repository root. Automatic migration copies data non-destructively into the OS user-data directory and leaves the original file untouched. You may manually archive or delete the repo-root `ragshell.db` once verified.

## Retention & Trace Payload Controls
- `RAGSHELL_STORE_TRACE_PAYLOADS` (default: `full`): Controls whether full node inputs/outputs and retrieved chunks are persisted in SQLite (`full` | `redacted` | `off`).
- `RAGSHELL_RETENTION_DAYS` (default: unset): Optional automatic age-based pruning of historical runs.
- `RAGSHELL_MAX_RUNS` (default: unset): Optional count-based pruning of historical runs.
- You can also prune runs manually via Settings / `POST /runs/purge`.

## When Data Leaves Your Machine
Ragshell sends data over the network **only** when you explicitly configure or invoke:
1. **External LLM / Embedding Providers** (e.g., Gemini, OpenAI, Anthropic, Groq, OpenRouter) using your own API keys.
2. **External Comparison Judge Calls** — gated by an explicit Electron confirmation dialog (`confirmJudgeTransfer`) before sending workflow outputs to a remote judge model.
3. **HTTP Nodes & User-Approved External Python Workers** — HTTP nodes enforce DNS-pinned SSRF protection and byte caps; wrapped external workers require explicit user approval (`approveWorker`) before running code.
