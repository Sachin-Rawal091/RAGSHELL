---
title: "Customization and providers"
order: 5
type: "Spec"
status: "In discussion"
phase: ["1", "3", "4"]
notion_id: "405b9154-df74-8124-9d96-cc1ea0b722ac"
notion_url: "https://app.notion.com/p/Customization-and-providers-405b9154df7481249d96cc1ea0b722ac"
summary: "How users choose their own LLM, embedder, retrieval technique, and every other part."
---

# Customization and providers

> **Summary**: How users choose their own LLM, embedder, retrieval technique, and every other part.

> [!NOTE]
> 🎛️ Goal: the user decides every part of their RAG. Providers are dropdowns, techniques are nodes, and anything missing can be added with code.


## Provider layer

Each role is one node with a provider dropdown. The config form changes with the provider (a Pydantic discriminated union, rendered by the same JSON Schema form pipeline).


```mermaid
flowchart LR
  PROF["Provider profile<br/>endpoint, key in keychain"] --> LLM[LLM node]
  PROF --> EMB[Embedder node]
  PROF --> RRK[Reranker node]
  LLM --> LIT[LiteLLM]
  EMB --> LIT
  LIT --> A[Ollama]
  LIT --> B[OpenAI]
  LIT --> C[Anthropic]
  LIT --> D["Any OpenAI-compatible URL<br/>vLLM, LM Studio, llama.cpp"]
```

| Role | Providers |
| --- | --- |
| LLM | Ollama, OpenAI, Anthropic, Gemini, Groq, OpenRouter, any OpenAI-compatible URL |
| Embedder | Ollama, OpenAI-compatible APIs, fastembed (ONNX), sentence-transformers (optional extra) |
| Reranker | Local cross-encoder, Cohere or Jina API, LLM-based |

* **Provider profiles:** save a named connection once; nodes pick a profile and model.
* **Model discovery:** list real models from Ollama `/api/tags` or the provider `/models`.
* **Capability tags:** streaming, JSON mode, tool-calling, context length, embedding dimension. The UI warns on incompatible choices.

## Retrieval techniques as composable nodes

| Stage | Nodes |
| --- | --- |
| Chunking | Recursive, token, markdown or header, semantic, sentence-window |
| Query transforms | Query rewrite, multi-query, HyDE, step-back |
| Search | Dense, BM25 keyword, metadata filter |
| Fusion and selection | Hybrid with RRF, MMR |
| Context handling | Parent-document, contextual compression, reranker |
| Generation | Prompt template, citations and sources, output parser |
| Ship **templates** built from these nodes: Naive RAG, Hybrid plus rerank, HyDE, and later Agentic RAG. New users start from a template and rewire it. |  |


## Safety checks for swappable parts


```mermaid
flowchart TD
  I[Ingestion run] -- "stores model and dimension" --> FP[(Index fingerprint)]
  Q[Query run] --> CHK{"Fingerprint matches<br/>query embedder?"}
  FP --> CHK
  CHK -- yes --> RUN[Run retrieval]
  CHK -- no --> BLK["Block run, offer re-index"]
```

* **Embedding fingerprint:** a mismatch between ingest and query embedders blocks the run with a clear message.
* **Stale index:** changing the chunker, embedder, or store marks the index stale and offers a re-run of ingestion.
* **Typed ports:** invalid wiring is rejected in the UI.

## Compare mode

Run the same question through two configurations side by side (for example two embedding models, or dense vs hybrid). Compare answer, retrieved chunks, latency, and tokens in the inspector. Evaluation nodes (hit rate, LLM-as-judge) extend this later.


## Escape hatches


```mermaid
flowchart LR
  A["1. Config<br/>provider, model, params"] --> B["2. Compose<br/>rewire, templates"] --> C["3. Code node<br/>in-app Python"] --> D["4. Plugin<br/>pip or git package"] --> E["5. Wrap<br/>project or service"]
```
