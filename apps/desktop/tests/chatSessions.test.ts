import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { ChatMessageRecord, ChatSessionSummary } from "../src/renderer/types";
import {
  deriveSessionTitle,
  formatRelativeChatTime,
  groupSessionsByDate,
  shouldApplyMessageUpdate,
  toChatTurn,
} from "../src/renderer/utils/chatSessionUtils";

test("deriveSessionTitle cleans whitespace, markdown, and truncates cleanly", () => {
  assert.equal(deriveSessionTitle("   \n  "), "New chat");
  assert.equal(
    deriveSessionTitle("### **What** is `StandardIQ`?\nExplain briefly"),
    "What is StandardIQ? Explain briefly"
  );
  const long = deriveSessionTitle(
    "How does hybrid retrieval combine dense vector similarity search with BM25 lexical scoring inside Ragshell?",
    40
  );
  assert.ok(long.endsWith("..."));
  assert.ok(long.length <= 43);
});

test("groupSessionsByDate buckets sessions into Today, Yesterday, Previous 7 days, and Older", () => {
  const now = new Date(2026, 11, 27, 15, 0, 0).getTime(); // Dec 27, 2026 15:00 local
  const make = (id: string, dt: Date): ChatSessionSummary => ({
    id,
    workflow_id: "wf_a",
    workflow_name: "Hybrid",
    title: id,
    message_count: 1,
    last_message_preview: "",
    created_at: dt.toISOString(),
    updated_at: dt.toISOString(),
  });

  const groups = groupSessionsByDate(
    [
      make("today", new Date(2026, 11, 27, 9, 0, 0)),
      make("yesterday", new Date(2026, 11, 26, 20, 0, 0)),
      make("week", new Date(2026, 11, 23, 12, 0, 0)),
      make("older", new Date(2026, 11, 10, 12, 0, 0)),
    ],
    now
  );

  assert.deepEqual(
    groups.map((g) => [g.label, g.sessions.map((s) => s.id)]),
    [
      ["Today", ["today"]],
      ["Yesterday", ["yesterday"]],
      ["Previous 7 days", ["week"]],
      ["Older", ["older"]],
    ]
  );
});

test("toChatTurn preserves metadata and shouldApplyMessageUpdate enforces sessionId authority", () => {
  const msg: ChatMessageRecord = {
    id: "msg_1",
    session_id: "chat_a",
    run_id: "run_1",
    workflow_id: "wf_hybrid",
    workflow_name_snapshot: "Hybrid RAG",
    query: "Explain MMR",
    answer: "Maximal Marginal Relevance.",
    status: "interrupted",
    error: null,
    sources_count: 5,
    cached_count: 2,
    duration_ms: 840,
    trace_available: false,
    created_at: "2026-12-27T10:00:00.000Z",
    updated_at: "2026-12-27T10:00:01.000Z",
  };
  const turn = toChatTurn(msg);
  assert.equal(turn.messageId, "msg_1");
  assert.equal(turn.sessionId, "chat_a");
  assert.equal(turn.workflowId, "wf_hybrid");
  assert.equal(turn.workflowName, "Hybrid RAG");
  assert.equal(turn.traceAvailable, false);
  assert.equal(turn.status, "interrupted");
  assert.equal(turn.sourcesCount, 5);
  assert.equal(turn.cachedCount, 2);
  assert.equal(turn.durationMs, 840);

  assert.equal(shouldApplyMessageUpdate("chat_a", "chat_a"), true);
  assert.equal(shouldApplyMessageUpdate("chat_b", "chat_a"), false);
  assert.equal(shouldApplyMessageUpdate(null, "chat_a"), false);
});

test("ChatSessionSidebar uses theme CSS variables only and RunView separates Rerun from Edit", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const sidebarSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/ChatSessionSidebar.tsx"),
    "utf8"
  );
  const runViewSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/RunView.tsx"),
    "utf8"
  );
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(sidebarSrc), false);
  assert.equal(/dangerouslySetInnerHTML/.test(sidebarSrc), false);
  assert.match(runViewSrc, /onSendQuery\(trimmed,\s*\{\s*bypassCache:\s*true\s*\}\)/);
  assert.match(runViewSrc, /onToggleChatSidebar/);
  assert.match(runViewSrc, /onToggleChatInspector/);
  assert.doesNotMatch(runViewSrc, /Latest answer/);

  const now = new Date(2026, 11, 27, 15, 0, 0).getTime();
  assert.equal(formatRelativeChatTime(new Date(now - 15_000).toISOString(), now), "Just now");
  assert.equal(formatRelativeChatTime(new Date(now - 12 * 60_000).toISOString(), now), "12m");
  assert.equal(formatRelativeChatTime(new Date(now - 3 * 3600_000).toISOString(), now), "3h");
  assert.equal(formatRelativeChatTime(new Date(now - 86_400_000).toISOString(), now), "1d");
});

test("audit regressions: ConfigPanel hooks precede early return and ComparisonPage clears timeout", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const configSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/ConfigPanel.tsx"),
    "utf8"
  );
  const hookIdx = configSrc.indexOf("const hasKnowledgeBaseField = useMemo(");
  const earlyReturnIdx = configSrc.indexOf("if (!nodeId || !manifest) return null;");
  assert.ok(hookIdx > 0 && earlyReturnIdx > 0);
  assert.ok(
    hookIdx < earlyReturnIdx,
    "hasKnowledgeBaseField useMemo must run before early return null"
  );

  const cmpSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/ComparisonPage.tsx"),
    "utf8"
  );
  assert.doesNotMatch(cmpSrc, /setInterval\(/);
  assert.match(cmpSrc, /clearTimeout\(pollTimerRef\.current\)/);
  assert.match(cmpSrc, /setIsCancelling\(false\)/);
});
