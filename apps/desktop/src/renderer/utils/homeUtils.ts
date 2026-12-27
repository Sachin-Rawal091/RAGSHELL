import type { WorkflowTemplateSummary } from "../types";

export interface TemplateCardMeta {
  shortTitle: string;
  gradient: string;
  isIngestion: boolean;
  tagLabel: string;
  pipelineSteps: string[];
}

export interface HomePanelStateInput {
  loading: boolean;
  templatesCount: number;
  workflowsCount: number;
  filteredWorkflowsCount: number;
  searchQuery: string;
  templatesError: string | null;
  workflowsError: string | null;
}

export interface HomePanelState {
  templatesState: "loading" | "error" | "empty" | "ready";
  workflowsState: "loading" | "error" | "empty" | "filtered_empty" | "ready";
  bannerError: string | null;
  engineOffline: boolean;
}

/**
 * Map a template returned by GET /templates to its approved CSS gradient token,
 * concise display label, and pipeline indicator chips. No hardcoded hex values.
 */
export function getTemplateCardMeta(template: WorkflowTemplateSummary): TemplateCardMeta {
  const isIngestion = template.category === "ingestion";
  switch (template.id) {
    case "naive_rag":
      return {
        shortTitle: "Naive RAG",
        gradient: "var(--gradient-blue)",
        isIngestion: false,
        tagLabel: "vector_retriever",
        pipelineSteps: ["Query", "Embed", "Store", "LLM"],
      };
    case "hybrid_rerank":
      return {
        shortTitle: "Hybrid RAG + Rerank",
        gradient: "var(--gradient-green)",
        isIngestion: false,
        tagLabel: "hybrid_retriever",
        pipelineSteps: [],
      };
    case "hyde_rag":
      return {
        shortTitle: "HyDE RAG",
        gradient: "var(--gradient-olive)",
        isIngestion: false,
        tagLabel: "query_transform",
        pipelineSteps: [],
      };
    case "ingestion":
      return {
        shortTitle: "Ingestion",
        gradient: "var(--gradient-teal)",
        isIngestion: true,
        tagLabel: "folder_loader",
        pipelineSteps: [],
      };
    case "ingestion_token":
      return {
        shortTitle: "Token Ingestion",
        gradient: "var(--gradient-teal)",
        isIngestion: true,
        tagLabel: "token_chunker",
        pipelineSteps: [],
      };
    case "agentic_rag":
      return {
        shortTitle: "Agentic RAG",
        gradient: "var(--gradient-olive)",
        isIngestion: false,
        tagLabel: "loop_node",
        pipelineSteps: [],
      };
    default:
      return {
        shortTitle: template.name,
        gradient: isIngestion ? "var(--gradient-teal)" : "var(--gradient-blue)",
        isIngestion,
        tagLabel: isIngestion ? "ingestion" : "query",
        pipelineSteps: [],
      };
  }
}

/**
 * Derive independent UI states for Home's template gallery and saved workflows sidebar,
 * so partial failures keep working panels interactive.
 */
export function deriveHomePanelState(input: HomePanelStateInput): HomePanelState {
  if (input.loading) {
    return {
      templatesState: "loading",
      workflowsState: "loading",
      bannerError: null,
      engineOffline: false,
    };
  }

  const templatesState: HomePanelState["templatesState"] = input.templatesError
    ? "error"
    : input.templatesCount === 0
    ? "empty"
    : "ready";

  const hasQuery = input.searchQuery.trim().length > 0;
  const workflowsState: HomePanelState["workflowsState"] = input.workflowsError
    ? "error"
    : input.workflowsCount === 0
    ? "empty"
    : hasQuery && input.filteredWorkflowsCount === 0
    ? "filtered_empty"
    : "ready";

  const bannerError = input.templatesError || input.workflowsError || null;
  const engineOffline = Boolean(input.templatesError && input.workflowsError);

  return {
    templatesState,
    workflowsState,
    bannerError,
    engineOffline,
  };
}

/**
 * Format an ISO timestamp as a concise single-line relative label for compact sidebar rows.
 */
export function formatCompactRelativeTime(
  iso: string | null | undefined,
  nowMs = Date.now()
): string {
  if (!iso) return "Recently";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "Recently";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return "Yesterday";
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(parsed).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}
