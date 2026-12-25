"""Tests for production nodes: litellm_llm, litellm_embedder,
lancedb_store, vector_retriever, prompt_template.
"""

from __future__ import annotations

import tempfile
from unittest.mock import AsyncMock, patch

import pytest

from engine.contracts import Modality
from engine.events import RunEvent, RunEventType
from engine.registry import RunContext
from nodes.embedder import (
    LiteLLMEmbedderConfig,
    litellm_embedder_run,
)
from nodes.llm import LiteLLMConfig, litellm_llm_run
from nodes.prompt import (
    PromptTemplateConfig,
    prompt_template_run,
)
from nodes.vector_store import (
    LanceDBStore,
)


class TestPromptTemplateNode:
    @pytest.mark.asyncio
    async def test_prompt_template_formatting(self):
        ctx = RunContext("r1", "p1", lambda e: None)
        config = PromptTemplateConfig(
            system_prompt="Context:\n{context}",
            user_template="Question: {query}",
        ).model_dump()
        inputs = {
            "query": "What is LanceDB?",
            "context": [{"text": "LanceDB is a serverless vector store."}],
        }
        res = await prompt_template_run(inputs, config, ctx)
        assert "messages" in res
        messages = res["messages"]
        assert len(messages) == 2
        assert messages[0]["role"] == "system"
        assert "LanceDB is a serverless vector store." in messages[0]["content"]
        assert messages[1]["role"] == "user"
        assert "Question: What is LanceDB?" in messages[1]["content"]

    @pytest.mark.asyncio
    async def test_prompt_template_warns_when_context_placeholder_missing(self):
        events: list[RunEvent] = []
        ctx = RunContext("r1", "p1", events.append)
        config = PromptTemplateConfig(
            system_prompt="Answer strictly using the provided context.",
            user_template="{query}",
        ).model_dump()
        await prompt_template_run(
            {"query": "Q?", "context": [{"text": "Relevant fact."}]},
            config,
            ctx,
        )
        assert any(
            ev.type.value == "progress" and "{context}" in str(ev.data)
            for ev in events
        )


class TestLiteLLMNode:
    @pytest.mark.asyncio
    async def test_litellm_streaming(self):
        events: list[RunEvent] = []
        ctx = RunContext("r1", "llm1", events.append)
        config = LiteLLMConfig(
            model="ollama/llama3.1:8b",
            temperature=0.0,
            streaming=True,
        ).model_dump()
        inputs = {
            "messages": [{"role": "user", "content": "Hi"}],
        }

        # Mock litellm.acompletion streaming generator
        async def fake_stream():
            for chunk in ["Hello", " ", "there!"]:
                mock_chunk = AsyncMock()
                mock_chunk.choices = [AsyncMock(delta=AsyncMock(content=chunk))]
                yield mock_chunk

        with patch("litellm.acompletion", return_value=fake_stream()):
            res = await litellm_llm_run(inputs, config, ctx)
            assert res["answer"] == "Hello there!"
            token_events = [e for e in events if e.type == RunEventType.TOKEN]
            assert len(token_events) == 3
            assert "".join(e.data for e in token_events) == "Hello there!"


class TestLiteLLMEmbedderNode:
    @pytest.mark.asyncio
    async def test_embedder_query(self):
        ctx = RunContext("r1", "emb1", lambda e: None)
        config = LiteLLMEmbedderConfig(
            model="ollama/nomic-embed-text",
            dimension=768,
        ).model_dump()
        inputs = {"query": "Search query"}

        mock_resp = AsyncMock()
        mock_resp.data = [{"embedding": [0.1] * 768}]

        with patch("litellm.aembedding", new_callable=AsyncMock, return_value=mock_resp):
            res = await litellm_embedder_run(inputs, config, ctx)
            assert "embeddings" in res
            emb_data = res["embeddings"]
            assert len(emb_data["vectors"]) == 1
            assert len(emb_data["vectors"][0]) == 768
            fp = emb_data["fingerprint"]
            assert fp["embedder_model"] == "ollama/nomic-embed-text"
            assert fp["dimension"] == 768
            assert fp["modality"] == Modality.TEXT.value


class TestLanceDBStore:
    @pytest.mark.asyncio
    async def test_lancedb_store_contract(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            store = LanceDBStore(uri=tmp_dir, table_name="test_chunks")
            rows = [
                {
                    "id": "c1",
                    "vector": [0.1, 0.2, 0.3],
                    "text": "First passage",
                    "asset_id": "hash1",
                    "modality": "text",
                },
                {
                    "id": "c2",
                    "vector": [0.9, 0.8, 0.7],
                    "text": "Second passage",
                    "asset_id": "hash2",
                    "modality": "text",
                },
            ]
            await store.upsert(rows)

            desc = await store.describe()
            assert desc.row_count == 2
            assert desc.dimension == 3

            results = await store.query([0.1, 0.2, 0.3], k=1)
            assert len(results) == 1
            assert results[0]["id"] == "c1"
            assert results[0]["text"] == "First passage"

            await store.delete({"id": "c1"})
            desc_after = await store.describe()
            assert desc_after.row_count == 1
