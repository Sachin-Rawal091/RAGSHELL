import assert from "node:assert/strict";
import test from "node:test";

import {
  appendChatTurnTokens,
  completeChatTurn,
  failChatTurn,
  resolveChatSubmitAction,
  resolveTopBarRunAction,
  shouldSubmitChatComposerKey,
  upsertChatTurnStart,
} from "../src/renderer/utils/chatUtils";
import type { ChatTurn } from "../src/renderer/types";

test("chatUtils maintains multi-turn history, streams tokens, hydrates cached answer, and preserves errors", () => {
  let turns: ChatTurn[] = [];
  turns = upsertChatTurnStart(turns, "run-1", "What is Ragshell?", 100);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].status, "streaming");

  turns = appendChatTurnTokens(turns, "run-1", "Ragshell is ");
  turns = appendChatTurnTokens(turns, "run-1", "a local RAG builder.");
  turns = completeChatTurn(turns, "run-1", {
    answer: "ignored because streamed",
    sourcesCount: 3,
    cachedCount: 1,
    durationMs: 420,
  });

  assert.equal(turns[0].answer, "Ragshell is a local RAG builder.");
  assert.equal(turns[0].status, "done");
  assert.equal(turns[0].sourcesCount, 3);
  assert.equal(turns[0].cachedCount, 1);

  // Follow-up turn stays appended after turn 1 and hydrates cached answer when unstreamed
  turns = upsertChatTurnStart(turns, "run-2", "How does compare mode work?", 200);
  turns = completeChatTurn(turns, "run-2", {
    answer: "Compare runs variants A and B side by side.",
    sourcesCount: 2,
    cachedCount: 4,
    durationMs: 12,
  });
  assert.equal(turns.length, 2);
  assert.equal(turns[1].query, "How does compare mode work?");
  assert.equal(turns[1].answer, "Compare runs variants A and B side by side.");

  // Failing turn preserves earlier turns and prevents finished from overwriting error status
  turns = upsertChatTurnStart(turns, "run-3", "Bad call", 300);
  turns = appendChatTurnTokens(turns, "run-3", "Partial ");
  turns = failChatTurn(turns, "run-3", "Unsupported parameter");
  turns = completeChatTurn(turns, "run-3", { status: "done", durationMs: 50 });
  assert.equal(turns[2].status, "error");
  assert.equal(turns[2].error, "Unsupported parameter");
  assert.equal(turns[2].answer, "Partial ");

  // Rerun / retry replaces target turn in place with a new runId without duplicating bubbles
  turns = upsertChatTurnStart(turns, "run-4", "Bad call", 400, "run-3");
  assert.equal(turns.length, 3);
  assert.equal(turns[2].runId, "run-4");
  assert.equal(turns[2].status, "streaming");
  assert.equal(turns[2].error, null);
  assert.equal(turns[2].answer, "");
  turns = completeChatTurn(turns, "run-4", {
    answer: "Recovered cleanly",
    sourcesCount: 1,
    cachedCount: 2,
    durationMs: 95,
  });
  assert.equal(turns[2].status, "done");
  assert.equal(turns[2].answer, "Recovered cleanly");
});

test("shouldSubmitChatComposerKey handles Enter, Shift+Enter, modifiers, and IME composition", () => {
  assert.equal(shouldSubmitChatComposerKey({ key: "Enter" }), true);
  assert.equal(shouldSubmitChatComposerKey({ key: "Enter", shiftKey: true }), false);
  assert.equal(shouldSubmitChatComposerKey({ key: "Enter", ctrlKey: true }), false);
  assert.equal(shouldSubmitChatComposerKey({ key: "Enter", isComposing: true }), false);
  assert.equal(shouldSubmitChatComposerKey({ key: "Enter", keyCode: 229 }), false);
  assert.equal(shouldSubmitChatComposerKey({ key: "Enter", repeat: true }), false);
  assert.equal(shouldSubmitChatComposerKey({ key: "a" }), false);
});

test("resolveTopBarRunAction runs on builder canvas without redirecting to chat or inventing a dummy query", () => {
  assert.deepEqual(
    resolveTopBarRunAction({
      graphMode: "query",
      runSnapshotQuery: "",
      latestTurnQuery: "",
    }),
    {
      viewMode: "builder",
      shouldExecute: true,
      queryText: "",
    }
  );

  assert.deepEqual(
    resolveTopBarRunAction({
      graphMode: "query",
      runSnapshotQuery: "   ",
      latestTurnQuery: "Explain dense retrieval",
    }),
    {
      viewMode: "builder",
      shouldExecute: true,
      queryText: "Explain dense retrieval",
    }
  );

  assert.deepEqual(
    resolveTopBarRunAction({
      graphMode: "ingestion",
      runSnapshotQuery: "",
      latestTurnQuery: "",
    }),
    {
      viewMode: "builder",
      shouldExecute: true,
      queryText: "",
    }
  );

  // draftQuery takes priority over historical runSnapshotQuery / latestTurnQuery
  assert.deepEqual(
    resolveTopBarRunAction({
      graphMode: "query",
      draftQuery: "  New draft prompt  ",
      runSnapshotQuery: "Older query",
      latestTurnQuery: "Older turn",
    }),
    {
      viewMode: "builder",
      shouldExecute: true,
      queryText: "New draft prompt",
    }
  );
});

test("resolveChatSubmitAction replaces edited turn in place when editingTurnRunId is active", () => {
  const existingTurns: ChatTurn[] = [
    {
      runId: "run-1",
      query: "old query",
      answer: "old answer",
      status: "done",
      error: null,
      createdAt: 100,
    },
    {
      runId: "run-2",
      query: "second query",
      answer: "",
      status: "error",
      error: "boom",
      createdAt: 200,
    },
  ];

  // Submitting while editing updates that specific turn in place
  assert.deepEqual(
    resolveChatSubmitAction({
      inputQuery: "  updated query  ",
      editingTurnRunId: "run-2",
      chatTurns: existingTurns,
    }),
    {
      queryText: "updated query",
      replaceRunId: "run-2",
    }
  );

  // Submitting normally without an active edit appends a new turn
  assert.deepEqual(
    resolveChatSubmitAction({
      inputQuery: "fresh question",
      editingTurnRunId: null,
      chatTurns: existingTurns,
    }),
    {
      queryText: "fresh question",
    }
  );

  // Stale editingTurnRunId falls back safely to a new turn
  assert.deepEqual(
    resolveChatSubmitAction({
      inputQuery: "fresh question",
      editingTurnRunId: "missing-run",
      chatTurns: existingTurns,
    }),
    {
      queryText: "fresh question",
    }
  );
});
