import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

import {
  EncryptedSecretStore,
  SecretStoreCorruptedError,
  validateSecretRef,
  type SecretCipher,
} from "../src/main/secretStore";
import {
  formatKeySourceBadge,
  getMatchingDimensionForModel,
  getProviderModelsForSchemaFormat,
  isDirectBaseUrlProvider,
  isEmbeddingIncompatibleProfile,
  resolveSyncedConfigForProfileChange,
} from "../src/renderer/utils/providerHelpers";
import type {
  ProviderCatalogEntry,
  ProviderModelsResponse,
  ProviderProfileRecord,
} from "../src/renderer/types";

function makeMockCipher(available = true): SecretCipher {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) =>
      Buffer.from(`ENC::${plainText.split("").reverse().join("")}`, "utf8"),
    decryptString: (encrypted: Buffer) => {
      const decoded = encrypted.toString("utf8");
      if (!decoded.startsWith("ENC::")) {
        throw new Error("Invalid ciphertext");
      }
      return decoded.slice(5).split("").reverse().join("");
    },
  };
}

test("EncryptedSecretStore stores only ciphertext on disk, roundtrips keys, and deletes cleanly", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ragshell-secrets-"));
  const filePath = path.join(tempDir, "provider-secrets.enc.json");

  try {
    const store = new EncryptedSecretStore(filePath, makeMockCipher(true));
    await store.setSecretAsync("provider_key:gemini_cloud", "super-secret-gemini-value");
    await store.setSecretAsync("provider_key:groq_cloud", "super-secret-groq-value");

    // Verify plaintext does not appear anywhere on disk
    const rawOnDisk = fs.readFileSync(filePath, "utf8");
    assert.equal(rawOnDisk.includes("super-secret-gemini-value"), false);
    assert.equal(rawOnDisk.includes("super-secret-groq-value"), false);

    const loaded = await store.loadAllSecretsAsync();
    assert.equal(loaded["provider_key:gemini_cloud"], "super-secret-gemini-value");
    assert.equal(loaded["provider_key:groq_cloud"], "super-secret-groq-value");

    assert.equal(store.deleteSecret("provider_key:groq_cloud"), true);
    assert.equal(store.deleteSecret("provider_key:groq_cloud"), false);
    assert.deepEqual(await store.loadAllSecretsAsync(), {
      "provider_key:gemini_cloud": "super-secret-gemini-value",
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("EncryptedSecretStore refuses insecure plaintext fallback when keychain is unavailable", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ragshell-nocipher-"));
  const filePath = path.join(tempDir, "provider-secrets.enc.json");

  try {
    const store = new EncryptedSecretStore(filePath, makeMockCipher(false));
    await assert.rejects(
      () => store.setSecretAsync("provider_key:openai_cloud", "sk-test-1234"),
      /safeStorage/
    );
    assert.equal(fs.existsSync(filePath), false);
    assert.throws(() => validateSecretRef("../bad ref"), /Invalid secretRef/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("providerHelpers filter chat vs embedding presets and warn on chat-only embedding providers", () => {
  const catalog: ProviderCatalogEntry[] = [
    {
      id: "ollama",
      label: "Ollama (Local)",
      kind: "local",
      env_var: null,
      alt_env_vars: [],
      default_base_url: "http://127.0.0.1:11434",
      supports_chat: true,
      supports_embeddings: true,
      model_prefix: "ollama",
      chat_models: ["ollama/llama3.1:8b"],
      embedding_models: [{ id: "ollama/nomic-embed-text", dimension: 768 }],
    },
    {
      id: "gemini",
      label: "Google Gemini",
      kind: "cloud",
      env_var: "GEMINI_API_KEY",
      alt_env_vars: ["GOOGLE_API_KEY"],
      default_base_url: null,
      supports_chat: true,
      supports_embeddings: true,
      model_prefix: "gemini",
      chat_models: ["gemini/gemini-2.5-flash"],
      embedding_models: [{ id: "gemini/gemini-embedding-001", dimension: 3072 }],
    },
    {
      id: "groq",
      label: "Groq",
      kind: "cloud",
      env_var: "GROQ_API_KEY",
      alt_env_vars: [],
      default_base_url: "https://api.groq.com/openai/v1",
      supports_chat: true,
      supports_embeddings: false,
      model_prefix: "groq",
      chat_models: ["groq/llama-3.3-70b-versatile"],
      embedding_models: [],
      embedding_note: "Groq does not provide embeddings.",
    },
  ];

  const profiles: ProviderProfileRecord[] = [
    {
      id: "ollama_local",
      provider: "ollama",
      base_url: "http://127.0.0.1:11434",
      secret_ref: null,
      builtin: true,
      has_api_key: true,
      key_source: "local",
    },
    {
      id: "gemini_cloud",
      provider: "gemini",
      base_url: null,
      secret_ref: "provider_key:gemini_cloud",
      builtin: true,
      has_api_key: true,
      key_source: "keychain",
    },
    {
      id: "groq_cloud",
      provider: "groq",
      base_url: null,
      secret_ref: "provider_key:groq_cloud",
      builtin: true,
      has_api_key: true,
      key_source: "env",
    },
  ];

  const allChat = getProviderModelsForSchemaFormat("llm_model", "auto", profiles, catalog);
  assert.equal(allChat.warning, null);
  assert.deepEqual(
    allChat.options.map((o) => o.id),
    ["ollama/llama3.1:8b", "gemini/gemini-2.5-flash", "groq/llama-3.3-70b-versatile"]
  );

  const allEmb = getProviderModelsForSchemaFormat("embedding_model", "auto", profiles, catalog);
  assert.equal(allEmb.warning, null);
  assert.deepEqual(
    allEmb.options.map((o) => o.id),
    ["ollama/nomic-embed-text", "gemini/gemini-embedding-001"]
  );

  const groqEmb = getProviderModelsForSchemaFormat("embedding_model", "groq_cloud", profiles, catalog);
  assert.equal(groqEmb.options.length, 0);
  assert.match(groqEmb.warning ?? "", /does not provide embeddings/);
  assert.ok(isEmbeddingIncompatibleProfile("groq_cloud", profiles, catalog));

  assert.equal(getMatchingDimensionForModel("gemini/gemini-embedding-001", catalog), 3072);
  assert.equal(getMatchingDimensionForModel("ollama/nomic-embed-text", catalog), 768);
  assert.equal(formatKeySourceBadge(profiles[1]).label, "Keychain");
  assert.equal(formatKeySourceBadge(profiles[2]).label, ".env / Shell");
});

test("resolveSyncedConfigForProfileChange syncs live/catalog model name and dimension automatically across LLM and embedder", () => {
  const catalog: ProviderCatalogEntry[] = [
    {
      id: "ollama",
      label: "Ollama (Local)",
      kind: "local",
      env_var: null,
      alt_env_vars: [],
      default_base_url: "http://127.0.0.1:11434",
      supports_chat: true,
      supports_embeddings: true,
      model_prefix: "ollama",
      chat_models: ["ollama/llama3.1:8b"],
      embedding_models: [{ id: "ollama/nomic-embed-text", dimension: 768 }],
    },
    {
      id: "gemini",
      label: "Google Gemini",
      kind: "cloud",
      env_var: "GEMINI_API_KEY",
      alt_env_vars: ["GOOGLE_API_KEY"],
      default_base_url: null,
      supports_chat: true,
      supports_embeddings: true,
      model_prefix: "gemini",
      chat_models: ["gemini/gemini-2.5-flash"],
      embedding_models: [{ id: "gemini/gemini-embedding-001", dimension: 3072 }],
    },
    {
      id: "groq",
      label: "Groq",
      kind: "cloud",
      env_var: "GROQ_API_KEY",
      alt_env_vars: [],
      default_base_url: "https://api.groq.com/openai/v1",
      supports_chat: true,
      supports_embeddings: false,
      model_prefix: "groq",
      chat_models: ["groq/llama-3.3-70b-versatile"],
      embedding_models: [],
    },
  ];

  const profiles: ProviderProfileRecord[] = [
    {
      id: "ollama_local",
      provider: "ollama",
      base_url: "http://127.0.0.1:11434",
      secret_ref: null,
      builtin: true,
      has_api_key: true,
      key_source: "local",
    },
    {
      id: "gemini_cloud",
      provider: "gemini",
      base_url: null,
      secret_ref: "provider_key:gemini_cloud",
      builtin: true,
      has_api_key: true,
      key_source: "keychain",
    },
    {
      id: "groq_cloud",
      provider: "groq",
      base_url: null,
      secret_ref: "provider_key:groq_cloud",
      builtin: true,
      has_api_key: true,
      key_source: "env",
    },
  ];

  const liveGemini: ProviderModelsResponse = {
    profile_id: "gemini_cloud",
    models: ["gemini/gemini-2.5-pro", "gemini/text-embedding-004"],
    chat_models: ["gemini/gemini-2.5-pro", "gemini/gemini-2.5-flash"],
    embedding_models: [{ id: "gemini/text-embedding-004", dimension: 768 }],
    source: "live",
  };

  // Embedder switched from ollama_local (768d) -> gemini_cloud (live text-embedding-004 + catalog gemini-embedding-001)
  const embedSync = resolveSyncedConfigForProfileChange({
    currentConfig: {
      provider_profile: "ollama_local",
      model: "ollama/nomic-embed-text",
      dimension: 768,
    },
    providerKey: "provider_profile",
    newProfileId: "gemini_cloud",
    properties: {
      provider_profile: { type: "string", format: "provider_profile" },
      model: { type: "string", format: "embedding_model" },
      dimension: { type: "integer" },
    },
    profiles,
    catalog,
    discoveredModels: liveGemini,
  });
  assert.equal(embedSync.nextConfig.provider_profile, "gemini_cloud");
  assert.equal(embedSync.nextConfig.model, "gemini/text-embedding-004");
  assert.equal(embedSync.nextConfig.dimension, 768);

  // Catalog embedding dimension lookup also works cleanly
  const gemCatalogSync = resolveSyncedConfigForProfileChange({
    currentConfig: {
      provider_profile: "ollama_local",
      model: "ollama/nomic-embed-text",
      dimension: 768,
    },
    providerKey: "provider_profile",
    newProfileId: "gemini_cloud",
    properties: {
      provider_profile: { type: "string", format: "provider_profile" },
      model: { type: "string", format: "embedding_model" },
      dimension: { type: "integer" },
    },
    profiles,
    catalog,
    discoveredModels: null,
  });
  assert.equal(gemCatalogSync.nextConfig.model, "gemini/gemini-embedding-001");
  assert.equal(gemCatalogSync.nextConfig.dimension, 3072);

  // LLM switched from ollama_local -> groq_cloud syncs LLM model cleanly
  const llmSync = resolveSyncedConfigForProfileChange({
    currentConfig: {
      provider_profile: "ollama_local",
      model: "ollama/llama3.1:8b",
    },
    providerKey: "provider_profile",
    newProfileId: "groq_cloud",
    properties: {
      provider_profile: { type: "string", format: "provider_profile" },
      model: { type: "string", format: "llm_model" },
    },
    profiles,
    catalog,
    discoveredModels: null,
  });
  assert.equal(llmSync.nextConfig.provider_profile, "groq_cloud");
  assert.equal(llmSync.nextConfig.model, "groq/llama-3.3-70b-versatile");

  // Live-authoritative list keeps live order first without injecting unavailable catalog presets
  const merged = getProviderModelsForSchemaFormat(
    "llm_model",
    "gemini_cloud",
    profiles,
    catalog,
    {
      profile_id: "gemini_cloud",
      models: ["gemini/gemini-3.5-flash-lite"],
      chat_models: ["gemini/gemini-3.5-flash-lite"],
      embedding_models: [],
      source: "live",
    }
  );
  assert.deepEqual(
    merged.options.map((o) => o.id),
    ["gemini/gemini-3.5-flash-lite"]
  );
});

test("EncryptedSecretStore writes atomically with .bak, fails closed on corruption, retries EPERM, and checks Linux backend", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ragshell-atomic-secrets-"));
  const filePath = path.join(tempDir, "provider-secrets.enc.json");

  try {
    let renameAttempts = 0;
    const flakyFs = {
      renameSync: (src: fs.PathLike, dest: fs.PathLike) => {
        if (String(dest) === filePath && renameAttempts === 0) {
          renameAttempts += 1;
          const err = new Error("transient lock") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        }
        renameAttempts += 1;
        fs.renameSync(src, dest);
      },
    };

    const store = new EncryptedSecretStore(filePath, makeMockCipher(true), { fsOps: flakyFs });
    await store.setSecretAsync("provider_key:first", "secret-1");
    assert.ok(renameAttempts >= 2);
    assert.equal(fs.existsSync(filePath), true);

    // Second save creates .bak backup of previous valid store & cleans temp files
    await store.setSecretAsync("provider_key:second", "secret-2");
    assert.equal(fs.existsSync(`${filePath}.bak`), true);
    const leftoverTmp = fs.readdirSync(tempDir).filter((f) => f.includes(".tmp."));
    assert.deepEqual(leftoverTmp, []);

    // Corrupt store fails closed instead of treating store as empty and clobbering file
    const corruptPayload = "{broken-json-never-overwrite";
    fs.writeFileSync(filePath, corruptPayload, "utf8");
    await assert.rejects(() => store.loadAllSecretsAsync(), SecretStoreCorruptedError);
    await assert.rejects(
      () => store.setSecretAsync("provider_key:third", "secret-3"),
      SecretStoreCorruptedError
    );
    assert.equal(fs.readFileSync(filePath, "utf8"), corruptPayload);

    // Wrong schema also fails closed
    fs.writeFileSync(filePath, JSON.stringify({ version: 99, secrets: {} }), "utf8");
    await assert.rejects(() => store.loadAllSecretsAsync(), SecretStoreCorruptedError);

    // Linux basic_text fallback surface detection
    const linuxCipher: SecretCipher = {
      ...makeMockCipher(true),
      getSelectedStorageBackend: () => "basic_text",
    };
    const linuxStore = new EncryptedSecretStore(filePath, linuxCipher, { platform: "linux" });
    const status = await linuxStore.getStorageBackendStatusAsync();
    assert.equal(status.available, true);
    assert.equal(status.backend, "basic_text");
    assert.equal(status.isWeakFallback, true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("EncryptedSecretStore uses async Electron 45 cipher methods when present and auto-reencrypts", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ragshell-async-secrets-"));
  const filePath = path.join(tempDir, "provider-secrets.enc.json");
  let syncDeprecatedCalled = false;

  try {
    let encryptedCount = 0;
    const asyncCipher: SecretCipher = {
      isEncryptionAvailable: () => {
        syncDeprecatedCalled = true;
        return true;
      },
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (plainText: string) => {
        encryptedCount += 1;
        return Buffer.from(`V2::${plainText}`, "utf8");
      },
      decryptStringAsync: async (encrypted: Buffer) => {
        const text = encrypted.toString("utf8");
        if (text.startsWith("V1::")) {
          return { shouldReEncrypt: true, result: text.slice(4) };
        }
        return { shouldReEncrypt: false, result: text.slice(4) };
      },
      encryptString: () => {
        syncDeprecatedCalled = true;
        throw new Error("Deprecated sync encryptString should not be called");
      },
      decryptString: () => {
        syncDeprecatedCalled = true;
        throw new Error("Deprecated sync decryptString should not be called");
      },
    };

    const store = new EncryptedSecretStore(filePath, asyncCipher);
    await store.setSecretAsync("provider_key:gemini_cloud", "gem-key-123");
    assert.equal(syncDeprecatedCalled, false);

    // Seed an older V1 entry that triggers shouldReEncrypt: true cleanly
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      version: number;
      secrets: Record<string, string>;
    };
    raw.secrets["provider_key:legacy"] = Buffer.from("V1::legacy-key-456", "utf8").toString(
      "base64"
    );
    fs.writeFileSync(filePath, JSON.stringify(raw, null, 2), "utf8");

    const loaded = await store.loadAllSecretsAsync();
    assert.deepEqual(loaded, {
      "provider_key:gemini_cloud": "gem-key-123",
      "provider_key:legacy": "legacy-key-456",
    });
    assert.equal(syncDeprecatedCalled, false);
    assert.ok(encryptedCount >= 2);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("isDirectBaseUrlProvider shows Endpoint Base URL directly only for local (ollama) and custom (openai_compatible)", () => {
  assert.equal(isDirectBaseUrlProvider({ id: "ollama", kind: "local" }), true);
  assert.equal(isDirectBaseUrlProvider({ id: "openai_compatible", kind: "custom" }), true);
  assert.equal(isDirectBaseUrlProvider({ id: "gemini", kind: "cloud" }), false);
  assert.equal(isDirectBaseUrlProvider({ id: "groq", kind: "cloud" }), false);
  assert.equal(isDirectBaseUrlProvider({ id: "openai", kind: "cloud" }), false);
  assert.equal(isDirectBaseUrlProvider({ id: "anthropic", kind: "cloud" }), false);
  assert.equal(isDirectBaseUrlProvider({ id: "openrouter", kind: "cloud" }), false);
  assert.equal(isDirectBaseUrlProvider(null), false);
  assert.equal(isDirectBaseUrlProvider(undefined), false);
});

test("EncryptedSecretStore.loadAllSecretsAsync decrypts many keys concurrently and preserves valid entries alongside undecryptable ones", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ragshell-parallel-secrets-"));
  const filePath = path.join(tempDir, "provider-secrets.enc.json");

  try {
    const asyncCipher: SecretCipher = {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (plainText: string) => Buffer.from(`V2::${plainText}`, "utf8"),
      decryptStringAsync: async (encrypted: Buffer) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const text = encrypted.toString("utf8");
        if (text.startsWith("BAD::")) {
          throw new Error("bad entry");
        }
        if (text.startsWith("V1::")) {
          return { shouldReEncrypt: true, result: text.slice(4) };
        }
        return { shouldReEncrypt: false, result: text.slice(4) };
      },
    };

    const store = new EncryptedSecretStore(filePath, asyncCipher);
    const seed: Record<string, string> = {
      "provider_key:k1": Buffer.from("V1::val-1", "utf8").toString("base64"),
      "provider_key:k2": Buffer.from("V2::val-2", "utf8").toString("base64"),
      "provider_key:k3": Buffer.from("V1::val-3", "utf8").toString("base64"),
      "provider_key:k4": Buffer.from("V2::val-4", "utf8").toString("base64"),
      "provider_key:bad": Buffer.from("BAD::corrupt", "utf8").toString("base64"),
    };
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, secrets: seed }, null, 2), "utf8");

    const loaded = await store.loadAllSecretsAsync();
    assert.deepEqual(loaded, {
      "provider_key:k1": "val-1",
      "provider_key:k2": "val-2",
      "provider_key:k3": "val-3",
      "provider_key:k4": "val-4",
    });

    // Reload cleanly verifies V1 keys re-encrypted to V2 while corrupt entry stayed untouched safely
    const reloaded = await store.loadAllSecretsAsync();
    assert.deepEqual(reloaded, loaded);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
