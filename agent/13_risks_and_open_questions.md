---
title: "Risks and open questions"
order: 13
type: "Risk"
status: "In discussion"
phase: []
notion_id: "405b9154-df74-810e-8d79-d7f71954197a"
notion_url: "https://app.notion.com/p/Risks-and-open-questions-405b9154df74810e8d79d7f71954197a"
summary: "What could go wrong, how to reduce it, and what is still undecided."
---

# Risks and open questions

> **Summary**: What could go wrong, how to reduce it, and what is still undecided.

## Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Scope creep into rebuilding n8n | Never reaches a working RAG flow | No loops, branching, or webhooks until RAG flows work |
| Python packaging size and cross-platform builds | Large or broken installers | `uv` bootstrap on first run; torch as optional extra; test an installer in phase 1 |
| Streaming and cancellation added late | Hard rewrite of the executor | Design events and cancel into the executor from the start |
| Port type system too heavy | Annoying canvas | Keep the set to about seven types |
| LangChain API churn | Frequent breakage | Pin versions; keep LangChain behind our node interface |
| Silent wrong results after swapping components | Users distrust answers | Embedding fingerprint check, stale-index prompts |
| Dynamic provider forms get complicated | Slow UI work | Pydantic discriminated unions plus JSON Schema forms; one form renderer |
| Wrapped repos fail or hang | Broken runs | Health checks, timeouts, cancel endpoint, per-worker logs |


## Open questions

* Executor: confirm own asyncio executor first (D5).
* Provider layer: confirm LiteLLM (D9).
* License: Apache-2.0 or MIT.
* Name of the project and repo.
* Target platforms for the first installer (Windows, macOS, Linux).
* Which of your existing RAG repos should be the first wrapping test case.
