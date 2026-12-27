import type { ChatMessageRecord, ChatSessionSummary, ChatTurn } from "../types";

export interface SessionDateGroup {
  label: "Today" | "Yesterday" | "Previous 7 days" | "Older";
  sessions: ChatSessionSummary[];
}

/**
 * Derive a short, readable thread title from the user's first prompt.
 */
export function deriveSessionTitle(firstQuery: string, maxLen = 48): string {
  const cleaned = String(firstQuery ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/^[#>*\-\d.)\s]+/, "")
    .replace(/[`*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "New chat";
  if (cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.55) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,:;.\-–—\s]+$/, "")}...`;
}

/**
 * Bucket sessions into familiar ChatGPT-style date sections using UTC-independent
 * local calendar day boundaries.
 */
export function groupSessionsByDate(
  sessions: ChatSessionSummary[],
  nowMs: number = Date.now()
): SessionDateGroup[] {
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const oneDayMs = 86_400_000;
  const startOfYesterday = startOfToday - oneDayMs;
  const startOfWeek = startOfToday - 7 * oneDayMs;

  const buckets: Record<SessionDateGroup["label"], ChatSessionSummary[]> = {
    Today: [],
    Yesterday: [],
    "Previous 7 days": [],
    Older: [],
  };

  for (const s of sessions) {
    const parsed = Date.parse(s.updated_at || s.created_at);
    if (!Number.isFinite(parsed) || parsed < startOfWeek) {
      buckets.Older.push(s);
    } else if (parsed >= startOfToday) {
      buckets.Today.push(s);
    } else if (parsed >= startOfYesterday) {
      buckets.Yesterday.push(s);
    } else {
      buckets["Previous 7 days"].push(s);
    }
  }

  const order: SessionDateGroup["label"][] = [
    "Today",
    "Yesterday",
    "Previous 7 days",
    "Older",
  ];
  return order
    .filter((label) => buckets[label].length > 0)
    .map((label) => ({ label, sessions: buckets[label] }));
}

/**
 * Convert a persisted SQLite chat_message record into a UI ChatTurn.
 */
export function toChatTurn(msg: ChatMessageRecord): ChatTurn {
  const ts = Date.parse(msg.created_at);
  return {
    runId: msg.run_id ?? `msg_${msg.id}`,
    messageId: msg.id,
    sessionId: msg.session_id,
    workflowId: msg.workflow_id,
    workflowName: msg.workflow_name_snapshot || undefined,
    traceAvailable: Boolean(msg.trace_available),
    query: msg.query,
    answer: msg.answer,
    status: msg.status,
    error: msg.error,
    sourcesCount: msg.sources_count,
    cachedCount: msg.cached_count,
    durationMs: msg.duration_ms ?? undefined,
    createdAt: Number.isFinite(ts) ? ts : Date.now(),
  };
}

/**
 * Authority guard: late updates from background runs may only mutate the visible
 * React turn list if the update belongs to the currently active chat session.
 */
export function shouldApplyMessageUpdate(
  activeSessionId: string | null,
  updateSessionId: string | null | undefined
): boolean {
  if (!activeSessionId || !updateSessionId) return false;
  return activeSessionId === updateSessionId;
}

/**
 * Compact relative timestamp for sidebar thread metadata (e.g. "Just now", "12m", "3h", "Yesterday").
 */
export function formatRelativeChatTime(isoTs: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(isoTs);
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return "1d";
  if (diffDay < 30) return `${diffDay}d`;
  return new Date(parsed).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
