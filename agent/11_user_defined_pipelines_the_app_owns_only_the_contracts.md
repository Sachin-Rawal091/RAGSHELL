---
title: "User-defined pipelines; the app owns only the contracts"
order: 11
type: "Decision"
status: "Agreed"
phase: ["0"]
notion_id: "409b9154-df74-819f-ba96-fb4416541d4a"
notion_url: "https://app.notion.com/p/User-defined-pipelines-the-app-owns-only-the-contracts-409b9154df74819fba96fb4416541d4a"
summary: "Multimodal RAG is built from user-chosen components. The app fixes port types, store and embedder interfaces, the chunk contract and the fingerprint check; everything else is a node or a template."
---

# User-defined pipelines; the app owns only the contracts

> **Summary**: Multimodal RAG is built from user-chosen components. The app fixes port types, store and embedder interfaces, the chunk contract and the fingerprint check; everything else is a node or a template.

## Decision

The app does **not** ship a fixed multimodal pipeline. Users build their own RAG from components and choose how data is embedded, stored and retrieved. The app owns only the **contracts** that make components connectable and safe.


## Why

* Matches the design goal: every component is a node with typed ports, providers are config, not code.
* Users choose any embedding model, vector store, media store and retriever, for any modality.
* A fixed pipeline would hardcode choices (Whisper, a text embedder, LanceDB, RRF) that should be the user's.

## What the app fixes

1. **Port types** for all modalities, so the canvas rejects invalid wiring.
1. **Vector store interface** (`upsert`, `query`, `delete`, `describe`). Nodes never talk to a database directly.
1. **Chunk contract** so the Sources tab can preview any pipeline's results.
1. **Embedding fingerprint check** (extended with modality), to prevent silent wrong results after swapping components.
Details: see the Spec page *Multimodal components and contracts*.


## What is a template, not a rule

The earlier example flow (Whisper, text embedder, LanceDB, RRF fusion) is shipped as a **template** the user can start from and change freely.


## Consequences

* Need templates (text RAG, audio RAG, image search, video RAG) so a blank canvas is not the only starting point.
* Need capability tags and connect-time validation (embedder dimension vs store, LLM `vision`).
* Custom components go through the existing `sdk-python` adapter and isolated worker model.

## Revisit when

Users hit incompatibilities the contracts do not express, or the interface proves too narrow for a specific vector store.
