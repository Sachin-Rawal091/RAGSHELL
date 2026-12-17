---
title: "Overview"
order: 1
type: "Overview"
status: "In discussion"
phase: []
notion_id: "405b9154-df74-81b2-abf9-e07ab975e89c"
notion_url: "https://app.notion.com/p/Overview-405b9154df7481b2abf9e07ab975e89c"
summary: "What we are building, principles, stack, and where each decision lives."
---

# Overview

> **Summary**: What we are building, principles, stack, and where each decision lives.

> [!NOTE]
> 🎯 An open-source, local-first Electron desktop app: an n8n-style visual builder where you drag RAG components onto a canvas, wire them together, and run them. Every part (LLM, embedder, retriever technique, reranker, chunker) is swappable, and existing RAG projects can be wrapped as nodes.


## Vision

Building a RAG system today means writing glue code, and changing one part (the embedder, the retriever, the LLM) means rewriting and re-testing that glue. This app makes each part a node on a canvas. You choose the parts, wire them, run them, see what every step produced, and swap anything without touching code.
**Target users (proposed):** developers and students who want to experiment with RAG, and builders who already have RAG code and want a visual shell around it.


## Principles

* **Open source.** Apache-2.0 or MIT (final pick open, see [Decision log](https://app.notion.com/p/405b9154df7481b7b4b8e8bd848745e4)).
* **Local-first.** Works out of the box with Ollama and an embedded vector store. No Docker, no API keys required.
* **Fully user-customizable.** Every component is a node; every provider and technique is a choice.
* **Debuggable.** Per-node inspector, cached node outputs, and compare mode.
* **Own the contract, not the library.** Nodes use our own port types. LangChain and other libraries stay inside nodes.

## What a user does


```mermaid
flowchart LR
  A[Pick a template or blank canvas] --> B[Choose providers and models]
  B --> C[Wire nodes]
  C --> D[Ingest documents]
  D --> E[Ask questions]
  E --> F[Inspect each step]
  F --> G{Good enough?}
  G -- no --> H[Swap a component or compare configs]
  H --> E
  G -- yes --> I[Export as a service]
```


## Core concepts

| Term | Meaning |
| --- | --- |
| Node | One component on the canvas (loader, chunker, embedder, retriever, LLM, prompt, and so on) |
| Port | A typed input or output on a node (`Query`, `Documents`, `Chunks`, `Embeddings`, `Context`, `Messages`, `Answer`) |
| Graph | Nodes and the edges between ports, saved as JSON |
| Ingestion graph | Loads, splits, embeds, and stores documents. Runs once or on change |
| Query graph | Answers one question per run: retrieve, prompt, generate |
| Provider profile | A saved connection to an LLM or embedding provider (endpoint plus key in the OS keychain) |
| Worker | A separate process that runs a wrapped repo or service behind the Node Service Protocol |
| Template | A ready-made graph, such as Naive RAG or Hybrid plus rerank |
| Run | One execution of a graph, with every node's inputs, outputs, and timing stored |
| Inspector | The view that shows what each node received and produced in a run |


## Two graph modes


```mermaid
flowchart LR
  subgraph ING["Ingestion graph (once or on change)"]
    F[Folder or file source] --> LD[Loader] --> CH[Chunker] --> EM[Embedder] --> VS[(Vector store)]
  end
  subgraph QRY["Query graph (per question)"]
    Q[Query input] --> RET[Retriever] --> P[Prompt] --> L[LLM] --> O[Output and sources]
  end
  VS --> RET
```


## Stack at a glance

| Layer | Choice |
| --- | --- |
| Desktop shell | Electron |
| Canvas and UI | React, React Flow, forms generated from JSON Schema |
| Engine | Python, FastAPI, LangGraph executor (canvas graph compiled to a StateGraph) |
| Component libraries | LangChain (and others) inside built-in nodes |
| Provider layer | LiteLLM, provider profiles, model discovery (proposed) |
| Local defaults | Ollama, LanceDB (embedded) |
| Persistence | SQLite (workflows, runs, node cache) |
| Wrapped repos and services | Node Service Protocol over local HTTP, one `uv` venv per repo |

Screens and layout: [UI and UX](https://app.notion.com/p/407b9154df74811db206e49171590b86). Details: [Architecture](https://app.notion.com/p/405b9154df74813883adc91417a2696c).


## What each phase gives the user

| Phase | User-visible result | Details |
| --- | --- | --- |
| 0 | Run a hand-written graph from the CLI | [Untitled](https://app.notion.com/p/405b9154df7481788e36f89162192c89) |
| 1 | Drag, wire, and run a first Q&A flow on local data | [Untitled](https://app.notion.com/p/405b9154df7481788e36f89162192c89) |
| 2 | Ingest folders and PDFs; clear errors when models mismatch | [Untitled](https://app.notion.com/p/405b9154df7481249d96cc1ea0b722ac) |
| 3 | See every step of a run; hybrid, MMR, reranker, query transforms; templates | [Untitled](https://app.notion.com/p/405b9154df74818b84e5e3a319f23849) |
| 4 | Compare two configs; code nodes; wrap your own repo | [Untitled](https://app.notion.com/p/405b9154df74814199cde53e6c41196b) |
| 5 | Export a graph as a service; community nodes; installers | [Untitled](https://app.notion.com/p/405b9154df7481788e36f89162192c89) |


## Non-goals

* A general automation tool like n8n. No triggers, webhooks, loops, or branching at the canvas level until core RAG flows work.
* A hosted SaaS or multi-user collaboration product.
* Model training or fine-tuning.

## Success criteria (proposed targets)

* A new user runs a first Q&A flow within about 10 minutes of installing.
* Wrapping an existing Python RAG function takes about 10 lines.
* Swapping the embedder produces a clear mismatch error, not silent wrong answers.
* Any graph can be exported and run as a standalone service.

## Where things live

| Need | Page |
| --- | --- |
| How the pieces fit | [Untitled](https://app.notion.com/p/405b9154df74813883adc91417a2696c) |
| Node and protocol definitions | [Untitled](https://app.notion.com/p/405b9154df74814199cde53e6c41196b) |
| User choice of LLM, embedder, retrieval | [Untitled](https://app.notion.com/p/405b9154df7481249d96cc1ea0b722ac) |
| How graphs run | [Untitled](https://app.notion.com/p/405b9154df74818b84e5e3a319f23849) |
| What to build and in what order | [Untitled](https://app.notion.com/p/405b9154df7481788e36f89162192c89) |
| What is decided and what is not | [Untitled](https://app.notion.com/p/405b9154df7481b7b4b8e8bd848745e4) |
| What could go wrong, open questions | [Untitled](https://app.notion.com/p/405b9154df74810e8d79d7f71954197a) |


## Status

Planning is complete enough to start. **Next step:** phase 0 (specs and CLI executor) and phase 1 (canvas plus first end-to-end flow), pending go-ahead and the open items in [Decision log](https://app.notion.com/p/405b9154df7481b7b4b8e8bd848745e4).
