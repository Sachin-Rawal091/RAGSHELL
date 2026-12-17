---
title: "Defer Langfuse and Instructor"
order: 12
type: "Decision"
status: "Draft"
phase: ["3"]
notion_id: "409b9154-df74-812c-ace2-ed74f5435ebc"
notion_url: "https://app.notion.com/p/Defer-Langfuse-and-Instructor-409b9154df74812cace2ed74f5435ebc"
summary: "Skip Langfuse and Instructor for now. Own SQLite run store covers tracing; LangChain structured output covers typed LLM results. Revisit after the Trace tab ships."
---

# Defer Langfuse and Instructor

> **Summary**: Skip Langfuse and Instructor for now. Own SQLite run store covers tracing; LangChain structured output covers typed LLM results. Revisit after the Trace tab ships.

## Decision

Do not add **Langfuse** or **Instructor** as dependencies for now.


## Langfuse

* Not needed while tracing is single-user and local-first. The SQLite run store already keeps per-node inputs, outputs and timing for the Trace tab.
* Possible later as an **optional exporter** (off by default, self-hostable) for hosted or team-wide tracing, prompt versioning and cost/latency dashboards across runs.
* Cost of adding it: a server dependency, which works against the small-installer goal.
* **Revisit when:** the Trace tab has shipped and users want to compare runs over time or share traces with a team.

## Instructor

* Only useful for nodes that need validated structured output (query rewrite, metadata extraction, LLM-as-judge in the Compare tab).
* LangChain's `with_structured_output` already does this and LangChain is already inside the built-in nodes, so it is the smaller change.
* **Revisit when:** a node needs one structured-output path that works the same across Ollama and every other provider, and LangChain's built-in support is not enough.

## Also not adopted

* **Pydantic AI** and **LlamaIndex** overlap with LangGraph and LangChain.
* **Transformers** stays as the optional `sentence-transformers` extra only. Default embeddings go through Ollama or ONNX.

## Related

* Executor: LangGraph (decision of 2026-10-28)
* Config models: plain Pydantic, JSON Schema drives the UI forms
