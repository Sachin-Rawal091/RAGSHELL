import assert from "node:assert/strict";
import test from "node:test";

import { shouldAllowUnloadOnPrevent } from "../src/main/securityUtils";
import {
  formatSourceText,
  summarizeIndexStatus,
} from "../src/renderer/utils/sourceFormatters";
import {
  computeMultiModeDirty,
  shouldCoalesceHistoryEdit,
} from "../src/renderer/utils/historyUtils";
import { resolveSyncedConfigForProfileChange } from "../src/renderer/utils/providerHelpers";

test("shouldAllowUnloadOnPrevent opens close prompt result safely", () => {
  assert.equal(shouldAllowUnloadOnPrevent(0), true);
  assert.equal(shouldAllowUnloadOnPrevent(1), false);
});

test("formatSourceText renders redacted source markers safely without returning raw objects", () => {
  assert.equal(formatSourceText({ text: "plain snippet" }), "plain snippet");
  const redacted = formatSourceText({
    id: "c1",
    text: { __redacted__: true, sha256: "abcdef1234567890", bytes: 42 },
  });
  assert.equal(typeof redacted, "string");
  assert.match(redacted, /Redacted.*42 bytes.*abcdef123456/);
});

test("summarizeIndexStatus surfaces missing and legacy statuses instead of falling through to fresh", () => {
  assert.equal(summarizeIndexStatus([]), null);
  assert.equal(summarizeIndexStatus([{ status: "fresh" }]), "fresh");
  assert.equal(summarizeIndexStatus([{ status: "fresh" }, { status: "missing" }]), "missing");
  assert.equal(summarizeIndexStatus([{ status: "legacy" }]), "legacy");
  assert.equal(summarizeIndexStatus([{ status: "mismatch" }, { status: "missing" }]), "mismatch");
});

test("computeMultiModeDirty avoids false dirty state when toggling between unchanged query and ingestion modes", () => {
  const dirtyCleanSwitch = computeMultiModeDirty({
    activeMode: "ingestion",
    activeSignature: "ing-default",
    inactiveSignature: "query-default",
    savedSignatures: { query: "query-default", ingestion: "ing-default" },
  });
  assert.equal(dirtyCleanSwitch, false);

  const dirtyAfterInactiveEdit = computeMultiModeDirty({
    activeMode: "ingestion",
    activeSignature: "ing-default",
    inactiveSignature: "query-edited",
    savedSignatures: { query: "query-default", ingestion: "ing-default" },
  });
  assert.equal(dirtyAfterInactiveEdit, true);
});

test("shouldCoalesceHistoryEdit collapses rapid same-node typing edits within cooldown", () => {
  assert.equal(
    shouldCoalesceHistoryEdit(
      { nodeId: "llm", timestamp: 1000, structuralKey: "s1" },
      { nodeId: "llm", timestamp: 1300, structuralKey: "s1" }
    ),
    true
  );
  assert.equal(
    shouldCoalesceHistoryEdit(
      { nodeId: "llm", timestamp: 1000, structuralKey: "s1" },
      { nodeId: "llm", timestamp: 2500, structuralKey: "s1" }
    ),
    false
  );
  assert.equal(
    shouldCoalesceHistoryEdit(
      { nodeId: "llm", timestamp: 1000, structuralKey: "s1" },
      { nodeId: "ret", timestamp: 1100, structuralKey: "s1" }
    ),
    false
  );
});

test("resolveSyncedConfigForProfileChange uses explicit default_chat_model and respects custom endpoints", () => {
  const catalog = [
    {
      id: "gemini",
      label: "Google Gemini",
      kind: "cloud" as const,
      env_var: "GEMINI_API_KEY",
      alt_env_vars: [],
      default_base_url: null,
      supports_chat: true,
      supports_embeddings: true,
      model_prefix: "gemini",
      default_chat_model: "gemini/gemini-3.5-flash-lite",
      chat_models: ["gemini/gemini-3.5-flash", "gemini/gemini-3.5-flash-lite"],
      embedding_models: [],
    },
    {
      id: "openai_compatible",
      label: "Custom",
      kind: "custom" as const,
      env_var: "OPENAI_API_KEY",
      alt_env_vars: [],
      default_base_url: "http://127.0.0.1:1234/v1",
      supports_chat: true,
      supports_embeddings: true,
      model_prefix: "openai",
      default_chat_model: null,
      chat_models: ["openai/local-model"],
      embedding_models: [],
    },
  ];
  const profiles = [
    {
      id: "gemini_cloud",
      provider: "gemini",
      base_url: null,
      secret_ref: "provider_key:gemini_cloud",
      builtin: true,
      has_api_key: true,
      key_source: "keychain" as const,
    },
    {
      id: "my_custom",
      provider: "openai_compatible",
      base_url: "http://127.0.0.1:1234/v1",
      secret_ref: null,
      builtin: false,
      has_api_key: true,
      key_source: "local" as const,
    },
  ];
  const props = {
    provider_profile: { type: "string", format: "provider_profile" },
    model: { type: "string", format: "llm_model", default: "" },
  };

  const gemSynced = resolveSyncedConfigForProfileChange({
    currentConfig: { provider_profile: "auto", model: "" },
    providerKey: "provider_profile",
    newProfileId: "gemini_cloud",
    properties: props,
    profiles,
    catalog,
  });
  assert.equal(gemSynced.nextConfig.model, "gemini/gemini-3.5-flash-lite");

  const customSynced = resolveSyncedConfigForProfileChange({
    currentConfig: { provider_profile: "auto", model: "" },
    providerKey: "provider_profile",
    newProfileId: "my_custom",
    properties: props,
    profiles,
    catalog,
  });
  assert.equal(customSynced.nextConfig.model, "");
});
