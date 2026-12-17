---
title: "Execution engine"
order: 6
type: "Spec"
status: "In discussion"
phase: ["0", "1", "3"]
notion_id: "405b9154-df74-818b-84e5-e3a319f23849"
notion_url: "https://app.notion.com/p/Execution-engine-405b9154df74818b84e5e3a319f23849"
summary: "How graphs run: asyncio DAG executor, caching, events, and where LangGraph fits."
---

# Execution engine

> **Summary**: How graphs run: asyncio DAG executor, caching, events, and where LangGraph fits.

> [!NOTE]
> ⚙️ **Decision D5 (confirmed): LangGraph from the start.** The canvas graph compiles into a LangGraph `StateGraph` at run time. This replaces the earlier proposal of an own asyncio executor first. See [Decision log](https://app.notion.com/p/405b9154df7481b7b4b8e8bd848745e4).


## Design

* The canvas graph JSON is validated, compiled into a `StateGraph`, and run. Compilation happens per run from the saved JSON.
* The compile layer lives in one module behind an `Executor` interface, so LangGraph version changes touch one place.
* Our node contract stays independent of LangChain and LangGraph (D8). A wrapper adapts each node to a LangGraph node function.

```mermaid
flowchart LR
  G["Canvas graph JSON"] --> V["Validate<br/>ports, types, DAG only at first"]
  V --> C["Compile<br/>StateGraph, one state key per output port"]
  C --> R["Run<br/>stream events, cancel"]
  R --> W["Node wrapper<br/>records inputs, outputs, timing"]
  W --> S[("NODE_RUN in SQLite")]
```


## How the canvas maps to LangGraph

| Canvas concept | LangGraph |
| --- | --- |
| Node | A graph node whose function is our wrapper around the node's `run(inputs, config, ctx)` |
| Edge (output port to input port) | A state key per output port (`<node_id>__<port>`). A node reads the keys its input ports connect to and writes its own output keys |
| Fan-out and fan-in | Parallel branches in the same step. Every key has exactly one writer, so no reducers are needed |
| Query input node | Graph entry. The ingestion graph is a separate compiled graph |
| Output node | Graph end |
| Wrapped repo or service node | A wrapper that calls the worker over HTTP and forwards cancel to `POST /cancel` |
| Router and loop nodes (later) | Conditional edges and cycles, for agentic RAG |

The state schema is generated per graph (a `TypedDict` built from the graph's ports) rather than written by hand.


## What LangGraph handles and what we own

| Concern | Handled by |
| --- | --- |
| Ordering and parallel execution | LangGraph |
| Streaming tokens and progress | LangGraph stream modes and the custom stream writer, mapped to our run events |
| Cancellation | Task cancellation; the node wrapper forwards it to workers |
| Per-node inputs, outputs, timing (Trace) | **Our node wrapper** writes `NODE_RUN`, so Trace does not depend on reconstructing inputs from state |
| Caching | LangGraph node-level cache policies with our own key function (hash of config and inputs). Backend availability depends on the pinned version, so verify in phase 0 and fall back to a cache in our wrapper if needed |
| Checkpoints, resume, human-in-the-loop | LangGraph checkpointer and interrupts, needed for agent nodes |
| Graph snapshot per run | Stored on the run record |


## Choices inside this design (proposed)

* **Checkpointer off by default** for plain RAG graphs. It saves the full state at every step, and state includes retrieved chunks. Trace uses our own records. Turn it on for graphs with interrupts or agent nodes.
* **DAG-only validation at first**, even though LangGraph allows cycles. Cycles arrive with router and loop nodes.
* **Executor interface kept**, so the engine is not tied to LangGraph's API surface.

## Node output cache and Re-run from here

Each node's output is cached by a key of its config and inputs. A changed node re-runs with everything downstream; upstream nodes are served from cache. The same mechanism lets Compare reuse shared upstream nodes. See [Trace and Compare](https://app.notion.com/p/407b9154df7481079d6cfddc74432a18).


## Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| LangGraph API churn | Pin the version, keep the compile layer in one module, add contract tests for compile and run |
| State grows with large chunks | No default checkpointer; store previews in the UI and full values only in `NODE_RUN` |
| User graphs that do not compile | Validate ports and types before compiling and show clear errors on the canvas |
| Cache behavior differs by version | Verify in phase 0; fall back to our own cache in the node wrapper |
| Harder to debug through the framework | Our wrapper records every node, independent of LangGraph internals |


## What changes in the phases

| Phase | Executor work |
| --- | --- |
| 0 | Node contract, graph JSON schema, and the compile layer with a CLI that compiles and runs a graph |
| 1 | Run the first end-to-end flow on LangGraph with streaming and cancel |
| 3 | Trace records and the node cache feed the inspector |
| 4 | Router and loop nodes (conditional edges, cycles), interrupts, Compare |


## Related pages

* [Architecture](https://app.notion.com/p/405b9154df74813883adc91417a2696c)
* [Node contract and protocol](https://app.notion.com/p/405b9154df74814199cde53e6c41196b)
* [Trace and Compare](https://app.notion.com/p/407b9154df7481079d6cfddc74432a18)
* [Roadmap](https://app.notion.com/p/405b9154df7481788e36f89162192c89)
