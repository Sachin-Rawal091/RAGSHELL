import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_OPEN_SECTIONS,
  groupSchemaProperties,
  isConfigSectionOpen,
  toggleConfigSectionOpen,
} from "../src/renderer/utils/configSectionUtils";

test("groupSchemaProperties groups fields into Basics/Scoring/Filters/Advanced and never leaves Basics empty", () => {
  // Vector retriever (no `required` array in Pydantic schema)
  const vecGroups = groupSchemaProperties(
    {
      uri: { type: "string", default: ".ragshell/lancedb" },
      table_name: { type: "string", default: "default_table" },
      top_k: { type: "integer", default: 4 },
    },
    []
  );
  assert.deepEqual(
    vecGroups.map((g) => [g.id, g.entries.map(([k]) => k)]),
    [["basics", ["uri", "table_name", "top_k"]]]
  );

  // Hybrid retriever splits basics + scoring cleanly
  const hybridGroups = groupSchemaProperties(
    {
      top_k: { type: "integer", default: 4 },
      rrf_k: { type: "integer", default: 60 },
      dense_weight: { type: "number", default: 0.5 },
      sparse_weight: { type: "number", default: 0.5 },
    },
    []
  );
  assert.deepEqual(
    hybridGroups.map((g) => [g.id, g.entries.map(([k]) => k)]),
    [
      ["basics", ["top_k"]],
      ["scoring", ["rrf_k", "dense_weight", "sparse_weight"]],
    ]
  );

  // Schema with filters, advanced, and explicit x-ui-section hint
  const mixedGroups = groupSchemaProperties(
    {
      custom_req: { type: "string" },
      extensions: { type: "array" },
      timeout_sec: { type: "number" },
      special_opt: { type: "string", "x-ui-section": "scoring" },
    },
    ["custom_req"]
  );
  assert.deepEqual(
    mixedGroups.map((g) => [g.id, g.entries.map(([k]) => k)]),
    [
      ["basics", ["custom_req"]],
      ["scoring", ["special_opt"]],
      ["filters", ["extensions"]],
      ["advanced", ["timeout_sec"]],
    ]
  );

  // Node whose fields would all land in advanced promotes first group into basics so Basics is never empty
  const onlyAdvGroups = groupSchemaProperties(
    {
      timeout_sec: { type: "integer", default: 30 },
      max_retries: { type: "integer", default: 2 },
    },
    []
  );
  assert.equal(onlyAdvGroups[0].id, "basics");
  assert.deepEqual(
    onlyAdvGroups[0].entries.map(([k]) => k),
    ["timeout_sec", "max_retries"]
  );
});

test("section open/closed state defaults Basics open, others closed, and toggles immutably per node type", () => {
  assert.deepEqual(DEFAULT_OPEN_SECTIONS, {
    basics: true,
    scoring: false,
    filters: false,
    advanced: false,
  });

  const store0 = {};
  assert.equal(isConfigSectionOpen(store0, "vector_retriever", "basics"), true);
  assert.equal(isConfigSectionOpen(store0, "vector_retriever", "advanced"), false);

  const store1 = toggleConfigSectionOpen(store0, "vector_retriever", "advanced");
  assert.equal(isConfigSectionOpen(store1, "vector_retriever", "advanced"), true);
  // Independent per node type
  assert.equal(isConfigSectionOpen(store1, "litellm_llm", "advanced"), false);
  // Original store untouched
  assert.equal(isConfigSectionOpen(store0, "vector_retriever", "advanced"), false);

  // Collapsing basics persists per node type without affecting other nodes
  const store2 = toggleConfigSectionOpen(store1, "vector_retriever", "basics");
  assert.equal(isConfigSectionOpen(store2, "vector_retriever", "basics"), false);
  assert.equal(isConfigSectionOpen(store2, "litellm_llm", "basics"), true);
});

test("SchemaPrimitives and ConfigPanel contain zero hardcoded hex values and never persist fold state into config", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const primSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/SchemaPrimitives.tsx"),
    "utf8"
  );
  const cfgSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/ConfigPanel.tsx"),
    "utf8"
  );

  const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
  assert.equal(hexPattern.test(primSrc), false, "SchemaPrimitives.tsx must use CSS vars only");
  assert.equal(hexPattern.test(cfgSrc), false, "ConfigPanel.tsx must use CSS vars only");
  assert.match(primSrc, /export const CollapsibleSection/);
  assert.match(cfgSrc, /CollapsibleSection/);
  assert.match(cfgSrc, /groupSchemaProperties/);
  // Confirm onConfigChange is only invoked with field edits, never section UI state
  assert.equal(/sectionOpen|openSections/.test(cfgSrc.match(/onConfigChange\([^)]+\)/g)?.join(" ") || ""), false);
});
