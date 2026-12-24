import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  deriveHomePanelState,
  formatCompactRelativeTime,
  getTemplateCardMeta,
} from "../src/renderer/utils/homeUtils";
import type { WorkflowTemplateSummary } from "../src/renderer/types";

const SAMPLE_TEMPLATES: WorkflowTemplateSummary[] = [
  {
    id: "naive_rag",
    name: "Naive RAG (Dense Retrieval)",
    description: "Baseline dense vector retrieval with prompt template and streaming LLM.",
    category: "query",
  },
  {
    id: "hybrid_rerank",
    name: "Hybrid RAG + Reranker (RRF)",
    description: "Dense + BM25 RRF fusion paired with cross-score reranking.",
    category: "query",
  },
  {
    id: "hyde_rag",
    name: "HyDE RAG (Query Expansion)",
    description: "Hypothetical document query expansion for higher recall.",
    category: "query",
  },
  {
    id: "ingestion",
    name: "Document Ingestion Flow",
    description: "Load PDFs/Markdown, chunk recursively, embed and upsert into LanceDB.",
    category: "ingestion",
  },
  {
    id: "agentic_rag",
    name: "Agentic RAG (Retry Loop)",
    description: "Bounded retry loop and conditional router for iterative retrieval.",
    category: "query",
  },
];

test("getTemplateCardMeta maps all 5 backend templates to approved CSS gradient tokens", () => {
  const naive = getTemplateCardMeta(SAMPLE_TEMPLATES[0]);
  assert.equal(naive.gradient, "var(--gradient-blue)");
  assert.equal(naive.isIngestion, false);
  assert.deepEqual(naive.pipelineSteps, ["Query", "Embed", "Store", "LLM"]);

  const hybrid = getTemplateCardMeta(SAMPLE_TEMPLATES[1]);
  assert.equal(hybrid.gradient, "var(--gradient-green)");
  assert.equal(hybrid.tagLabel, "hybrid_retriever");

  const hyde = getTemplateCardMeta(SAMPLE_TEMPLATES[2]);
  assert.equal(hyde.gradient, "var(--gradient-olive)");
  assert.equal(hyde.tagLabel, "query_transform");

  const ingestion = getTemplateCardMeta(SAMPLE_TEMPLATES[3]);
  assert.equal(ingestion.gradient, "var(--gradient-teal)");
  assert.equal(ingestion.isIngestion, true);
  assert.equal(ingestion.tagLabel, "folder_loader");

  const agentic = getTemplateCardMeta(SAMPLE_TEMPLATES[4]);
  assert.equal(agentic.gradient, "var(--gradient-olive)");
  assert.equal(agentic.tagLabel, "loop_node");

  // Unknown future template falls back cleanly to CSS variables without hardcoded hex
  const custom = getTemplateCardMeta({
    id: "custom_pipeline",
    name: "Custom Pipeline",
    description: "User template",
    category: "query",
  });
  assert.match(custom.gradient, /^var\(--gradient-/);
  assert.equal(custom.shortTitle, "Custom Pipeline");
});

test("deriveHomePanelState distinguishes loading, empty, search-miss, partial error, and offline error", () => {
  assert.deepEqual(
    deriveHomePanelState({
      loading: true,
      templatesCount: 0,
      workflowsCount: 0,
      filteredWorkflowsCount: 0,
      searchQuery: "",
      templatesError: null,
      workflowsError: null,
    }),
    {
      templatesState: "loading",
      workflowsState: "loading",
      bannerError: null,
      engineOffline: false,
    }
  );

  // Empty zero state
  assert.deepEqual(
    deriveHomePanelState({
      loading: false,
      templatesCount: 0,
      workflowsCount: 0,
      filteredWorkflowsCount: 0,
      searchQuery: "",
      templatesError: null,
      workflowsError: null,
    }),
    {
      templatesState: "empty",
      workflowsState: "empty",
      bannerError: null,
      engineOffline: false,
    }
  );

  // Search miss with existing saved workflows
  assert.deepEqual(
    deriveHomePanelState({
      loading: false,
      templatesCount: 5,
      workflowsCount: 3,
      filteredWorkflowsCount: 0,
      searchQuery: "nonexistent",
      templatesError: null,
      workflowsError: null,
    }),
    {
      templatesState: "ready",
      workflowsState: "filtered_empty",
      bannerError: null,
      engineOffline: false,
    }
  );

  // Partial error: templates failed while saved workflows loaded
  const partial = deriveHomePanelState({
    loading: false,
    templatesCount: 0,
    workflowsCount: 2,
    filteredWorkflowsCount: 2,
    searchQuery: "",
    templatesError: "GET /templates failed — 503",
    workflowsError: null,
  });
  assert.equal(partial.templatesState, "error");
  assert.equal(partial.workflowsState, "ready");
  assert.equal(partial.bannerError, "GET /templates failed — 503");
  assert.equal(partial.engineOffline, false);

  // Full offline error
  const offline = deriveHomePanelState({
    loading: false,
    templatesCount: 0,
    workflowsCount: 0,
    filteredWorkflowsCount: 0,
    searchQuery: "",
    templatesError: "ECONNREFUSED 127.0.0.1:8000",
    workflowsError: "ECONNREFUSED 127.0.0.1:8000",
  });
  assert.equal(offline.templatesState, "error");
  assert.equal(offline.workflowsState, "error");
  assert.equal(offline.engineOffline, true);
});

test("formatCompactRelativeTime returns non-wrapping short labels", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  assert.equal(formatCompactRelativeTime("2026-12-21T11:59:45Z", now), "just now");
  assert.equal(formatCompactRelativeTime("2026-12-21T11:58:00Z", now), "2m ago");
  assert.equal(formatCompactRelativeTime("2026-12-21T11:00:00Z", now), "1h ago");
  assert.equal(formatCompactRelativeTime("2026-12-20T12:00:00Z", now), "Yesterday");
  assert.equal(formatCompactRelativeTime("2026-12-18T12:00:00Z", now), "3d ago");
  assert.equal(formatCompactRelativeTime("not-a-date", now), "Recently");
});

test("HomeScreen and reused SavedWorkflowsList contain zero hardcoded hex values and enforce theme contract", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const homePath = path.join(desktopRoot, "src/renderer/components/HomeScreen.tsx");
  const modalPath = path.join(desktopRoot, "src/renderer/components/WorkflowsModal.tsx");
  const cssPath = path.join(desktopRoot, "src/renderer/styles.css");

  const homeSrc = fs.readFileSync(homePath, "utf8");
  const modalSrc = fs.readFileSync(modalPath, "utf8");
  const cssSrc = fs.readFileSync(cssPath, "utf8");

  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  assert.equal(
    hexPattern.test(homeSrc),
    false,
    "HomeScreen.tsx must not contain hardcoded hex colors"
  );

  // WorkflowsModal must export reusable SavedWorkflowsList consumed by HomeScreen
  assert.match(modalSrc, /export const SavedWorkflowsList/);
  assert.match(homeSrc, /import\s*\{[^}]*SavedWorkflowsList[^}]*\}\s*from\s*["']\.\/WorkflowsModal["']/);

  // HomeScreen fetches templates from GET /templates helper (fetchTemplates)
  assert.match(homeSrc, /fetchTemplates/);

  // New design tokens + shadcn/ui dark theme variables must be declared in styles.css
  for (const token of [
    "--bg-primary: #141414",
    "--bg-secondary: #1D1D1D",
    "--bg-tertiary: #000000",
    "--surface-panel: #333333",
    "--surface-elevated: #292929",
    "--surface-hover: #3A3A3A",
    "--border-subtle: #3A3A3A",
    "--text-primary: #F5F5F5",
    "--text-secondary: #A3A3A3",
    "--text-muted: #737373",
    "--accent-primary: #D7FE66",
    "--accent-secondary: #C8E083",
    "--accent-hover: #C7EF55",
    "--status-success: #A8D86E",
    "--status-warning: #F6C156",
    "--status-error: #FA7979",
    "--status-info: #A56FE6",
    "--gradient-blue:",
    "--gradient-green:",
    "--gradient-teal:",
    "--gradient-olive:",
    "--radius-card: 16px",
    "--radius-panel: 20px",
    "--background: var(--bg-primary)",
    "--foreground: var(--text-primary)",
    "--primary: var(--accent-primary)",
    "--primary-foreground: var(--bg-primary)",
    "--destructive: var(--status-error)",
    "--ring: var(--accent-primary)",
  ]) {
    assert.ok(cssSrc.includes(token), `styles.css must define token: ${token}`);
  }
});
