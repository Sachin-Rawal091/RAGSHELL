---
title: "Decision log"
order: 10
type: "Decision"
status: "In discussion"
phase: []
notion_id: "405b9154-df74-81b7-b4b8-e8bd848745e4"
notion_url: "https://app.notion.com/p/Decision-log-405b9154df7481b7b4b8e8bd848745e4"
summary: "Every decision so far, why, and whether it is confirmed or still proposed."
---

# Decision log

> **Summary**: Every decision so far, why, and whether it is confirmed or still proposed.

> [!NOTE]
> ℹ️ **Confirmed** means you said so directly. **Proposed** means recommended but not yet confirmed. Layout details are in [UI and UX](https://app.notion.com/p/407b9154df74811db206e49171590b86).

| # | Decision | Why | Status |
| --- | --- | --- | --- |
| D1 | Open source (Apache-2.0 or MIT) | Chosen audience and distribution model | Confirmed (license pick open) |
| D2 | Local-first by default (Ollama plus embedded vector store) | Works without Docker or API keys | Confirmed |
| D3 | Electron shell | TS and React skills, fastest for a solo developer | Confirmed |
| D4 | Python orchestrator | Components are LangChain and Python libraries; no re-serialization between nodes; matches export-to-FastAPI | Confirmed |
| D5 | **LangGraph from the start.** The canvas graph compiles into a `StateGraph` behind an `Executor` interface; our node wrapper records per-node inputs and outputs. Replaces the earlier proposal of an own asyncio executor first | Your decision. Gives streaming, parallel steps, cancellation, and a path to loops, agents, and human-in-the-loop without writing an executor. Details in [Untitled](https://app.notion.com/p/405b9154df74818b84e5e3a319f23849) | Confirmed |
| D6 | Wrapped repos run as isolated workers (own `uv` venv, local HTTP port) | Avoids dependency conflicts, one execution model | Confirmed |
| D7 | HTTP and services first for external pieces | Most LLMs, vector DBs, and rerankers already expose services | Confirmed |
| D8 | Node contract independent of LangChain and LangGraph | No library lock-in | Confirmed |
| D9 | LiteLLM as the LLM and API-embedding provider layer | One adapter instead of one per provider | Confirmed |
| D10 | Embedding fingerprint check and stale-index handling | Prevents silent wrong results when parts are swapped | Confirmed |
| D11 | Fully user-customizable RAG (providers, retrieval techniques, templates, code nodes) | Core product requirement | Confirmed |
| D12 | Run view is docked, a second state of the same window; Back to builder restores the selected node and config panel | Users run, tweak a weak node, and re-run without losing their place | Confirmed |
| D13 | Right panel is the answer view (Answer, Sources, Trace, Compare). The thumbnail is `flow (this run)`, a read-only snapshot marked stale if the canvas is edited. Consequence: each run record stores a graph snapshot | The thumbnail must match the trace being read | Confirmed |
| D14 | Documents added through a Folder or File node, with a Data panel as a shortcut; a stale badge on a vector store can trigger ingestion | Ingestion stays visible in the graph and exports with the workflow; state lives in one place | Confirmed |
| D15 | Defer Langfuse and Instructor. Own SQLite run store covers tracing; LangChain structured output covers typed LLM results. Pydantic AI and LlamaIndex not adopted; Transformers only as the optional sentence-transformers extra | Avoids extra dependencies and overlap with LangGraph and LangChain; revisit Langfuse after the Trace tab ships | Proposed (see [Untitled](https://app.notion.com/p/409b9154df74812cace2ed74f5435ebc)) |
| D16 | Multimodal (image, audio, video) is user-defined: users pick their own embedder, store and retriever. The app fixes only port types, the vector store interface, the chunk contract and the fingerprint check; pipelines ship as templates | Extends D11 to media; keeps the app a set of components, not a fixed pipeline | Confirmed (details in [Untitled](https://app.notion.com/p/409b9154df74819fba96fb4416541d4a) and [Untitled](https://app.notion.com/p/409b9154df74818bb1b8ef7937cba825)) |
| D17 | Engine module layout: flat modules under `engine/` (`contracts.py`, `events.py`, `graph.py`, `manifest.py`, `registry.py`, `validation.py`, `store.py`, `wrapper.py`, `executor.py`, `cli.py`) | Keeps import boundaries simple and avoids circular dependencies while enforcing the single-module LangGraph isolation | Proposed |
| D18 | Three screens: **Home** (saved workflows with search, template gallery with Blank first, Settings, Wrap Repo), **Builder**, **Chat**. ASSUMPTION: if confirmed, this amends D12, because the run view is no longer a docked second state of the same window; Chat becomes its own screen, and Open in builder restores the selected node and the run | Separates picking, wiring and asking into distinct jobs; gives the canvas the full window | Proposed |
| D19 | Builder is canvas-first: the component palette and the right panel both collapse to icon strips (with shortcuts). Clicking a node opens its Config; clicking Run folds the palette and opens the panel on Trace | A 10+ node graph needs the whole window; the strips keep the panels discoverable | Proposed |
| D20 | Trace is shown in the Builder as a canvas overlay (state color, ms, parallel branches kept as in the graph) plus a run-overview list in the right panel. Rows appear as run events arrive, expand to inputs and outputs, a failed node is auto-selected, and LLM tokens stream inside its row. One shared Trace component is reused in the Chat inspector. ASSUMPTION: if confirmed, this amends D13 (Trace tab location) | Debugging happens next to editing; a flat strip hides parallel branches; reuses `NODE_RUN` fields (`duration_ms`, `cache_hit`) and the run events from AGENT.md rule 12 | Proposed |
| D21 | Node config forms rendered from JSON Schema are grouped into collapsible sections. Default grouping without schema changes: required fields in Basics, all other fields in Advanced; a per-field hint can be added later. Open or closed state is remembered per node type | Keeps config panels short; stays within hard rule 10 (one form renderer, no per-node components) | Proposed |
| D22 | During a run, config fields are locked; a node selected mid-run shows its Config with a Run in progress chip back to Trace, and any edit after a run marks the shown trace stale (same rule as the D13 thumbnail) | Prevents losing typed input to a panel switch and keeps the trace matching the graph that produced it | Proposed |


## Open items to close

* Pick the license: Apache-2.0 (patent grant) or MIT (simplest).
* Pick a project name and repo name.
* Give the go-ahead to start phase 0 and 1.
