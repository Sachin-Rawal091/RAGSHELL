import type { WorkflowSummary, WorkflowTemplateSummary } from "../types";

export function filterComparableWorkflows(savedWorkflows: WorkflowSummary[]): WorkflowSummary[] {
  return savedWorkflows.filter(
    (wf) => String(wf.mode || "").trim().toLowerCase() === "query"
  );
}

export function filterComparableTemplates(
  templates: WorkflowTemplateSummary[]
): WorkflowTemplateSummary[] {
  return templates.filter(
    (tpl) => String(tpl.category || "").trim().toLowerCase() === "query"
  );
}

export function formatWorkflowOptionLabel(wf: WorkflowSummary): string {
  const mode = String(wf.mode || "query").trim().toLowerCase();
  return `${wf.name} (Saved · ${mode})`;
}

export function formatTemplateOptionLabel(tpl: WorkflowTemplateSummary): string {
  const category = String(tpl.category || "query").trim().toLowerCase();
  return `${tpl.name} (Template · ${category})`;
}

export function getDisallowedComparisonRefReason(
  ref: string,
  savedWorkflows: WorkflowSummary[],
  templates: WorkflowTemplateSummary[]
): string | null {
  const clean = String(ref || "").trim();
  if (!clean) return null;

  if (clean.startsWith("template:")) {
    const tid = clean.slice("template:".length).trim();
    const tpl = templates.find((t) => t.id === tid);
    if (tpl && String(tpl.category || "").trim().toLowerCase() !== "query") {
      return `Template '${tpl.name}' is an '${tpl.category}' pipeline and cannot be compared. Comparison only supports query workflows.`;
    }
    return null;
  }

  const savedId = clean.startsWith("saved:") ? clean.slice("saved:".length).trim() : clean;
  const wf = savedWorkflows.find((w) => w.id === savedId);
  if (wf && String(wf.mode || "").trim().toLowerCase() !== "query") {
    return `Workflow '${wf.name}' is an '${wf.mode}' workflow and cannot be compared. Comparison only supports query workflows.`;
  }
  const tplFallback = templates.find((t) => t.id === clean);
  if (tplFallback && String(tplFallback.category || "").trim().toLowerCase() !== "query") {
    return `Template '${tplFallback.name}' is an '${tplFallback.category}' pipeline and cannot be compared. Comparison only supports query workflows.`;
  }
  return null;
}
