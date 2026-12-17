---
title: "Architecture"
order: 2
type: "Architecture"
status: "In discussion"
phase: []
notion_id: "405b9154-df74-8138-83ad-c91417a2696c"
notion_url: "https://app.notion.com/p/Architecture-405b9154df74813883adc91417a2696c"
summary: "Layers, components, and how a run flows through the system."
---

# Architecture

> **Summary**: Layers, components, and how a run flows through the system.

> [!NOTE]
> 🏗️ How the pieces fit: Electron shell, Python engine, and local or external services. Start with [Overview](https://app.notion.com/p/405b9154df7481b2abf9e07ab975e89c) for goals and terms. Items marked *proposed* are design intent, not yet built or confirmed in [Decision log](https://app.notion.com/p/405b9154df7481b7b4b8e8bd848745e4).


## Design goals

| Goal | How the architecture serves it |
| --- | --- |
| Local-first | Engine and defaults run on the user's machine; Ollama and LanceDB need no server |
| Fully customizable | Every component is a node with typed ports; providers are config, not code |
| Debuggable | Executor stores every node's inputs, outputs, and timing |
| Isolated wrapping | Wrapped repos run as separate processes in their own venvs |
| Small installer | Engine environment is bootstrapped on first run, heavy extras are optional |


## System overview

Three layers: the Electron shell, the Python engine, and local or external services.


```mermaid
flowchart TB
  subgraph EL["Electron app"]
    R["Renderer<br/>React Flow canvas, forms, run inspector"]
    M["Main process<br/>spawns engine, keychain secrets"]
  end
  subgraph PY["Python engine (FastAPI)"]
    REG["Node registry<br/>Pydantic config, JSON Schema"]
    EXE["Executor<br/>LangGraph, streaming, cancel"]
    BIN["Built-in nodes<br/>LangChain inside, own port types"]
    STORE["Run store<br/>SQLite, per-node I/O cache"]
  end
  subgraph EXT["Local and external"]
    OLL["Ollama<br/>local LLM, embeddings"]
    VEC["Vector store<br/>LanceDB, in-process"]
    SVC["Services and wrapped repos<br/>HTTP protocol, own venv"]
  end
  R -- "HTTP + WebSocket" --> PY
  M -- "spawns + monitors" --> PY
  PY --> OLL
  PY --> VEC
  PY --> SVC
```


## Responsibilities

| Component | Owns | Does not own |
| --- | --- | --- |
| Renderer | Canvas, node config forms, run inspector | Running anything |
| Electron main | Starting and monitoring the engine, OS keychain secrets | Graph logic |
| Node registry | Node manifests, Pydantic config models, JSON Schema export | Execution |
| Executor | Ordering, parallelism, streaming events, cancellation, caching | Node internals |
| Built-in nodes | RAG components (loaders, chunkers, embedders, retrievers, LLMs) | Orchestration |
| Run store | Saved workflows, runs, per-node inputs and outputs | Business logic |
| Worker manager | Spawning isolated Python repos as services | Importing their code |

Node and port definitions: [Node contract and protocol](https://app.notion.com/p/405b9154df74814199cde53e6c41196b). Executor internals: [Execution engine](https://app.notion.com/p/405b9154df74818b84e5e3a319f23849).


## Process model and startup


```mermaid
sequenceDiagram
  participant U as User
  participant M as Electron main
  participant B as uv bootstrap
  participant E as Python engine
  participant R as Renderer
  U->>M: Launch app
  M->>B: Environment present and matches lockfile?
  alt first run or lockfile changed
    B-->>M: Install pinned environment (progress screen)
  end
  M->>E: Spawn on 127.0.0.1, random port, per-launch token
  loop until healthy
    M->>E: GET /health
  end
  E-->>M: Healthy, node registry loaded
  M->>R: Open window with engine URL and token
  R->>E: GET /nodes, GET /workflows
```


## Run flow


```mermaid
sequenceDiagram
  participant UI as Renderer
  participant E as Engine API
  participant X as Executor
  participant N as Nodes
  participant S as Run store
  UI->>E: POST /runs (graph JSON, inputs)
  E->>X: validate graph, compile to LangGraph
  loop each step
    X->>N: run ready nodes (parallel branches together)
    N-->>X: outputs (streamed)
    X->>S: save node inputs, outputs, timing
    X-->>UI: WebSocket events (progress, token, output)
  end
  X-->>UI: run finished
```


## Engine API (proposed)

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Liveness and version |
| `GET /nodes` | Node manifests and config JSON Schema, used to build the palette and forms |
| `GET /workflows`, `PUT /workflows/{id}` | List, save, and open graphs |
| `POST /runs` | Start a run from a graph and inputs |
| `GET /runs/{id}` | Run status and stored per-node results |
| `POST /runs/{id}/cancel` | Cancel a running graph |
| `WS /runs/{id}/events` | Stream run events to the UI |
| `GET /providers/{id}/models` | Discover models for a provider profile |
| `POST /providers/test` | Check that a provider profile connects |


## Run events (proposed)

| Event | Payload | Used by |
| --- | --- | --- |
| `started` | node id, time | Canvas highlight |
| `progress` | node id, message or percent | Progress bars |
| `token` | node id, text chunk | Streaming answer view |
| `output` | node id, port, value preview | Inspector |
| `error` | node id, message, detail | Error panel |
| `finished` | node id, duration, cache hit flag | Timing and cache display |


## Data model (proposed)

SQLite holds workflows, runs, and per-node results. Secrets are never stored here; profiles keep only a reference to the OS keychain entry.


```mermaid
erDiagram
  WORKFLOW ||--o{ RUN : has
  RUN ||--o{ NODE_RUN : contains
  WORKFLOW ||--o{ INDEX : builds
  WORKFLOW {
    text id PK
    text name
    json graph
    text mode
    datetime updated_at
  }
  RUN {
    text id PK
    text workflow_id FK
    text status
    datetime started_at
    datetime finished_at
    json graph_snapshot
  }
  NODE_RUN {
    text id PK
    text run_id FK
    text node_id
    text cache_key
    json inputs
    json outputs
    int duration_ms
    text error
  }
  INDEX {
    text id PK
    text workflow_id FK
    text embedder_model
    int dimension
    text chunker_hash
    text status
  }
  PROVIDER_PROFILE {
    text id PK
    text provider
    text base_url
    text secret_ref
  }
```

The `INDEX` table holds the embedding fingerprint used by the mismatch check described in [Customization and providers](https://app.notion.com/p/405b9154df7481249d96cc1ea0b722ac).


## Security model (proposed)

* The engine binds to `127.0.0.1` on a random port and requires a per-launch token passed by Electron main.
* API keys live in the OS keychain through Electron `safeStorage`; the database stores only references.
* Workers also bind to the loopback address only and are started by the engine, not exposed to the network.
* Code nodes and wrapped repos run in separate processes with timeouts. This isolates dependencies and crashes; it is **not** a full security sandbox, so users should only run code they trust.

## Errors and logging

* Node errors are captured per node and shown in the inspector; one failed node does not crash the engine.
* Workers are health-checked and restarted on failure, and their logs are kept per worker.
* The engine writes structured logs to the app data folder for bug reports.

## Packaging

* The app installer stays small. On first launch a setup screen bootstraps the engine environment with `uv` from a pinned lockfile.
* torch and sentence-transformers are optional extras. Default embeddings go through Ollama or ONNX.
* Each wrapped repo gets its own venv, so dependency conflicts never reach the engine.

## Repository layout (proposed)

The name is a working placeholder until the project name is decided.


```plain text
ragshell/
├─ apps/desktop/     Electron main process and React renderer
├─ engine/           FastAPI app, executor, node registry, run store
├─ nodes/            built-in nodes, one folder per category
├─ sdk-python/       adapter SDK for wrapped repos
├─ schemas/          graph and manifest JSON Schema, generated TS types
└─ docs/
```


## Related pages

* [Overview](https://app.notion.com/p/405b9154df7481b2abf9e07ab975e89c)
* [Node contract and protocol](https://app.notion.com/p/405b9154df74814199cde53e6c41196b)
* [Customization and providers](https://app.notion.com/p/405b9154df7481249d96cc1ea0b722ac)
* [Execution engine](https://app.notion.com/p/405b9154df74818b84e5e3a319f23849)
* [Roadmap](https://app.notion.com/p/405b9154df7481788e36f89162192c89)
* [Risks and open questions](https://app.notion.com/p/405b9154df74810e8d79d7f71954197a)
* [UI and UX](https://app.notion.com/p/407b9154df74811db206e49171590b86)
