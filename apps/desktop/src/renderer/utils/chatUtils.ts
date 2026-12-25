import type { ChatTurn } from "../types";

/**
 * Append a new streaming turn for *runId* (or replace an existing turn in place).
 */
export function upsertChatTurnStart(
  turns: ChatTurn[],
  runId: string,
  query: string,
  createdAt = Date.now(),
  replaceRunId?: string
): ChatTurn[] {
  const nextTurn: ChatTurn = {
    runId,
    query,
    answer: "",
    status: "streaming",
    error: null,
    createdAt,
  };
  const matchId = replaceRunId || runId;
  const idx = turns.findIndex((t) => t.runId === matchId);
  if (idx === -1) {
    return [...turns, nextTurn];
  }
  const copy = [...turns];
  copy[idx] = nextTurn;
  return copy;
}

export const MAX_STREAM_TEXT_CHARS = 512_000;

/**
 * Append streamed tokens to the matching *runId* turn without mutating prior turns.
 */
export function appendChatTurnTokens(
  turns: ChatTurn[],
  runId: string,
  tokenChunk: string
): ChatTurn[] {
  if (!tokenChunk) return turns;
  const idx = turns.findIndex((t) => t.runId === runId);
  if (idx === -1) return turns;
  const target = turns[idx];
  if (target.answer.length >= MAX_STREAM_TEXT_CHARS) return turns;
  const remaining = MAX_STREAM_TEXT_CHARS - target.answer.length;
  const nextChunk = tokenChunk.length > remaining ? tokenChunk.slice(0, remaining) : tokenChunk;
  const copy = [...turns];
  copy[idx] = {
    ...target,
    answer: target.answer + nextChunk,
  };
  return copy;
}

/**
 * Finalize a turn after run completion (hydrating cached/final answer only when needed).
 */
export function completeChatTurn(
  turns: ChatTurn[],
  runId: string,
  patch: {
    answer?: string | null;
    status?: "done" | "error" | "cancelled";
    sourcesCount?: number;
    cachedCount?: number;
    durationMs?: number;
  }
): ChatTurn[] {
  const idx = turns.findIndex((t) => t.runId === runId);
  if (idx === -1) return turns;
  const target = turns[idx];
  const nextStatus =
    target.status === "error" || target.status === "cancelled"
      ? target.status
      : (patch.status ?? "done");
  const nextAnswer =
    target.answer.trim().length > 0
      ? target.answer
      : (patch.answer ?? target.answer);
  const copy = [...turns];
  copy[idx] = {
    ...target,
    answer: nextAnswer,
    status: nextStatus,
    sourcesCount: patch.sourcesCount ?? target.sourcesCount,
    cachedCount: patch.cachedCount ?? target.cachedCount,
    durationMs: patch.durationMs ?? target.durationMs,
  };
  return copy;
}

/**
 * Mark a turn as failed or cancelled while preserving any partial streamed text.
 */
export function failChatTurn(
  turns: ChatTurn[],
  runId: string,
  errorMessage: string,
  cancelled = false
): ChatTurn[] {
  const idx = turns.findIndex((t) => t.runId === runId);
  if (idx === -1) return turns;
  const target = turns[idx];
  const copy = [...turns];
  copy[idx] = {
    ...target,
    status: cancelled ? "cancelled" : "error",
    error: errorMessage,
  };
  return copy;
}

/**
 * Determine whether pressing Enter in the chat composer should submit the message
 * while respecting IME composition and Shift+Enter multiline editing.
 */
export function shouldSubmitChatComposerKey(evt: {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
}): boolean {
  if (evt.key !== "Enter") return false;
  if (evt.shiftKey || evt.ctrlKey || evt.metaKey || evt.altKey) return false;
  if (evt.isComposing || evt.keyCode === 229 || evt.repeat) return false;
  return true;
}

export interface TopBarRunDecision {
  viewMode: "builder" | "run";
  shouldExecute: boolean;
  queryText: string;
}

/**
 * Decide what clicking TopBar Run should do without falling back to a hardcoded dummy prompt
 * and without redirecting away from the Builder canvas to Chat.
 * Both ingestion and query workflows execute directly on the canvas (reusing any explicit
 * draft or prior query text when present, or passing an empty string otherwise).
 */
export function resolveTopBarRunAction(params: {
  graphMode: "query" | "ingestion";
  draftQuery?: string | null;
  runSnapshotQuery?: string | null;
  latestTurnQuery?: string | null;
}): TopBarRunDecision {
  if (params.graphMode === "ingestion") {
    return {
      viewMode: "builder",
      shouldExecute: true,
      queryText: "",
    };
  }
  const existingQuery =
    params.draftQuery?.trim() ||
    params.runSnapshotQuery?.trim() ||
    params.latestTurnQuery?.trim() ||
    "";
  return {
    viewMode: "builder",
    shouldExecute: true,
    queryText: existingQuery,
  };
}

export interface ChatSubmitDecision {
  queryText: string;
  replaceRunId?: string;
}

/**
 * Determine whether submitting the chat composer should update an active edited turn in place
 * or append a new conversation turn.
 */
export function resolveChatSubmitAction(params: {
  inputQuery: string;
  editingTurnRunId?: string | null;
  chatTurns: ChatTurn[];
}): ChatSubmitDecision | null {
  const trimmed = params.inputQuery.trim();
  if (!trimmed) return null;
  if (
    params.editingTurnRunId &&
    params.chatTurns.some((turn) => turn.runId === params.editingTurnRunId)
  ) {
    return {
      queryText: trimmed,
      replaceRunId: params.editingTurnRunId,
    };
  }
  return {
    queryText: trimmed,
  };
}
