# AGENT.md

## Project

Ragshell is a local-first, open-source desktop app that works as an n8n-style
visual builder and shell for RAG. Users drag components (loader, chunker,
embedder, vector store, retriever, LLM, ...) onto a canvas, wire them, and run.
Every component is user-chosen: LLM, embedding model, vector store, retriever,
and every other part, for text, image, audio and video. The app owns only the
**contracts** (port types, vector store interface, chunk contract, fingerprint
check); pipelines ship as templates, never as a fixed flow.

Stack: Electron + React + React Flow (TypeScript) for the shell, a local Python
FastAPI engine, LangGraph as the executor, LangChain inside nodes only, LiteLLM
as the provider layer, SQLite for the run store, LanceDB and Ollama as local
defaults. `ragshell` is a placeholder name: keep it confined to one package and
folder name so it can be renamed.

## Project Plan & Source of Truth: the `agent/` folder

> **CRITICAL**: The project plan lives in the **`agent/` folder** next to this
> file, NOT in your memory. It contains the requirements, architecture, specs,
> phase deliverables, decisions and risks.
>
> **Every agent must read the relevant files in `agent/` before writing code or
> making design choices.** Never invent plan content from memory. Start with
> `agent/README.md`, which indexes every document.

### Source-of-truth priority (Item 1 wins over all)

1. `agent/10_decision_log.md`: confirmed decisions D1-D16
2. `agent/09_roadmap.md` and the spec for the current phase
3. `agent/13_risks_and_open_questions.md`
4. Other files in `agent/`
5. Working files (`Memory.md`, `Changes.md`, `AgentLog.md`; historical `docs/archive/development-history/Progress.md`)

If two files in `agent/` disagree, stop, record it in
`agent/13_risks_and_open_questions.md` under open questions, and do not pick
silently. Never re-decide or "improve" a confirmed decision. If one seems wrong,
stop and raise it as a blocker. Decisions marked **Proposed** are guidance, not
law.

### Documents

| File | Read when |
|---|---|
| `agent/01_overview.md` | Always, first |
| `agent/02_architecture.md` | Always, first |
| `agent/10_decision_log.md` | Always, before any design choice |
| `agent/09_roadmap.md` | Always, to pick the current phase |
| `agent/04_node_contract_and_protocol.md` | Phase 0, 4 |
| `agent/06_execution_engine.md` | Phase 0, 1, 3 |
| `agent/07_multimodal_components_and_contracts.md` | Phase 0 (contracts), 2, 3 |
| `agent/11_user_defined_pipelines_the_app_owns_only_the_contracts.md` | Phase 0 |
| `agent/03_ui_and_ux.md` | Phase 1-4 |
| `agent/05_customization_and_providers.md` | Phase 1, 3, 4 |
| `agent/08_trace_and_compare.md` | Phase 3, 4 |
| `agent/12_defer_langfuse_and_instructor.md` | Before adding any dependency |
| `agent/13_risks_and_open_questions.md` | Always, to see open items |
| `agent/14_bug_solution_log.md` | When a bug is found or fixed |

## Hard rules (from confirmed decisions)

1. **The node contract is independent of LangChain and LangGraph (D8).**
   LangChain objects (`Document`, `BaseMessage`, runnables) stay **inside**
   nodes and never cross a port. Only our own port types cross ports.
2. **LangGraph is imported in exactly one module**, the compile layer behind
   the `Executor` interface (D5). Contracts, schemas, registry and run store
   never import `langgraph` or `langchain`. An import-linter CI rule enforces
   this. Do not write an own asyncio executor.
3. **The node wrapper writes `NODE_RUN`** (inputs, outputs, timing, cache key,
   error). Trace data is never reconstructed from LangGraph state.
4. **Nodes never call a database directly.** All vector access goes through the
   vector store interface: `upsert`, `query`, `delete`, `describe`. Write verb
   is `upsert` only; there is no `insert` or `add`.
5. **The port-type set is fixed** (`Query`, `Documents`, `Chunks`,
   `Embeddings`, `Context`, `Messages`, `Answer`, plus the declared multimodal
   types `Image`, `Audio`, `Video`, `Frames`, `Transcript`). Adding a type
   needs a recorded decision.
6. **Graph validation rejects the whole graph** on an unknown node, port type
   mismatch, missing required input or cycle (DAG-only until phase 4). Errors
   name the node. Never silently drop or auto-fix a node or edge.
7. **The embedding fingerprint check blocks the run on mismatch (D10).**
   Fingerprint = modality, embedder model, dimension, chunker hash. Never
   proceed silently with a stale or mismatched index.
8. **Secrets are never stored in graph JSON, SQLite, logs or exports.** Only a
   keychain reference is stored, resolved at the provider-call boundary.
9. **The engine binds to `127.0.0.1` on a random port and requires the
   per-launch token** from Electron main. Workers bind to loopback only.
10. **No per-node React components.** Node config forms are rendered from the
    node's JSON Schema by one form renderer.
11. **Local-first (D2).** No mandatory cloud API or Docker. torch,
    sentence-transformers, ffmpeg and Whisper are optional extras, never in the
    base install.
12. **Streaming and cancellation are designed in from phase 0**, not added
    later. Run events: `started`, `progress`, `token`, `output`, `error`,
    `finished`.
13. **Do not add Langfuse, Instructor, Pydantic AI or LlamaIndex** (D15,
    proposed). Use LangChain structured output where needed.
14. **No scope creep.** No loops, branching, webhooks or agent nodes before
    phase 4. Do not rebuild n8n.
15. **Names match the specs exactly.** Use `Executor`, `NODE_RUN`, `Chunks`,
    `Embeddings`, `Node Service Protocol`, etc. Never invent synonyms.
16. **Do not re-decide confirmed decisions.** If one seems wrong, stop and
    raise it explicitly.

## Open items (do not decide these yourself)

| Item | What to do meanwhile |
|---|---|
| License (Apache-2.0 or MIT) | Do **not** add a LICENSE file. Put `TODO: license` in the README. |
| Project and repo name | Use `ragshell`, confined to one package and folder name. |
| First installer platforms | Develop and test on **Windows** (owner's machine). Write cross-platform code (`pathlib`, no shell-specific commands). No installers before phase 5. |
| First repo to wrap | Not needed before phase 4. |

## Assumptions

If a detail is not specified in `agent/`:

1. Propose the smallest reversible choice.
2. Mark it `ASSUMPTION:` in code comments or the PR description.
3. Add a row to the table in `agent/10_decision_log.md` with status
   **Proposed**, using the next free `D` number.

Never mark a decision **Confirmed**; only the owner does.

## What you may edit in `agent/`

`agent/` is the plan, owned by the owner. You may only:

- append rows to `agent/10_decision_log.md` (status **Proposed** only);
- append open questions to `agent/13_risks_and_open_questions.md`;
- append entries to `agent/14_bug_solution_log.md`.

Do not edit any other file in `agent/`, and never change the `status` or
`phase` front matter. If the implementation diverges from a spec, do not
rewrite the spec: describe the divergence in your log entry and add an open
question.

## Repo layout

```
ragshell/
|- apps/desktop/     Electron main process and React renderer
|- engine/           FastAPI app, executor, node registry, run store
|- nodes/            built-in nodes, one folder per category
|- sdk-python/       adapter SDK for wrapped repos
|- schemas/          graph and manifest JSON Schema, generated TS types
|- agent/            the project plan (see above)
|- Changes.md        file-by-file log of changes, additions, and refactors
|- Memory.md         persistent agent memory: patterns, gotchas, environment details
|- docs/archive/     archived audits and superseded development history (incl. Progress.md)
`- AgentLog.md       append-only chronological work log
```

Create the missing folders on the first session.
Subpackage names inside `engine/` (for example `contracts/` and `executor/`)
are your choice; record them as an assumption.

## Phases

Work **one phase at a time**, in order. Start only when the previous phase's
"done when" passes. **Begin with phases 0 and 1.** `agent/09_roadmap.md` has the
full detail.

| Phase | Deliverable | Done when |
|---|---|---|
| 0 | Node manifest spec, graph JSON schema, Node Service Protocol spec, compile layer, CLI | Hand-written graph JSON runs from the CLI |
| 1 | FastAPI engine with core nodes, Electron + React Flow canvas, LiteLLM LLM and embedder nodes, provider profiles | Drag, wire, run Query -> Embed -> Vector store -> Retriever -> Prompt -> LLM -> Output over local data |
| 2 | Ingestion, loaders, chunkers, fingerprint check, save/open, worker manager | Ingest a PDF folder, query it, clear error on mismatch |
| 3 | Run inspector, retrieval nodes, first templates | See why an answer was bad and swap in a better technique |
| 4 | Compare, Code node, adapter SDK, wrap-my-repo, router/loop nodes | Wrap an own RAG repo and compare two configs |
| 5 | Export as service, registry, installers | Standalone service; install on a clean machine |

### Phase 0 task list

1. Scaffold the layout with `uv` (pinned lockfile) and `pytest`.
2. Pydantic models for the node manifest, port types, graph JSON, chunk
   contract and vector store interface. Export JSON Schema to `schemas/`.
3. Node registry: register a node from its manifest, export all manifests.
4. Graph validation with node-addressed errors (rule 6).
5. Compile layer in one module behind `Executor`: graph JSON -> `StateGraph`,
   one state key per output port (`<node_id>__<port>`, one writer per key),
   state `TypedDict` generated per graph, checkpointer off by default.
6. Node wrapper that records `NODE_RUN` and emits run events.
7. Verify LangGraph node-cache support in the pinned version. If missing,
   cache in the wrapper (key = hash of config and inputs). Record the finding.
8. CLI: `ragshell run graph.json --input "..."` streams events, prints answer.
9. Minimal nodes for the test flow only, with deterministic stubs so CI needs
   no Ollama.
10. Tests: schema round trip, validation errors, compile and run, cancel, cache
    hit on re-run, `NODE_RUN` rows written.

## Workflow for every session

1. Read this file (`AGENT.md`), then `Memory.md` for persistent context.
2. Check `docs/archive/development-history/Progress.md` only for historical Phases 0–4 context.
3. **Read `agent/README.md`, then the files for the current phase** (see the
   Documents table).
4. Read recent entries in `AgentLog.md` and review `Changes.md`.
5. Follow Test-Driven Development (TDD): write a failing test first, verify it
   fails, then write the minimal production code.
6. Smallest correct change. Reuse patterns already in the codebase before
   adding new ones. No new dependency unless the specs list it; justify any
   exception in the log.
7. Before ending the session:
   - Document all file modifications and additions in `Changes.md`.
   - Append one entry to `AgentLog.md`.
   - Update `Memory.md` if you learned something non-obvious.
   - Append any bug and its fix to `agent/14_bug_solution_log.md`.

## Logging protocol

Every session appends exactly one entry to `AgentLog.md`:

```
## <ISO 8601 timestamp with UTC offset> | <exact model ID>
Phase/task: ...
Did: files changed, tests added
Ran: commands and their actual results
Not done / blocked: ...
Assumptions added: ...
Open questions raised: ...
```

- Append only. Never edit or delete past entries. Newest at the bottom.
- Timestamps from the real system clock. Record the exact model ID; never guess.
- Log failures and blockers, not just successes.
- Report results you actually ran. Never claim success without output.

## Key docs reference

| File | Purpose |
|---|---|
| `agent/README.md` | Index of the project plan. |
| `Memory.md` | Persistent agent memory: patterns, gotchas, environment details. |
| `docs/archive/development-history/Progress.md` | Archived Phases 0–4 completion tracker (superseded). |
| `Changes.md` | File-by-file log of changes, additions, and refactors per session. |
| `AgentLog.md` | Append-only chronological work log, one entry per session. |

## Definition of done

A task is done when all of the following are true:

- [ ] Tests pass (`pytest`; type checker clean on `engine/`; `ruff` clean).
- [ ] Import-boundary test passes (only the compile layer imports `langgraph`;
      contracts and schemas import neither `langgraph` nor `langchain`).
- [ ] Every behavior in the phase's "done when" has an automated test.
- [ ] File modifications and additions are recorded in `Changes.md`.
- [ ] A log entry has been appended to `AgentLog.md`.
- [ ] `Memory.md` has been updated if anything non-obvious was learned.
- [ ] Any new assumption is a Proposed row in `agent/10_decision_log.md`.
- [ ] Names in code match the names in `agent/` exactly.
- [ ] No confirmed decision was contradicted.
- [ ] Any divergence from a spec is described in the log and raised as an open
      question.
