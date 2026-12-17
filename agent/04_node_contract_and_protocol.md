---
title: "Node contract and protocol"
order: 4
type: "Spec"
status: "In discussion"
phase: ["0", "4"]
notion_id: "405b9154-df74-8141-99cd-e53e6c41196b"
notion_url: "https://app.notion.com/p/Node-contract-and-protocol-405b9154df74814199cde53e6c41196b"
summary: "Node manifest, port types, and the Node Service Protocol for wrapped repos and services."
---

# Node contract and protocol

> **Summary**: Node manifest, port types, and the Node Service Protocol for wrapped repos and services.

## Node contract

A node is a manifest plus a run function. The manifest declares ports and a config model. The config model is a Pydantic class whose JSON Schema drives the UI form and validates at run time.

| Field | Meaning |
| --- | --- |
| `id` | Unique node type id |
| `category` | Loader, chunker, embedder, store, retriever, LLM, prompt, IO, wrapper |
| `inputs`, `outputs` | Named, typed ports |
| `config` | Pydantic model, exported as JSON Schema |
| `capabilities` | Tags such as streaming, json-mode, tool-calling |


## Port types

Keep the set small so wiring stays obvious.

| Type | Carries |
| --- | --- |
| `Query` | User question text |
| `Documents` | Loaded source documents |
| `Chunks` | Split text with metadata |
| `Embeddings` | Vectors plus model fingerprint |
| `Context` | Selected chunks ready for a prompt |
| `Messages` | Chat message list |
| `Answer` | Final text plus sources |

> [!NOTE]
> 📌 LangChain objects (`Document`, `BaseMessage`, runnables) stay **inside** nodes. Ports use our own types, so the app is not locked to one library.


## Node Service Protocol

Used for wrapped Python repos and any external service. Each runs as its own process on a local port.

| Endpoint | Purpose |
| --- | --- |
| `GET /manifest` | Ports and config JSON Schema |
| `POST /run` | Takes inputs and config, streams events |
| `POST /cancel` | Stops a running call |
| `GET /health` | Liveness check |
| Streamed event types on `/run`: `progress`, `token`, `output`, `error`. |  |


```mermaid
flowchart LR
  EX[Executor] -- "POST /run (NDJSON or SSE)" --> W[Worker process]
  W --> P["Wrapped repo or service<br/>own uv venv"]
  W -. "progress, token, output, error" .-> EX
```


## Python adapter SDK (sketch)

A small package exposes a repo function as a node in about ten lines. This is illustrative; the final API is decided in phase 4.


```python
from ragshell import node

@node(id="my_retriever", category="retriever",
      inputs={"query": "Query"}, outputs={"chunks": "Chunks"})
def run(query, config):
    ...
```


## Ways to wrap existing work

| Effort | Method | Use when |
| --- | --- | --- |
| Lowest | HTTP node with request and response mapping | The project already exposes an API |
| Low | Custom code node (in-app Python editor) | A small custom step |
| Medium | Adapter SDK in a repo, run as a worker | A Python repo with its own dependencies |
| Highest | Plugin package with manifest | Sharing a node with the community |
