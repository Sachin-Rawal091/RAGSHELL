import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildUnsavedDialogSpec,
  resolveUnloadDialogAction,
  sanitizeUnsavedStateSnapshot,
} from "../src/main/securityUtils";
import { computePerModeDirty } from "../src/renderer/utils/historyUtils";
import {
  filterComparableTemplates,
  filterComparableWorkflows,
  formatTemplateOptionLabel,
  formatWorkflowOptionLabel,
  getDisallowedComparisonRefReason,
} from "../src/renderer/utils/comparisonWorkflowUtils";
import type { WorkflowSummary, WorkflowTemplateSummary } from "../src/renderer/types";

describe("context-aware unsaved changes protection", () => {
  it("tracks dirty state independently per Builder mode", () => {
    const clean = computePerModeDirty({
      activeMode: "query",
      activeSignature: "q1",
      inactiveSignature: "i1",
      savedSignatures: { query: "q1", ingestion: "i1" },
      activeNameDirty: false,
    });
    assert.deepEqual(clean, { queryDirty: false, ingestionDirty: false, anyDirty: false });

    const ingOnly = computePerModeDirty({
      activeMode: "query",
      activeSignature: "q1",
      inactiveSignature: "i2",
      savedSignatures: { query: "q1", ingestion: "i1" },
      activeNameDirty: false,
    });
    assert.deepEqual(ingOnly, { queryDirty: false, ingestionDirty: true, anyDirty: true });

    const both = computePerModeDirty({
      activeMode: "ingestion",
      activeSignature: "i2",
      inactiveSignature: "q2",
      savedSignatures: { query: "q1", ingestion: "i1" },
      activeNameDirty: false,
    });
    assert.deepEqual(both, { queryDirty: true, ingestionDirty: true, anyDirty: true });

    const renamedOnly = computePerModeDirty({
      activeMode: "query",
      activeSignature: "q1",
      inactiveSignature: "i1",
      savedSignatures: { query: "q1", ingestion: "i1" },
      activeNameDirty: true,
    });
    assert.deepEqual(renamedOnly, { queryDirty: true, ingestionDirty: false, anyDirty: true });
  });

  it("builds context-aware dialog copy and Return to Builder action outside Builder", () => {
    const cmpSpec = buildUnsavedDialogSpec({
      page: "compare",
      queryDirty: false,
      ingestionDirty: true,
      activeMode: "query",
      workflowName: "My Flow",
    });
    assert.equal(cmpSpec.showReturnToBuilder, true);
    assert.equal(cmpSpec.targetMode, "ingestion");
    assert.match(cmpSpec.message, /Ingestion canvas/);
    assert.match(cmpSpec.detail, /Workflow Comparison/);
    assert.deepEqual(cmpSpec.buttons, ["Close Without Saving", "Return to Builder", "Stay Here"]);
    assert.equal(resolveUnloadDialogAction(0, true), "close");
    assert.equal(resolveUnloadDialogAction(1, true), "return_to_builder");
    assert.equal(resolveUnloadDialogAction(2, true), "stay");

    const homeBothSpec = buildUnsavedDialogSpec({
      page: "home",
      queryDirty: true,
      ingestionDirty: true,
      activeMode: "query",
      workflowName: "Shared",
    });
    assert.match(homeBothSpec.message, /Query and Ingestion canvases/);
    assert.match(homeBothSpec.detail, /Home/);
    assert.equal(homeBothSpec.targetMode, "query");

    const builderSpec = buildUnsavedDialogSpec({
      page: "builder",
      queryDirty: true,
      ingestionDirty: false,
      activeMode: "query",
      workflowName: "Active",
    });
    assert.equal(builderSpec.showReturnToBuilder, false);
    assert.deepEqual(builderSpec.buttons, ["Close Without Saving", "Stay & Keep Editing"]);
    assert.equal(resolveUnloadDialogAction(0, false), "close");
    assert.equal(resolveUnloadDialogAction(1, false), "stay");

    assert.equal(sanitizeUnsavedStateSnapshot(null), null);
    assert.equal(
      sanitizeUnsavedStateSnapshot({ page: "bogus", ingestionDirty: 1 })?.page,
      "builder"
    );
  });

  it("wires Main IPC and Renderer listener without duplicate dialogs", () => {
    const root = process.cwd();
    const mainSrc = fs.readFileSync(path.join(root, "src/main/main.ts"), "utf8");
    const appSrc = fs.readFileSync(path.join(root, "src/renderer/App.tsx"), "utf8");
    assert.match(mainSrc, /buildUnsavedDialogSpec/);
    assert.match(mainSrc, /update-unsaved-state/);
    assert.match(mainSrc, /navigate-to-builder/);
    assert.match(appSrc, /updateUnsavedState/);
    assert.match(appSrc, /onNavigateToBuilder/);
  });
});

describe("comparison workflow mode filtering", () => {
  const workflows: WorkflowSummary[] = [
    {
      id: "wf_q",
      name: "Ingestion Looking Name",
      mode: "query",
      updated_at: "2026-12-27T00:00:00Z",
    },
    {
      id: "wf_ing",
      name: "Hybrid RAG + Reranker (RRF)",
      mode: "ingestion",
      updated_at: "2026-12-27T00:00:00Z",
    },
  ];
  const templates: WorkflowTemplateSummary[] = [
    { id: "naive_rag", name: "Naive RAG", description: "", category: "query" },
    { id: "ingestion", name: "Document Ingestion", description: "", category: "ingestion" },
    { id: "ingestion_token", name: "Token Ingestion", description: "", category: "ingestion" },
  ];

  it("filters strictly by explicit mode/category rather than workflow name", () => {
    const qWfs = filterComparableWorkflows(workflows);
    assert.deepEqual(
      qWfs.map((w) => w.id),
      ["wf_q"]
    );
    assert.equal(formatWorkflowOptionLabel(qWfs[0]), "Ingestion Looking Name (Saved · query)");

    const qTpls = filterComparableTemplates(templates);
    assert.deepEqual(
      qTpls.map((t) => t.id),
      ["naive_rag"]
    );
    assert.equal(formatTemplateOptionLabel(qTpls[0]), "Naive RAG (Template · query)");
  });

  it("rejects ingestion deep-link refs clearly", () => {
    assert.equal(getDisallowedComparisonRefReason("saved:wf_q", workflows, templates), null);
    assert.equal(
      getDisallowedComparisonRefReason("template:naive_rag", workflows, templates),
      null
    );
    assert.match(
      getDisallowedComparisonRefReason("saved:wf_ing", workflows, templates) ?? "",
      /ingestion/i
    );
    assert.match(
      getDisallowedComparisonRefReason("wf_ing", workflows, templates) ?? "",
      /ingestion/i
    );
    assert.match(
      getDisallowedComparisonRefReason("template:ingestion_token", workflows, templates) ?? "",
      /ingestion/i
    );
  });
});
