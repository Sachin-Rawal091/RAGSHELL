---
title: "UI and UX"
order: 3
type: "Spec"
status: "In discussion"
phase: ["1", "2", "3", "4"]
notion_id: "407b9154-df74-811d-b206-e49171590b86"
notion_url: "https://app.notion.com/p/UI-and-UX-407b9154df74811db206e49171590b86"
summary: "Builder and Run view layouts from the original sketch plus proposed additions, with open layout questions."
---

# UI and UX

> **Summary**: Builder and Run view layouts from the original sketch plus proposed additions, with open layout questions.

> [!NOTE]
> 🖥️ Based on your Excalidraw sketch (palette, canvas, input, output) plus additions (top bar, node config panel, run tabs, index badges). The three layout decisions below are **confirmed**; other items marked *proposed* are not. See [Architecture](https://app.notion.com/p/405b9154df74813883adc91417a2696c) for how the screens talk to the engine.


## Layout decisions (confirmed)

| # | Decision | Why |
| --- | --- | --- |
| L1 | Run view is **docked**, not a separate mode. It is a second state of the same window. "Back to builder" returns with the same node selected and its config panel open. | Users run, spot the weak node, tweak it, and re-run. Replacing the canvas would lose their place each time. |
| L2 | The right-hand panel is the answer view: Answer (default), Sources, Trace, and Compare (phase 4). The thumbnail is renamed **flow (this run)**: a read-only snapshot taken when Run is pressed. If the canvas is edited afterwards it is marked stale instead of changing. | The thumbnail must match the trace the user is reading. |
| L3 | Documents are added through a **Folder or File node** on the canvas, with a **Data panel** as a shortcut. The panel lists sources and their index state; its Add folder button creates or edits that node. A stale badge on a vector store can trigger the ingestion graph. | Ingestion stays visible in the graph and exports with the workflow; state lives in one place. |


## Design intent

One window with two states: a **Builder** for wiring components and a **Run view** for asking questions and seeing what happened. The Run view is where the app's main differentiator lives: the per-node trace.


```mermaid
flowchart LR
  B["Builder<br/>palette, canvas, config panel"] -- "Run" --> R["Run view<br/>flow, input, output tabs"]
  R -- "Back to builder<br/>same node selected" --> B
  R -- "click a node" --> T["Trace tab<br/>node inputs and outputs"]
  B -- "toggle" --> I["Ingestion graph<br/>same canvas, different graph"]
```


## Docked layout

The canvas stays on the left and the run panel opens on its right. The run panel is collapsible and resizable. An expanded form of the run panel (the Run view below) hides the palette and config panel for a clean, chat-like mode.


```plain text
+---------------------------------------------------------------------------------------------+
| my-workflow   [Query graph] [Ingestion graph]                      [Save]  [ Run ]          |
+--------------+----------------------------+--------------------+----------------------------+
| [Comp][Data] | canvas                     | config: LLM        | flow (this run)            |
| Loaders      |                            |                    | [ok]->[ok]->[run]->[ ]     |
| Chunkers     | [Query]->[Retr]->[Prompt]  | Provider: Ollama   | [Answer][Sources][Trace]   |
| Embedders    |               ->[*LLM*]    | Model: llama3.1    |                            |
| Stores       |                            | Temp: 0.2          | answer streams here...     |
| Retrievers   | [Store: docs] fresh        | Streaming: on      | [1] report.pdf  0.82       |
| LLMs         | [Store: notes] stale       |                    | 2.4 s | 612 tokens         |
| Prompts      |                            |                    |                            |
| Input/Output |                            |                    | input: Ask...  [Send]      |
|              |                            |                    |                            |
+--------------+----------------------------+--------------------+----------------------------+
```

Zones: left rail (Components and Data tabs), canvas, config panel (when a node is selected), run panel.


## Builder screen


```plain text
+--------------------------------------------------------------------------------------------------+
| my-workflow     [Query graph] [Ingestion graph]              [Save]  [ Run ]                     |
+----------------------+----------------------------------------------------+----------------------+
| [Components] [Data]  | canvas                                             | node config: LLM     |
|                      |                                                    |                      |
| Loaders              | [Query input]-->[Retriever]-->[Prompt]-->[LLM]     | Provider: Ollama     |
| Chunkers             |                   ^        ^               v       | Model: llama3.1:8b   |
| Embedders            | [Store: docs]  [Store: notes]        [Output]      | Temperature: 0.2     |
| Vector stores        |   fresh           stale                            | Streaming: on        |
| Retrievers           |                                                    |                      |
| LLMs                 |                                                    | forms come from      |
| Prompts              |                                                    | JSON Schema          |
| Input / Output       |                                                    |                      |
+----------------------+----------------------------------------------------+----------------------+
```

| Region | Source | Purpose |
| --- | --- | --- |
| Components tab | Your sketch | Drag nodes onto the canvas, grouped by category |
| Data tab | Confirmed (L3) | Lists sources and their index state; Add folder creates or edits a Folder or File node |
| Canvas | Your sketch | Place and wire nodes; selected node gets a thick outline |
| Top bar | Proposed | Workflow name, Query/Ingestion graph toggle, Save, Run |
| Node config panel | Proposed | Provider, model, and parameters for the selected node, forms generated from JSON Schema |
| Index badges | Proposed | `fresh` or `stale` on vector store nodes; stale offers a re-index |


### Data tab


```plain text
  Sources                    Index     Action
  ./policies  (Folder node)  fresh     [Edit]
  ./notes     (File node)    stale     [Re-index]
  [Add folder]
```


## Run view (expanded run panel)


```plain text
+-----------------------------------------------------------------------------------+
| my-workflow / Run view                              [Back to builder]             |
+------------------------------+----------------------------------------------------+
| flow (this run)              | [Answer] [Sources] [Trace] [Compare]               |
| [ok]->[ok]->[running]->[ ]   |                                                    |
| read-only snapshot           | The answer streams here token by token...          |
| (stale if canvas edited)     | Citations point to the sources below [1] [2]       |
|                              |                                                    |
| input                        | [1] report.pdf p.3  0.82   [2] notes.md  0.77      |
| +------------------------+   |                                                    |
| | Ask a question...      |   | latency 2.4 s | tokens 612 | index: fresh          |
| +------------------------+   | cache: 3 nodes reused                              |
|                 [ Send ]     |                                                    |
+------------------------------+----------------------------------------------------+
```

| Region | Source | Purpose |
| --- | --- | --- |
| Flow thumbnail | Your sketch, updated (L2) | Read-only snapshot of the flow that was run; node colors update as the run progresses; marked stale if the canvas is edited afterwards |
| Input panel | Your sketch | Question box bound to the Query input node, plus Send |
| Output panel | Your sketch (L2) | Answer view on the right |
| Answer tab | Default tab | Streaming answer with citations |
| Sources tab | Proposed | Retrieved chunks with scores |
| Trace tab | Proposed | Per-node inputs, outputs, timing; opens when a node is clicked in the thumbnail |
| Compare tab | Proposed, phase 4 | Same question through two configurations side by side |
| Metrics bar | Proposed | Latency, tokens, index state, nodes served from cache |


## Compare view (proposed)

The input stays on the left and is shared, so both variants get the identical question. The output area splits into two columns, A and B, each with its own Answer, Sources, and Trace tabs. A strip along the bottom shows what differs. How it works: [Trace and Compare](https://app.notion.com/p/407b9154df7481079d6cfddc74432a18).


```plain text
+-----------------------------------------------------------------------------------------+
| my-workflow / Compare                                           [Back to builder]       |
+----------------------+----------------------------+-------------------------------------+
| input (shared)       | Variant A                  | Variant B                           |
| +------------------+ | dense + nomic-embed        | hybrid + bge                        |
| | Ask a question.. | | [Answer][Sources][Trace]   | [Answer][Sources][Trace]            |
| +------------------+ |                            |                                     |
|          [ Send ]    | answer text A...           | answer text B...                    |
|                      | [1] policy.pdf  rank 4     | [1] policy.pdf  rank 1              |
| index build:         | 2.1 s | 590 tokens         | 2.4 s | 612 tokens                  |
| B needs its own      +----------------------------+-------------------------------------+
| index (stale)        | diff: 3 chunks shared, 2 only in A, 2 only in B                    |
+----------------------+--------------------------------------------------------------------+
```


## Interactions

* **Add a node:** drag from the palette onto the canvas; ports snap to compatible ports only.
* **Configure:** selecting a node opens its config panel. Provider and model are dropdowns fed by provider profiles and model discovery.
* **Run:** the Run button docks the run panel with a snapshot of the current graph. Editing a node and re-running reuses cached upstream outputs.
* **Back to builder:** returns with the same node selected and its config panel open.
* **Stale snapshot:** if the canvas is edited after a run, the thumbnail shows an "edited since this run" mark instead of changing.
* **Inspect:** clicking a node in the thumbnail opens the Trace tab for that node.
* **Ingestion:** the toggle above the canvas switches between the ingestion graph and the query graph.
* **Add documents:** Add folder in the Data tab creates or edits a Folder or File node; the stale badge on a vector store triggers the ingestion graph.

## States to design

| State | Behavior |
| --- | --- |
| First launch | Setup screen with a progress bar while the engine environment is bootstrapped |
| Empty canvas | Offer templates (Naive RAG, Hybrid plus rerank) and a blank option |
| Missing provider | Config panel shows a warning and a link to create a provider profile |
| Run error | Failed node turns red; error detail in the Trace tab; other nodes keep their results |
| Embedding mismatch | Run blocked with a clear message and a re-index action |
| Stale snapshot | Thumbnail marked "edited since this run" |
| Engine unreachable | Banner with restart action |


## How the UI maps to the engine

| UI element | Backed by |
| --- | --- |
| Palette and config forms | `GET /nodes` manifests and JSON Schema |
| Streaming answer, node colors during a run | Run events over `WS /runs/{id}/events` |
| Flow (this run) snapshot | Graph snapshot stored on the run record |
| Trace tab | Stored per-node inputs and outputs |
| Data tab, index badges, mismatch error | Folder or File nodes plus the embedding fingerprint check, see [Untitled](https://app.notion.com/p/405b9154df7481249d96cc1ea0b722ac) |
| Cache reuse count | Node output cache, see [Untitled](https://app.notion.com/p/405b9154df74818b84e5e3a319f23849) |


## What each phase delivers

| Phase | UI delivered |
| --- | --- |
| 1 | Palette, canvas, config panel, docked run panel with Input and Answer, run snapshot |
| 2 | Ingestion toggle, Data tab, Folder and File nodes, index badges, setup screen |
| 3 | Sources and Trace tabs, metrics bar, templates |
| 4 | Compare tab, code node editor |


## Related pages

* [Overview](https://app.notion.com/p/405b9154df7481b2abf9e07ab975e89c)
* [Architecture](https://app.notion.com/p/405b9154df74813883adc91417a2696c)
* [Trace and Compare](https://app.notion.com/p/407b9154df7481079d6cfddc74432a18)
* [Roadmap](https://app.notion.com/p/405b9154df7481788e36f89162192c89)
> [!NOTE]
> 🖼️ The Excalidraw wireframe lives in the chat. Notion's file upload was not reachable from this workspace, so it is not attached here. Drag the exported image onto this page to add it.
