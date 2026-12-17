---
title: "Roadmap"
order: 9
type: "Roadmap"
status: "In discussion"
phase: ["0", "1", "2", "3", "4", "5"]
notion_id: "405b9154-df74-8178-8e36-f89162192c89"
notion_url: "https://app.notion.com/p/Roadmap-405b9154df7481788e36f89162192c89"
summary: "Phases 0 to 5 with deliverables and done-when criteria."
---

# Roadmap

> **Summary**: Phases 0 to 5 with deliverables and done-when criteria.

```mermaid
flowchart LR
  P0["0<br/>Specs and CLI"] --> P1["1<br/>Canvas and first flow"] --> P2["2<br/>Ingestion and workers"] --> P3["3<br/>Inspector and retrieval"] --> P4["4<br/>Compare, code node, SDK"] --> P5["5<br/>Export, registry, installers"]
```

| Phase | Deliverable | Done when |
| --- | --- | --- |
| 0 | Node manifest spec, graph JSON schema, Node Service Protocol spec, compile layer (canvas graph to LangGraph) and a CLI that compiles and runs a graph | Hand-written graph JSON runs from the CLI |
| 1 | FastAPI engine with core nodes; Electron and React Flow canvas; LiteLLM LLM and embedder nodes, provider profiles, model discovery | Drag, wire, and run Query to Embed to Vector store to Retriever to Prompt to LLM to Output over local data |
| 2 | Ingestion graph, folder and PDF loaders, chunker variants, embedding fingerprint check, stale-index handling, save and open workflows, worker manager with `uv` venvs | Ingest a PDF folder, query it, and get a clear error on a model mismatch |
| 3 | Run inspector (per-node inputs and outputs, chunks with scores, latency, tokens); retrieval nodes (hybrid, MMR, reranker, query transforms); first templates | See why an answer was bad and swap in a better technique |
| 4 | Compare mode, Code node, Python adapter SDK, wrap-my-repo flow, HTTP node mapping, router and loop nodes (LangGraph conditional edges and cycles) | Wrap one of your own RAG repos and compare two configs side by side |
| 5 | Export as FastAPI or Docker service, community node registry, secrets polish, installers | Ship a graph as a standalone service and install the app on a clean machine |


## Differentiators

* The run inspector (phase 3), because existing builders make RAG debugging hard.
* Compare mode (phase 4).
* Export as service (phase 5).

## Start now

Phase 0 and phase 1 are ready to begin once the open items in Decision log are confirmed.
