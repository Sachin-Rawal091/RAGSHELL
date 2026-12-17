---
title: "Trace and Compare"
order: 8
type: "Spec"
status: "In discussion"
phase: ["3", "4"]
notion_id: "407b9154-df74-8107-9d6c-fddc74432a18"
notion_url: "https://app.notion.com/p/Trace-and-Compare-407b9154df7481079d6cfddc74432a18"
summary: "How per-node tracing and side-by-side variant comparison work."
---

# Trace and Compare

> **Summary**: How per-node tracing and side-by-side variant comparison work.

> [!NOTE]
> 🔍 Design intent, not built yet. Trace ships in phase 3; Compare builds on it in phase 4. Screens are in [UI and UX](https://app.notion.com/p/407b9154df74811db206e49171590b86).


## Trace

Every run saves one record per node, whether the node ran or was served from cache.

| Saved per node | Example |
| --- | --- |
| Inputs and outputs | Retriever: query in, chunks plus scores out |
| Config used | Model, top-k, temperature |
| Timing, tokens, errors | LLM: 1.9 s, 612 tokens |
| Cache key | Hash of the node's config and inputs, plus a served-from-cache flag |

* **During a run:** run events (`started`, `progress`, `token`, `output`, `finished`) stream to the UI, so the live flow thumbnail turns nodes green or amber.
* **Afterwards:** clicking a node opens the Trace tab with what it received and produced. A retriever shows chunks with scores; an LLM shows the exact prompt sent.
* **Re-run from here:** a changed node re-runs with everything downstream. Upstream nodes are reused from the cache because their key is unchanged. The cache uses LangGraph node-level cache policies with our own key function; see [Execution engine](https://app.notion.com/p/405b9154df74818b84e5e3a319f23849).
* **Storage:** full values go in SQLite with truncated previews in the UI. For embeddings, store the model and dimension rather than full vectors (proposed).

```mermaid
flowchart LR
  EX[Executor] -- "events" --> UI[Live thumbnail]
  EX -- "one record per node" --> DB[(NODE_RUN in SQLite)]
  DB --> TR[Trace tab]
  DB -- "cache key lookup" --> EX
```


## Compare

A **variant** is the same graph with overrides on a few node settings (embedder model, retriever technique, reranker, prompt, LLM). Users do not draw a second graph.

1. Ask one question and pick Variant A and Variant B.
1. The engine runs both. Nodes whose cache key is identical in both variants run once; only changed nodes and their downstream nodes run twice.
1. Each variant produces its own run and its own Trace.
1. The Compare view shows both side by side: answers, which chunks both retrieved and which only one did, latency, tokens, and per-node timing.

```mermaid
flowchart LR
  Q[Same question] --> A[Variant A run]
  Q --> B[Variant B run]
  C[(Node output cache)] -. "shared upstream nodes run once" .-> A
  C -.-> B
  A --> TA[Trace A]
  B --> TB[Trace B]
  TA --> CMP[Compare view]
  TB --> CMP
```


### Example

Question: "What is our refund policy?"

|  | Variant A | Variant B |
| --- | --- | --- |
| Setup | Dense search, `nomic-embed` | Hybrid search, `bge` |
| Policy chunk rank | 4 | 1 |
| Latency | 2.1 s | 2.4 s |
| Tokens | 590 | 612 |


### Index constraint

Changing the embedder needs a second index, because vectors from different models cannot be mixed (embedding fingerprint check, see [Customization and providers](https://app.notion.com/p/405b9154df7481249d96cc1ea0b722ac)). Compare warns that building the second index takes time before it runs. Changing the retriever technique, reranker, prompt, or LLM needs no new index, so those comparisons are instant.


## Data model additions (proposed)

| Table | Fields | Purpose |
| --- | --- | --- |
| `VARIANT` | id, workflow_id, name, overrides (json) | A named set of node-config overrides |
| `RUN` | add variant_id, compare_group_id | Ties two runs of one question together |
| Existing tables are in [Untitled](https://app.notion.com/p/405b9154df74813883adc91417a2696c). |  |  |


## Later

Evaluation nodes (hit rate against known answers, LLM-as-judge) can score variants so users do not have to read both answers.


## Related pages

* [Untitled](https://app.notion.com/p/405b9154df74811db206e49171590b86)
* [Execution engine](https://app.notion.com/p/405b9154df74818b84e5e3a319f23849)
* [Roadmap](https://app.notion.com/p/405b9154df7481788e36f89162192c89)
