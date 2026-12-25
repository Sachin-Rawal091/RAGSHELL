import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  resolveChatSubmitAction,
  shouldSubmitChatComposerKey,
} from "../src/renderer/utils/chatUtils";
import type { ChatTurn } from "../src/renderer/types";

test("characterization: chat submit preserves edit-in-place and new-turn routing", () => {
  const turns: ChatTurn[] = [
    {
      runId: "r1",
      query: "What is RRF?",
      answer: "Reciprocal Rank Fusion.",
      status: "done",
      createdAt: 1,
    },
  ];

  assert.deepEqual(
    resolveChatSubmitAction({
      inputQuery: "   ",
      editingTurnRunId: null,
      chatTurns: turns,
    }),
    null
  );

  assert.deepEqual(
    resolveChatSubmitAction({
      inputQuery: "Follow up question",
      editingTurnRunId: null,
      chatTurns: turns,
    }),
    { queryText: "Follow up question" }
  );

  assert.deepEqual(
    resolveChatSubmitAction({
      inputQuery: "Updated RRF question",
      editingTurnRunId: "r1",
      chatTurns: turns,
    }),
    { queryText: "Updated RRF question", replaceRunId: "r1" }
  );

  assert.equal(shouldSubmitChatComposerKey({ key: "Enter", shiftKey: false }), true);
  assert.equal(shouldSubmitChatComposerKey({ key: "Enter", shiftKey: true }), false);
});

test("characterization: RunView preserves required contracts, pinned launch error, tab order, and features", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const src = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/RunView.tsx"),
    "utf8"
  );

  // Required exported component & core handlers/props
  assert.match(src, /export const RunView:/);
  assert.match(src, /onBackToBuilder/);
  assert.match(src, /onSendQuery/);
  assert.match(src, /onRunIngestion/);
  assert.match(src, /onCancelRun/);
  assert.match(src, /onSwitchToIngestionAndReindex/);
  assert.match(src, /onOpenCompare/);
  assert.match(src, /activeTab/);
  assert.match(src, /draftQuery/);
  assert.match(src, /composerFocusSeq/);

  // Tab order must remain Answer/Chat/Activity -> Sources -> Trace
  const answerIdx = src.indexOf('aria-selected={activeTab === "answer"}');
  const sourcesIdx = src.indexOf('aria-selected={activeTab === "sources"}');
  const traceIdx = src.indexOf('aria-selected={activeTab === "trace"}');
  assert.ok(answerIdx >= 0 && sourcesIdx >= 0 && traceIdx >= 0, "All three tab aria-selected checks must exist");
  assert.ok(answerIdx < sourcesIdx && sourcesIdx < traceIdx, "Tab order must be Answer, Sources, Trace");

  // Features that must remain reachable
  assert.match(src, /Back to builder|Builder/);
  assert.match(src, /purgeRuns|PurgeRunsDrawer/);
  const purgeDrawerSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/PurgeRunsDrawer.tsx"),
    "utf8"
  );
  assert.match(purgeDrawerSrc, /purgeRuns/);
  assert.match(src, /isEmbeddingMismatchMessage/);
  assert.match(src, /extractSourceCitation/);
  assert.match(src, /isSnapshotStale/);
  assert.match(src, /launchStatusNote/);
  // launchStatusNote must stay pinned OUTSIDE the scrollable container (above footer)
  const scrollRefIdx = src.indexOf("ref={scrollContainerRef}");
  const launchNoteIdx = src.indexOf("{launchStatusNote &&");
  assert.ok(
    launchNoteIdx > scrollRefIdx,
    "launchStatusNote alert must remain pinned outside the scroll container"
  );
});

test("regression: RunView Rerun actions always bypass node cache", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const src = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/RunView.tsx"),
    "utf8"
  );
  assert.match(
    src,
    /onSendQuery\(trimmed,\s*\{\s*bypassCache:\s*true,\s*replaceRunId:\s*turn\.runId\s*\}\)/
  );
  assert.doesNotMatch(src, /triggerActiveQuery\(false\)/);
  assert.match(
    src,
    /graphMode === "ingestion"\s*\?\s*onRunIngestion\?\.\(true\)\s*:\s*triggerActiveQuery\(true\)/
  );
});
