import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

import {
  buildOpenDialogOptions,
  isAuthorizedIpcSender,
  resolveDefaultDirectory,
  resolveProjectRoot,
  validateSelectPathRequest,
} from "../src/main/pathDialog";
import {
  applyIngestionSourceSelection,
  extractSchemaFilters,
  extractSourcesFromNodeRuns,
  isStringArraySchema,
  parseSafeNumber,
  parseStringArrayInput,
  resolveDataTabDefaultPath,
  resolvePropertySchema,
} from "../src/renderer/utils/ingestionSource";
import type { NodeManifest } from "../src/renderer/types";

function makeManifests(): Record<string, NodeManifest> {
  return {
    folder_loader: {
      id: "folder_loader",
      category: "loader",
      inputs: [],
      outputs: [{ name: "documents", type: "Documents" }],
      config_schema: {
        type: "object",
        properties: {
          folder_path: { type: "string", format: "directory", default: "./data" },
          include_extensions: { type: "array", items: { type: "string" } },
        },
      },
      capabilities: ["pdf", "markdown", "text"],
    },
    file_loader: {
      id: "file_loader",
      category: "loader",
      inputs: [],
      outputs: [{ name: "documents", type: "Documents" }],
      config_schema: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            format: "file",
            default: "./data/document.pdf",
            filters: [
              { name: "Documents", extensions: ["pdf", "txt", "md"] },
              { name: "All Files", extensions: ["*"] },
            ],
          },
        },
      },
      capabilities: ["pdf", "markdown", "text"],
    },
    recursive_chunker: {
      id: "recursive_chunker",
      category: "chunker",
      inputs: [{ name: "documents", type: "Documents" }],
      outputs: [{ name: "chunks", type: "Chunks" }],
      config_schema: {},
      capabilities: [],
    },
    litellm_embedder: {
      id: "litellm_embedder",
      category: "embedder",
      inputs: [{ name: "chunks", type: "Chunks" }],
      outputs: [{ name: "embeddings", type: "Embeddings" }],
      config_schema: {},
      capabilities: [],
    },
    lancedb_store: {
      id: "lancedb_store",
      category: "store",
      inputs: [{ name: "chunks", type: "Chunks" }],
      outputs: [{ name: "context", type: "Context" }],
      config_schema: {},
      capabilities: [],
    },
  };
}

test("resolveProjectRoot locates repo root authoritatively from nested paths", () => {
  const desktopDir = path.resolve(__dirname, "../../..");
  const root = resolveProjectRoot([path.join(desktopDir, "dist-electron")]);
  assert.ok(fs.existsSync(path.join(root, "pyproject.toml")));
  assert.ok(fs.existsSync(path.join(root, "engine")));
});

test("resolveDefaultDirectory handles relative ./data and nearest-existing-ancestor fallback", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ragshell-path-test-"));
  try {
    const existingSub = path.join(tmpRoot, "docs");
    fs.mkdirSync(existingSub, { recursive: true });
    const sampleFile = path.join(existingSub, "sample.pdf");
    fs.writeFileSync(sampleFile, "pdf");

    // Nonexistent relative ./data walks up to tmpRoot
    assert.equal(resolveDefaultDirectory("./data", tmpRoot), tmpRoot);

    // Nonexistent nested folder walks up to nearest existing parent directory
    assert.equal(
      resolveDefaultDirectory(path.join(existingSub, "missing", "deep"), tmpRoot),
      existingSub
    );

    // Existing file path resolves to its parent directory
    assert.equal(resolveDefaultDirectory(sampleFile, tmpRoot), existingSub);

    // Existing relative directory resolves accurately
    assert.equal(resolveDefaultDirectory("./docs", tmpRoot), existingSub);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("validateSelectPathRequest validates mode, defaultPath, title, and optional filters", () => {
  const validDir = validateSelectPathRequest({ mode: "directory", defaultPath: "./data" });
  assert.equal(validDir.ok, true);

  const validFile = validateSelectPathRequest({
    mode: "file",
    filters: [{ name: "Docs", extensions: [".pdf", "md", "*"] }],
  });
  assert.equal(validFile.ok, true);
  if (validFile.ok) {
    assert.deepEqual(validFile.value.filters?.[0].extensions, ["pdf", "md", "*"]);
  }

  assert.equal(validateSelectPathRequest(null).ok, false);
  assert.equal(validateSelectPathRequest({ mode: "invalid" }).ok, false);
  assert.equal(validateSelectPathRequest({ mode: "file", defaultPath: "bad\0path" }).ok, false);
  assert.equal(
    validateSelectPathRequest({ mode: "file", filters: [{ name: "", extensions: ["pdf"] }] }).ok,
    false
  );
  assert.equal(
    validateSelectPathRequest({ mode: "file", filters: [{ name: "Bad", extensions: ["../exe"] }] }).ok,
    false
  );
});

test("buildOpenDialogOptions sets platform-aware properties and optional filters", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ragshell-dlg-test-"));
  try {
    const winDirOpts = buildOpenDialogOptions({ mode: "directory" }, tmpRoot, "win32");
    assert.deepEqual(winDirOpts.properties, ["openDirectory"]);

    const macDirOpts = buildOpenDialogOptions({ mode: "directory" }, tmpRoot, "darwin");
    assert.deepEqual(macDirOpts.properties, ["openDirectory", "createDirectory"]);

    const fileNoFilterOpts = buildOpenDialogOptions({ mode: "file" }, tmpRoot, "linux");
    assert.deepEqual(fileNoFilterOpts.properties, ["openFile"]);
    assert.equal(fileNoFilterOpts.filters, undefined);

    const fileWithFilters = buildOpenDialogOptions(
      { mode: "file", filters: [{ name: "Audio", extensions: ["mp3", "wav"] }] },
      tmpRoot,
      "win32"
    );
    assert.deepEqual(fileWithFilters.filters, [{ name: "Audio", extensions: ["mp3", "wav"] }]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("isAuthorizedIpcSender rejects unknown senders or unexpected origins", () => {
  const authorizedAppSender = { getURL: () => "app://bundle/index.html" };
  const fakeWindow = {
    isDestroyed: () => false,
    webContents: authorizedAppSender,
  };
  assert.equal(isAuthorizedIpcSender(authorizedAppSender as any, fakeWindow as any), true);

  const fileOriginSender = { getURL: () => "file:///D:/Ragshell/apps/desktop/dist/index.html" };
  assert.equal(isAuthorizedIpcSender(fileOriginSender as any, fakeWindow as any), false);

  const devSender = { getURL: () => "http://localhost:5173/" };
  const devWindow = { isDestroyed: () => false, webContents: devSender };
  assert.equal(
    isAuthorizedIpcSender(devSender as any, devWindow as any, "http://localhost:5173"),
    true
  );

  const rogueSender = { getURL: () => "https://evil.example.com" };
  assert.equal(isAuthorizedIpcSender(rogueSender as any, fakeWindow as any), false);
  assert.equal(isAuthorizedIpcSender(authorizedAppSender as any, null), false);
});

test("string array guards restrict array UI editing to string-item arrays", () => {
  assert.equal(isStringArraySchema({ type: "array", items: { type: "string" } }), true);
  assert.equal(isStringArraySchema({ type: "array", items: { type: "object" } }), false);
  assert.equal(isStringArraySchema({ type: "array" }), false);
  assert.equal(isStringArraySchema({ type: "string" }), false);

  assert.deepEqual(parseStringArrayInput(".pdf, .txt,  , .md "), [".pdf", ".txt", ".md"]);

  const manifests = makeManifests();
  const extracted = extractSchemaFilters(
    manifests.file_loader.config_schema.properties.file_path
  );
  assert.equal(extracted?.length, 2);
});

test("applyIngestionSourceSelection preserves query/ingestion graphs and updates single loader deterministically", () => {
  const manifests = makeManifests();
  const queryNodes = [
    { id: "q", type: "customNode", position: { x: 0, y: 0 }, data: { manifestId: "query_input", config: {} } },
  ];
  const queryEdges = [{ id: "qe1", source: "q", target: "out" }];

  // Switching from Query initializes ingestion graph with 1 folder_loader (f_load) and updates it
  const firstSwitch = applyIngestionSourceSelection({
    sourceType: "folder_loader",
    selectedPath: "D:\\Docs\\Policies",
    graphMode: "query",
    currentNodes: queryNodes as any,
    currentEdges: queryEdges as any,
    ingestionGraphState: { nodes: [], edges: [] },
    selectedNodeId: "q",
    manifests,
  });

  assert.equal(firstSwitch.nextGraphMode, "ingestion");
  assert.equal(firstSwitch.focusNodeId, "f_load");
  assert.deepEqual(firstSwitch.nextQueryGraphState, { nodes: queryNodes, edges: queryEdges });
  const updatedFolder = firstSwitch.nextNodes.find((n) => n.id === "f_load");
  assert.equal((updatedFolder?.data as any).config.folder_path, "D:\\Docs\\Policies");

  // Re-switching preserves pre-edited custom ingestionGraphState without rebuilding
  const customIngNodes = [
    ...firstSwitch.nextNodes,
    {
      id: "custom_note",
      type: "customNode",
      position: { x: 500, y: 400 },
      data: { manifestId: "recursive_chunker", config: { chunk_size: 999 } },
    },
  ];
  const secondSwitch = applyIngestionSourceSelection({
    sourceType: "file_loader",
    selectedPath: "D:\\Docs\\spec.pdf",
    graphMode: "query",
    currentNodes: queryNodes as any,
    currentEdges: queryEdges as any,
    ingestionGraphState: { nodes: customIngNodes as any, edges: firstSwitch.nextEdges },
    selectedNodeId: null,
    manifests,
    idSuffix: "file1",
  });

  assert.ok(secondSwitch.nextNodes.some((n) => n.id === "custom_note"));
  const addedFileNode = secondSwitch.nextNodes.find((n) => n.id === secondSwitch.focusNodeId);
  assert.equal((addedFileNode?.data as any).manifestId, "file_loader");
  assert.equal((addedFileNode?.data as any).config.file_path, "D:\\Docs\\spec.pdf");
});

test("applyIngestionSourceSelection handles multiple loaders without ambiguous mutation", () => {
  const manifests = makeManifests();
  const multiNodes = [
    {
      id: "fold_1",
      type: "customNode",
      position: { x: 80, y: 150 },
      data: { manifestId: "folder_loader", manifest: manifests.folder_loader, config: { folder_path: "D:\\A" } },
    },
    {
      id: "fold_2",
      type: "customNode",
      position: { x: 80, y: 300 },
      data: { manifestId: "folder_loader", manifest: manifests.folder_loader, config: { folder_path: "D:\\B" } },
    },
  ];

  // When multiple loaders exist and none is selected, create a new loader instead of mutating A or B
  const noneSelected = applyIngestionSourceSelection({
    sourceType: "folder_loader",
    selectedPath: "D:\\C",
    graphMode: "ingestion",
    currentNodes: multiNodes as any,
    currentEdges: [],
    ingestionGraphState: { nodes: [], edges: [] },
    selectedNodeId: null,
    manifests,
    idSuffix: "new3",
  });

  assert.equal(noneSelected.nextNodes.length, 3);
  assert.equal(noneSelected.focusNodeId, "fold_new3");
  assert.equal((noneSelected.nextNodes[0].data as any).config.folder_path, "D:\\A");
  assert.equal((noneSelected.nextNodes[1].data as any).config.folder_path, "D:\\B");
  assert.equal((noneSelected.nextNodes[2].data as any).config.folder_path, "D:\\C");

  // When one of multiple loaders IS selected, update only the selected one
  const oneSelected = applyIngestionSourceSelection({
    sourceType: "folder_loader",
    selectedPath: "D:\\B-updated",
    graphMode: "ingestion",
    currentNodes: multiNodes as any,
    currentEdges: [],
    ingestionGraphState: { nodes: [], edges: [] },
    selectedNodeId: "fold_2",
    manifests,
  });

  assert.equal(oneSelected.nextNodes.length, 2);
  assert.equal(oneSelected.focusNodeId, "fold_2");
  assert.equal((oneSelected.nextNodes[0].data as any).config.folder_path, "D:\\A");
  assert.equal((oneSelected.nextNodes[1].data as any).config.folder_path, "D:\\B-updated");

  // Default path hint reflects selected loader
  assert.equal(
    resolveDataTabDefaultPath(
      "folder_loader",
      "ingestion",
      multiNodes as any,
      { nodes: [], edges: [] },
      "fold_2"
    ),
    "D:\\B"
  );
});

test("resolvePropertySchema unwraps Pydantic anyOf nullable types and parseSafeNumber rejects NaN", () => {
  const apiBase = resolvePropertySchema({
    anyOf: [{ type: "string" }, { type: "null" }],
    default: null,
    description: "Custom endpoint",
    title: "Api Base",
  });
  assert.equal(apiBase.type, "string");
  assert.equal(apiBase.nullable, true);
  assert.equal(apiBase.description, "Custom endpoint");

  const maxTokens = resolvePropertySchema({
    anyOf: [{ type: "integer" }, { type: "null" }],
    default: null,
  });
  assert.equal(maxTokens.type, "integer");
  assert.equal(maxTokens.nullable, true);

  assert.equal(parseSafeNumber("", false), undefined);
  assert.equal(parseSafeNumber("abc", true), undefined);
  assert.equal(parseSafeNumber("0.25", false), 0.25);
  assert.equal(parseSafeNumber("10", true), 10);
});

test("extractSourcesFromNodeRuns finds retrieved/reranked context regardless of node_id naming", () => {
  const runs = [
    { node_id: "q", outputs: JSON.stringify({ query: "hello" }) },
    { node_id: "vect_abc123", outputs: JSON.stringify({ context: [{ id: "c1", text: "dense" }] }) },
    { node_id: "rera_xyz789", outputs: JSON.stringify({ context: [{ id: "c2", text: "reranked" }] }) },
    { node_id: "llm", outputs: JSON.stringify({ answer: "done" }) },
  ];
  const sources = extractSourcesFromNodeRuns(runs);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].id, "c2");
});
