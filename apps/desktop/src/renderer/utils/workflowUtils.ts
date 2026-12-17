import type { WorkflowSummary, WorkflowTemplateSummary } from "../types";

export const DEFAULT_WORKFLOW_NAMES: Record<"query" | "ingestion", string> = {
  query: "Untitled RAG Flow",
  ingestion: "Untitled Ingestion Flow",
};

/**
 * Normalize a user-entered workflow name, falling back safely if empty/whitespace-only.
 */
export function normalizeWorkflowName(
  raw: string,
  fallback = DEFAULT_WORKFLOW_NAMES.query
): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) {
    return fallback.trim() || DEFAULT_WORKFLOW_NAMES.query;
  }
  return collapsed.slice(0, 120);
}

/**
 * Format an ISO timestamp as a concise human-readable relative label for workflow cards.
 */
export function formatWorkflowUpdatedTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "Updated recently";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "Updated recently";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "Updated just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Updated ${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `Updated ${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `Updated ${diffDay}d ago`;
  return `Updated ${new Date(parsed).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  })}`;
}

/**
 * Filter saved workflows case-insensitively by name, mode, or id.
 */
export function filterWorkflowSummaries(
  items: WorkflowSummary[],
  query: string
): WorkflowSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter(
    (wf) =>
      wf.name.toLowerCase().includes(q) ||
      wf.mode.toLowerCase().includes(q) ||
      wf.id.toLowerCase().includes(q)
  );
}

/**
 * Filter workflow templates case-insensitively by name, category, or description.
 */
export function filterWorkflowTemplates(
  items: WorkflowTemplateSummary[],
  query: string
): WorkflowTemplateSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter(
    (tpl) =>
      tpl.name.toLowerCase().includes(q) ||
      tpl.category.toLowerCase().includes(q) ||
      tpl.description.toLowerCase().includes(q)
  );
}
