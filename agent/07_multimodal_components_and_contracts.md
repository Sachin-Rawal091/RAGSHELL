---
title: "Multimodal components and contracts"
order: 7
type: "Spec"
status: "In discussion"
phase: ["0", "2", "3"]
notion_id: "409b9154-df74-818b-b1b8-ef7937cba825"
notion_url: "https://app.notion.com/p/Multimodal-components-and-contracts-409b9154df74818bb1b8ef7937cba825"
summary: "Components and contracts for image, audio and video in user-built RAG: port types, vector store interface, chunk contract, fingerprint, node list, templates."
---

# Multimodal components and contracts

> **Summary**: Components and contracts for image, audio and video in user-built RAG: port types, vector store interface, chunk contract, fingerprint, node list, templates.

## Goal

Let users build RAG over text, images, audio and video using any embedding model, store and retriever they choose. The app provides components and contracts, not a fixed pipeline. See the Decision *User-defined pipelines; the app owns only the contracts*.


## Port types

| Type | Meaning |
| --- | --- |
| `Image` | One image asset |
| `Audio` | One audio asset |
| `Video` | One video asset |
| `Frames` | Keyframes from a video, each with a timestamp |
| `Transcript` | Text with timestamped segments |
| `Chunk` | Retrievable unit, see chunk contract |
| `Embeddings` | Vectors plus model fingerprint |

The canvas only allows connections between compatible types.


## Chunk contract

Every chunk carries:

| Field | Notes |
| --- | --- |
| `asset_id` | Content hash of the source file |
| `modality` | text, image, audio, video |
| `location` | `start_ms`/`end_ms`, `frame_idx` or `page` |
| `text` | Optional (transcript segment, caption, OCR) |
| `metadata` | Free-form, user-defined |

This lets the Sources tab show a thumbnail or play audio/video at the right moment for any pipeline.


## Vector store interface

Each provider (LanceDB, Chroma, Qdrant, FAISS, pgvector, others) implements:

* `upsert(rows)`
* `query(vector, k, filter)`
* `delete(filter)`
* `describe()` returning dimension, metric and row count
Nodes use this interface only. One store node can hold several tables, since different embedding models give different dimensions and cannot share a table.


## Asset storage

* Original files are kept by reference or copied by content hash. Which one is a node setting (local folder, S3, none).
* Raw media never goes into the vector store.
* Derived artifacts (thumbnails, keyframes, transcripts) are stored beside the asset and tracked in an `ASSET` table in SQLite.

## Embedding fingerprint

Extend the existing check to: modality, embedder model, dimension, chunker hash. A mismatch blocks the run with a re-index action, as today.


## Capability tags

Add `vision` and `audio-input` (LLMs) and `image-embedding`, `audio-embedding` (embedders) to provider profiles. The UI warns on incompatible choices, for example an image chunk sent to an LLM without `vision`.


## Components (nodes)

| Group | Nodes |
| --- | --- |
| Loaders | Image, Audio, Video loaders (Folder/File node accepts media types) |
| Extractors | Whisper transcriber, Keyframe sampler, Image captioner, OCR |
| Embedders | Text, CLIP-style image/text, cloud multimodal APIs, user-supplied |
| Stores | Vector store (provider dropdown), media store |
| Retrievers | Vector, BM25, hybrid, multi-table with fusion (RRF) |
| Context builder | Chooses text vs image vs caption by LLM capability |

Every extractor is optional. A user with their own transcripts skips them.


## Template flows (starting points, not rules)


```mermaid
flowchart LR
  F["File/Folder"] --> X["Extractors<br/>Whisper, keyframes, caption, OCR"]
  X --> C["Chunker"]
  C --> E["Embedder"]
  E --> S["Vector store"]
  Q["Query"] --> R["Retriever(s)"]
  S --> R
  R --> M["Fusion / rerank"]
  M --> B["Context builder"]
  B --> L["LLM"]
```

Templates to ship: text RAG, audio RAG, image search, video RAG.


## Frontend work

* Colour and compatibility rules for the new port types.
* Media previews in the Sources tab and node inspector (thumbnail, audio/video player seeking to `start_ms`). This is the only new UI component.
* Media served to the renderer through an engine endpoint (`GET /assets/{hash}`) behind the per-launch token.
* Long ingests reuse the existing `progress` run event.
Node forms come from JSON Schema, so no per-node React components are needed.


## Packaging

ffmpeg and Whisper are optional extras, like torch and sentence-transformers, to keep the installer small.


## Suggested build order

1. Port types and the `ASSET` table.
1. Audio (Whisper plus timestamped chunks, reuses the text path).
1. Image: caption and OCR first, native image embedding later.
1. Video (keyframes plus audio).
1. Media preview in the Sources tab.
1. Templates.

## Open questions

* Image captioning and keyframe captioning are slow on CPU. Make them opt-in per Folder node?
* Frame sampling policy: scene-change detection plus a cap of one frame per N seconds.
* Fusion across tables: RRF avoids comparing scores from different embedding spaces. Confirm as the default.
* Does the vector store interface need hybrid (vector plus keyword) support, or is BM25 always a separate node?
