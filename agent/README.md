# RAG Builder — Project Knowledge Base & Specifications

This directory contains the complete specifications, architecture documents, decision logs, and roadmaps retrieved directly from the **RAG Builder** Notion database.

## Document Index

| Order | Document | Type | Status | Phase | Summary |
| :---: | :--- | :---: | :---: | :---: | :--- |
| **1** | [Overview](./01_overview.md) | `Overview` | In discussion | N/A | What we are building, principles, stack, and where each decision lives. |
| **2** | [Architecture](./02_architecture.md) | `Architecture` | In discussion | N/A | Layers, components, and how a run flows through the system. |
| **3** | [UI and UX](./03_ui_and_ux.md) | `Spec` | In discussion | 1, 2, 3, 4 | Builder and Run view layouts from the original sketch plus proposed additions, with open layout questions. |
| **4** | [Node contract and protocol](./04_node_contract_and_protocol.md) | `Spec` | In discussion | 0, 4 | Node manifest, port types, and the Node Service Protocol for wrapped repos and services. |
| **5** | [Customization and providers](./05_customization_and_providers.md) | `Spec` | In discussion | 1, 3, 4 | How users choose their own LLM, embedder, retrieval technique, and every other part. |
| **6** | [Execution engine](./06_execution_engine.md) | `Spec` | In discussion | 0, 1, 3 | How graphs run: asyncio DAG executor, caching, events, and where LangGraph fits. |
| **7** | [Multimodal components and contracts](./07_multimodal_components_and_contracts.md) | `Spec` | In discussion | 0, 2, 3 | Components and contracts for image, audio and video in user-built RAG: port types, vector store interface, chunk contract, fingerprint, node list, templates. |
| **8** | [Trace and Compare](./08_trace_and_compare.md) | `Spec` | In discussion | 3, 4 | How per-node tracing and side-by-side variant comparison work. |
| **9** | [Roadmap](./09_roadmap.md) | `Roadmap` | In discussion | 0, 1, 2, 3, 4, 5 | Phases 0 to 5 with deliverables and done-when criteria. |
| **10** | [Decision log](./10_decision_log.md) | `Decision` | In discussion | N/A | Every decision so far, why, and whether it is confirmed or still proposed. |
| **11** | [User-defined pipelines; the app owns only the contracts](./11_user_defined_pipelines_the_app_owns_only_the_contracts.md) | `Decision` | Agreed | 0 | Multimodal RAG is built from user-chosen components. The app fixes port types, store and embedder interfaces, the chunk contract and the fingerprint check; everything else is a node or a template. |
| **12** | [Defer Langfuse and Instructor](./12_defer_langfuse_and_instructor.md) | `Decision` | Draft | 3 | Skip Langfuse and Instructor for now. Own SQLite run store covers tracing; LangChain structured output covers typed LLM results. Revisit after the Trace tab ships. |
| **13** | [Risks and open questions](./13_risks_and_open_questions.md) | `Risk` | In discussion | N/A | What could go wrong, how to reduce it, and what is still undecided. |
| **14** | [bug_solution log](./14_bug_solution_log.md) | `Doc` | In discussion | N/A | This store the bug with their solutions during development  |

## Core System Highlights

1. **Architecture**: Electron desktop frontend with React Flow canvas + local FastAPI backend + LangGraph execution engine.
2. **Local-First**: Defaults to Ollama (LLM/embeddings) and embedded LanceDB vector storage. Zero mandatory cloud APIs.
3. **Contracts Over Libraries**: Port types (`Query`, `Documents`, `Chunks`, `Embeddings`, `Context`, `Messages`, `Answer`) stay independent of LangChain/LlamaIndex.
4. **Execution & Tracing**: Per-node input/output inspection stored in SQLite (`NODE_RUN`). Re-run from any node using cached upstream outputs.
5. **Multimodal**: Universal chunk contract supporting Text, Audio, Image, and Video with timestamps and frame indexing.
