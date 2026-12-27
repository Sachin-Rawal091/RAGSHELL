import type { RagshellApi } from "../main/preload";
import { fetchWithTimeout } from "./utils/httpUtils";
import {
  ClearVectorStoresResponse,
  ChatMessageListResponse,
  ChatMessageRecord,
  ChatSessionListResponse,
  ChatSessionSummary,
  ComparisonDetail,
  ComparisonListItem,
  ComparisonPreviewResponse,
  ComparisonProtocol,
  ComparisonTestCaseInput,
  DeleteVectorDocumentsResponse,
  DeleteVectorIndexResponse,
  GraphDefinition,
  GraphMode,
  IndexRecord,
  JudgeConfigSpec,
  KnowledgeBaseDetailResponse,
  KnowledgeBaseRecord,
  NodeManifest,
  ProviderCatalogResponse,
  ProviderModelsResponse,
  ProviderProfileRecord,
  ProviderTestResult,
  ReconcileVectorIndexResponse,
  ReplayStatusEvent,
  RunDetailsResponse,
  RunEvent,
  RunPurgeResponse,
  SavedWorkflowRecord,
  SdkConsentDetails,
  SelectPathOptions,
  SubscribeRunEventsOptions,
  VectorDocumentsResponse,
  VectorStoreBackendInfo,
  WorkerLogsResponse,
  WorkflowSummary,
  WorkflowTemplateDetail,
  WorkflowTemplateSummary,
  WrappedWorkerRecord,
} from "./types";

declare global {
  interface Window {
    ragshellApi?: Pick<RagshellApi, "getEngineConfig"> &
      Partial<Omit<RagshellApi, "getEngineConfig">>;
  }
}

class ApiError extends Error {
  status: number;
  code?: string;
  payload?: Record<string, unknown>;

  constructor(status: number, message: string, payload?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
    if (payload && typeof payload.code === "string") {
      this.code = payload.code;
    }
  }
}

/**
 * Open a native OS directory or file dialog via Electron main IPC.
 * Returns null if canceled by the user.
 */
export async function selectLocalPath(options: SelectPathOptions): Promise<string | null> {
  if (!window.ragshellApi?.selectPath) {
    console.warn("Native path dialog is unavailable outside the Electron desktop shell.");
    return null;
  }
  return window.ragshellApi.selectPath(options);
}

export async function authorizeTypedLocalPath(
  targetPath: string,
  mode: "directory" | "file"
): Promise<{ approved: boolean; pathCanon?: string }> {
  if (!window.ragshellApi?.authorizeTypedPath) {
    return { approved: false };
  }
  return window.ragshellApi.authorizeTypedPath({ targetPath, mode });
}

let cachedConfig: { apiUrl: string; token: string } | null = null;

export async function getEngineConfig(): Promise<{ apiUrl: string; token: string }> {
  if (cachedConfig) return cachedConfig;
  if (window.ragshellApi) {
    cachedConfig = await window.ragshellApi.getEngineConfig();
    return cachedConfig;
  }
  const devEnv = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env;
  if (devEnv?.DEV && typeof devEnv.VITE_DEV_ENGINE_TOKEN === "string" && devEnv.VITE_DEV_ENGINE_TOKEN) {
    return {
      apiUrl:
        typeof devEnv.VITE_DEV_ENGINE_URL === "string" && devEnv.VITE_DEV_ENGINE_URL
          ? devEnv.VITE_DEV_ENGINE_URL
          : "http://127.0.0.1:8000",
      token: devEnv.VITE_DEV_ENGINE_TOKEN,
    };
  }
  throw new Error("Ragshell engine IPC bridge is unavailable outside the Electron desktop shell.");
}

async function request(
  endpoint: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<any> {
  const { apiUrl, token } = await getEngineConfig();
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    ...(options.headers || {}),
  };
  const response = await fetchWithTimeout(
    `${apiUrl}${endpoint}`,
    { ...options, headers },
    endpoint
  );
  if (!response.ok) {
    const errorText = await response.text();
    let parsed: Record<string, unknown> | undefined;
    try {
      const candidate = JSON.parse(errorText);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }
    let detailText = errorText;
    if (parsed) {
      if (typeof parsed.detail === "string" && parsed.detail.trim()) {
        detailText = parsed.detail.trim();
      } else if (Array.isArray(parsed.detail)) {
        const msgs = parsed.detail
          .map((item) => {
            if (item && typeof item === "object" && "msg" in item) {
              const loc = Array.isArray((item as { loc?: unknown }).loc)
                ? (item as { loc: unknown[] }).loc.join(".")
                : "";
              const msg = String((item as { msg: unknown }).msg ?? "");
              return loc ? `${loc}: ${msg}` : msg;
            }
            return typeof item === "string" ? item : JSON.stringify(item);
          })
          .filter(Boolean);
        if (msgs.length > 0) {
          detailText = msgs.join("; ");
        }
      } else if (typeof parsed.sync_error === "string" && parsed.sync_error.trim()) {
        detailText = `Sync failed after vector update: ${parsed.sync_error.trim()}`;
      } else if (Array.isArray(parsed.partial_failures) && parsed.partial_failures.length > 0) {
        const pfMsgs = parsed.partial_failures
          .map((item) => {
            if (item && typeof item === "object") {
              const obj = item as { collection_name?: unknown; error?: unknown };
              const name = obj.collection_name ? `${String(obj.collection_name)}: ` : "";
              return `${name}${String(obj.error ?? "failed")}`;
            }
            return String(item);
          })
          .filter(Boolean);
        if (pfMsgs.length > 0) {
          detailText = `Partial failure (${pfMsgs.join("; ")})`;
        }
      }
    }
    throw new ApiError(response.status, `API Error ${response.status}: ${detailText}`, parsed);
  }
  return response.json();
}

export async function executeWithTrustPrompt<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 403 &&
        err.code === "WORKFLOW_UNTRUSTED" &&
        window.ragshellApi?.confirmWorkflowTrust &&
        typeof err.payload?.trust_hash === "string"
      ) {
        const res = await window.ragshellApi.confirmWorkflowTrust({
          workflowId: typeof err.payload.workflow_id === "string" ? err.payload.workflow_id : null,
          trustHash: err.payload.trust_hash,
        });
        if (res.approved) {
          continue;
        }
        throw new Error("Execution canceled: privileged workflow was not approved.");
      }
      throw err;
    }
  }
  throw new Error("Workflow trust confirmation failed.");
}

export async function fetchNodes(): Promise<NodeManifest[]> {
  return request("/nodes");
}

export async function listWorkflows(): Promise<WorkflowSummary[]> {
  return request("/workflows");
}

export async function getWorkflow(id: string): Promise<SavedWorkflowRecord> {
  return request(`/workflows/${encodeURIComponent(id)}`);
}

export async function saveWorkflow(
  id: string,
  name: string,
  graph: GraphDefinition,
  mode = "query"
): Promise<{ status: string; id: string }> {
  return request(`/workflows/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify({ name, graph, mode }),
  });
}

export async function renameWorkflow(
  id: string,
  name: string
): Promise<{ status: string } & WorkflowSummary> {
  return request(`/workflows/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export async function deleteWorkflow(id: string): Promise<{ status: string; id: string }> {
  return request(`/workflows/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function fetchTemplates(): Promise<WorkflowTemplateSummary[]> {
  return request("/templates");
}

export async function fetchTemplate(id: string): Promise<WorkflowTemplateDetail> {
  return request(`/templates/${encodeURIComponent(id)}`);
}

export async function fetchIndices(
  options: { includeUnregistered?: boolean } = {}
): Promise<IndexRecord[]> {
  const qs = options.includeUnregistered ? "?include_unregistered=true" : "";
  return request(`/indices${qs}`);
}

export interface IndexedChunkPreview {
  chunk_id: string;
  asset_id: string;
  file_name: string;
  source: string;
  page: number | null;
  source_spans: number[][] | null;
  text_preview: string;
}

export async function fetchIndexChunks(
  collectionName: string,
  options: { q?: string; limit?: number; offset?: number } = {}
): Promise<{ items: IndexedChunkPreview[]; total: number; truncated: boolean }> {
  const params = new URLSearchParams();
  if (options.q?.trim()) params.set("q", options.q.trim());
  if (typeof options.limit === "number") params.set("limit", String(options.limit));
  if (typeof options.offset === "number") params.set("offset", String(options.offset));
  const qs = params.toString();
  return request(
    `/indices/${encodeURIComponent(collectionName)}/chunks${qs ? `?${qs}` : ""}`
  );
}

export async function fetchVectorStoreBackends(): Promise<VectorStoreBackendInfo[]> {
  return request("/vector-stores/backends");
}

export async function fetchIndexDocuments(
  collectionName: string,
  options: { q?: string; backend?: string; uri?: string } = {}
): Promise<VectorDocumentsResponse> {
  const params = new URLSearchParams();
  if (options.q?.trim()) params.set("q", options.q.trim());
  if (options.backend) params.set("backend", options.backend);
  if (options.uri) params.set("uri", options.uri);
  const qs = params.toString();
  return request(
    `/indices/${encodeURIComponent(collectionName)}/documents${qs ? `?${qs}` : ""}`
  );
}

export async function deleteIndexDocuments(
  collectionName: string,
  assetIds: string[],
  options: { backend?: string; uri?: string } = {}
): Promise<DeleteVectorDocumentsResponse> {
  const params = new URLSearchParams();
  if (options.backend) params.set("backend", options.backend);
  if (options.uri) params.set("uri", options.uri);
  const qs = params.toString();
  return request(
    `/indices/${encodeURIComponent(collectionName)}/documents/delete${qs ? `?${qs}` : ""}`,
    {
      method: "POST",
      body: JSON.stringify({ asset_ids: assetIds }),
    }
  );
}

export async function reconcileVectorIndex(
  collectionName: string,
  options: { backend?: string; uri?: string } = {}
): Promise<ReconcileVectorIndexResponse> {
  const params = new URLSearchParams();
  if (options.backend) params.set("backend", options.backend);
  if (options.uri) params.set("uri", options.uri);
  const qs = params.toString();
  return request(
    `/indices/${encodeURIComponent(collectionName)}/reconcile${qs ? `?${qs}` : ""}`,
    { method: "POST" }
  );
}

export async function clearVectorStores(payload: {
  confirm: true;
  backend?: string | null;
  uri?: string | null;
  include_unregistered?: boolean;
}): Promise<ClearVectorStoresResponse> {
  return request("/indices/clear", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function fetchKnowledgeBases(): Promise<KnowledgeBaseRecord[]> {
  return request("/knowledge-bases");
}

export async function fetchKnowledgeBase(kbId: string): Promise<KnowledgeBaseDetailResponse> {
  return request(`/knowledge-bases/${encodeURIComponent(kbId)}`);
}

export async function updateKnowledgeBase(
  kbId: string,
  patch: { display_name?: string; description?: string }
): Promise<KnowledgeBaseRecord> {
  return request(`/knowledge-bases/${encodeURIComponent(kbId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function setKnowledgeBaseFrozen(
  kbId: string,
  frozen: boolean
): Promise<KnowledgeBaseRecord> {
  return request(`/knowledge-bases/${encodeURIComponent(kbId)}/freeze`, {
    method: "POST",
    body: JSON.stringify({ frozen }),
  });
}

export async function reconcileKnowledgeBase(
  kbId: string
): Promise<ReconcileVectorIndexResponse> {
  return request(`/knowledge-bases/${encodeURIComponent(kbId)}/reconcile`, {
    method: "POST",
  });
}

export async function deleteIndex(
  collectionName: string,
  options: { backend?: string; uri?: string } = {}
): Promise<DeleteVectorIndexResponse> {
  const params = new URLSearchParams();
  if (options.backend) params.set("backend", options.backend);
  if (options.uri) params.set("uri", options.uri);
  const qs = params.toString();
  return request(`/indices/${encodeURIComponent(collectionName)}${qs ? `?${qs}` : ""}`, {
    method: "DELETE",
  });
}

export async function fetchProviderCatalog(): Promise<ProviderCatalogResponse> {
  return request("/providers/catalog");
}

export async function saveProviderProfile(
  profileId: string,
  payload: { provider: string; base_url?: string | null; secret_ref?: string | null }
): Promise<{ status: string; id: string }> {
  try {
    return await request(`/providers/${encodeURIComponent(profileId)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const status = (err as { status?: number } | null)?.status;
    const msg = err instanceof Error ? err.message : String(err);
    const bridge =
      typeof window !== "undefined" ? window.ragshellApi?.confirmProviderOrigin : undefined;
    if (status === 403 && msg.includes("Electron Main consent") && bridge) {
      const res = await bridge({ profileId, payload });
      if (!res.approved) {
        throw new Error("Provider endpoint change canceled.");
      }
      return (res.profile as { status: string; id: string }) ?? { status: "saved", id: profileId };
    }
    throw err;
  }
}

export async function deleteProviderProfile(
  profileId: string
): Promise<{ status: string; id: string }> {
  return request(`/providers/${encodeURIComponent(profileId)}`, {
    method: "DELETE",
  });
}

export async function discoverProviderModels(
  profileId: string
): Promise<ProviderModelsResponse> {
  return request(`/providers/${encodeURIComponent(profileId)}/models`);
}

export async function testProviderConnection(payload: {
  provider: string;
  base_url?: string | null;
  profile_id?: string | null;
  api_key?: string | null;
}): Promise<ProviderTestResult> {
  return request("/providers/test", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function reloadEnvFile(): Promise<{
  env_file: string | null;
  profiles: ProviderProfileRecord[];
}> {
  if (typeof window !== "undefined" && window.ragshellApi?.reloadEnv) {
    return (await window.ragshellApi.reloadEnv()) as {
      env_file: string | null;
      profiles: ProviderProfileRecord[];
    };
  }
  return request("/providers/reload-env", {
    method: "POST",
  });
}

export async function importEnvFile(): Promise<{
  canceled?: boolean;
  env_file: string | null;
  profiles: ProviderProfileRecord[];
}> {
  if (typeof window === "undefined" || !window.ragshellApi?.importEnvFile) {
    throw new Error(
      "Restart Ragshell desktop ('npm start') to load .env import IPC handlers."
    );
  }
  return (await window.ragshellApi.importEnvFile()) as {
    canceled?: boolean;
    env_file: string | null;
    profiles: ProviderProfileRecord[];
  };
}

function rethrowSecretIpcError(err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  if (/No handler registered/i.test(msg)) {
    throw new Error(
      "Ragshell desktop main process needs a restart to load Keychain IPC handlers. Fully close the window and run 'npm start' again (or use .env)."
    );
  }
  throw err instanceof Error ? err : new Error(msg);
}

export async function isKeychainAvailable(): Promise<{
  available: boolean;
  backend?: string | null;
  isWeakFallback?: boolean;
  corruptedError?: string | null;
  needsRestart?: boolean;
}> {
  if (!window.ragshellApi?.isKeychainAvailable) {
    return { available: false };
  }
  try {
    const res = await window.ragshellApi.isKeychainAvailable();
    return {
      available: Boolean(res?.available),
      backend: res?.backend ?? null,
      isWeakFallback: Boolean(res?.isWeakFallback),
      corruptedError: res?.corruptedError ?? null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      available: false,
      needsRestart: /No handler registered/i.test(msg),
    };
  }
}

async function invokeKeychainSecretOp<T>(fn: (() => Promise<T>) | undefined): Promise<void> {
  if (!fn) {
    throw new Error("Keychain secret storage is unavailable outside the Electron desktop shell.");
  }
  try {
    await fn();
  } catch (err) {
    rethrowSecretIpcError(err);
  }
}

export async function saveProviderSecret(secretRef: string, value: string): Promise<void> {
  const saveSecret = window.ragshellApi?.saveSecret;
  await invokeKeychainSecretOp(saveSecret ? () => saveSecret(secretRef, value) : undefined);
}

export async function deleteProviderSecret(secretRef: string): Promise<void> {
  const deleteSecret = window.ragshellApi?.deleteSecret;
  await invokeKeychainSecretOp(deleteSecret ? () => deleteSecret(secretRef) : undefined);
}

export async function compactDatabase(): Promise<{
  before_bytes: number;
  after_bytes: number;
  reclaimed_bytes: number;
}> {
  return request("/storage/compact", { method: "POST" });
}

export async function purgeRuns(payload: {
  dry_run?: boolean;
  older_than_days?: number;
  keep_latest?: number;
  status?: string;
}): Promise<RunPurgeResponse> {
  return request("/runs/purge", {
    method: "POST",
    body: JSON.stringify({ dry_run: true, ...payload }),
  });
}

export async function startRun(
  graph: GraphDefinition,
  inputs: Record<string, any>,
  options: {
    workflowId?: string;
    runId?: string;
    chatSessionId?: string;
    mode?: GraphMode;
    wait?: boolean;
    fromNodeId?: string;
    bypassCache?: boolean;
  } = {}
): Promise<{ run_id: string; status?: string; result?: any }> {
  return request("/runs", {
    method: "POST",
    body: JSON.stringify({
      graph,
      inputs,
      workflow_id: options.workflowId,
      run_id: options.runId,
      chat_session_id: options.chatSessionId,
      mode: options.mode,
      wait: options.wait ?? false,
      from_node_id: options.fromNodeId,
      bypass_cache: options.bypassCache ?? false,
    }),
  });
}

export async function cancelRun(runId: string): Promise<{ status: string; run_id: string }> {
  return request(`/runs/${encodeURIComponent(runId)}/cancel`, {
    method: "POST",
  });
}

export async function getRunDetails(runId: string): Promise<RunDetailsResponse> {
  return request(`/runs/${encodeURIComponent(runId)}`);
}

export async function subscribeToRunEvents(
  runId: string,
  onEvent: (event: RunEvent) => void,
  onError?: (err: any) => void,
  options?: SubscribeRunEventsOptions
): Promise<WebSocket> {
  const { apiUrl } = await getEngineConfig();
  const ticketRes = (await request("/ws-ticket", {
    method: "POST",
    body: JSON.stringify({ run_id: runId }),
  })) as { ticket: string };
  const wsUrl = apiUrl.replace(/^http/, "ws");
  const sinceParam =
    typeof options?.sinceSeq === "number" && options.sinceSeq > 0
      ? `&since_seq=${Math.floor(options.sinceSeq)}`
      : "";
  const ws = new WebSocket(
    `${wsUrl}/runs/${encodeURIComponent(runId)}/events?ws_ticket=${encodeURIComponent(
      ticketRes.ticket
    )}${sinceParam}`
  );

  return new Promise((resolve) => {
    let settled = false;
    const finishOpen = () => {
      if (!settled) {
        settled = true;
        resolve(ws);
      }
    };

    const timer = setTimeout(finishOpen, 1500);

    ws.onopen = () => {
      clearTimeout(timer);
      finishOpen();
    };

    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(msg.data);
        if (data && data.type === "replay_status") {
          options?.onReplayStatus?.(data as ReplayStatusEvent);
          return;
        }
        onEvent(data);
      } catch (e) {
        console.error("Failed to parse WebSocket run event:", e);
      }
    };

    ws.onerror = (err) => {
      clearTimeout(timer);
      if (onError) onError(err);
      finishOpen();
    };

    ws.onclose = (evt) => {
      clearTimeout(timer);
      options?.onClose?.({
        code: evt.code,
        reason: evt.reason,
        wasClean: evt.wasClean,
      });
      finishOpen();
    };
  });
}

// -- Workflow Comparisons ---------------------------------------------------

export async function previewComparison(payload: {
  workflow_a_ref: string;
  workflow_b_ref: string;
  judge_config?: JudgeConfigSpec | null;
}): Promise<ComparisonPreviewResponse> {
  return request("/comparisons/preview", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function startComparison(payload: {
  workflow_a_ref: string;
  workflow_b_ref: string;
  cases: ComparisonTestCaseInput[];
  protocol: ComparisonProtocol;
  judge_config?: JudgeConfigSpec | null;
  expected_graph_a_hash?: string | null;
  expected_graph_b_hash?: string | null;
  client_request_id?: string | null;
  wait?: boolean;
}): Promise<ComparisonDetail> {
  return request("/comparisons", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function listComparisons(limit = 20, offset = 0): Promise<{ items: ComparisonListItem[]; limit: number; offset: number }> {
  return request(`/comparisons?limit=${limit}&offset=${offset}`);
}

export async function getComparison(comparisonId: string): Promise<ComparisonDetail> {
  return request(`/comparisons/${encodeURIComponent(comparisonId)}`);
}

export async function cancelComparison(comparisonId: string): Promise<{ status: string; comparison_id: string }> {
  return request(`/comparisons/${encodeURIComponent(comparisonId)}/cancel`, {
    method: "POST",
  });
}

export async function deleteComparison(comparisonId: string): Promise<{ status: string; id: string }> {
  return request(`/comparisons/${encodeURIComponent(comparisonId)}`, {
    method: "DELETE",
  });
}

export async function authorizeExternalJudgeTransfer(payload: {
  provider_profile: string;
  model: string;
  api_base?: string | null;
  workflow_a_ref?: string | null;
  workflow_b_ref?: string | null;
}): Promise<{ approved: boolean; grant_id?: string }> {
  if (!window.ragshellApi?.confirmJudgeTransfer) {
    throw new Error("External Judge transfer authorization is only available inside Ragshell Desktop.");
  }
  return await window.ragshellApi.confirmJudgeTransfer(payload);
}

// -- Wrapped External Python Repo Workers (Phase 4 Milestones 2a & 2b) -------

export async function fetchWorkers(): Promise<WrappedWorkerRecord[]> {
  return request("/workers");
}

export async function scaffoldWorker(payload: {
  repo_path: string;
  filename?: string;
  node_id?: string;
}): Promise<{ file_path: string; filename: string; created?: boolean }> {
  if (!window.ragshellApi?.scaffoldWorker) {
    throw new Error("Worker scaffolding requires the Electron desktop shell confirmation bridge.");
  }
  return window.ragshellApi.scaffoldWorker(payload);
}

type RegisterWorkerResult =
  | { ok: true; worker: WrappedWorkerRecord }
  | { ok: false; consent: SdkConsentDetails };

export async function registerWorker(payload: {
  repo_path: string;
  worker_id?: string;
  name?: string;
  entrypoint?: string;
  command?: string[];
  python_path?: string;
  cwd?: string;
  secret_refs?: string[];
  env_passthrough?: string[];
  allow_proxy_env?: boolean;
  install_sdk?: boolean;
  cacheable?: boolean;
}): Promise<RegisterWorkerResult> {
  try {
    const worker = (await request("/workers/register", {
      method: "POST",
      body: JSON.stringify(payload),
    })) as WrappedWorkerRecord;
    return { ok: true, worker };
  } catch (err) {
    if (
      err instanceof ApiError &&
      err.status === 409 &&
      err.payload &&
      err.payload.code === "SDK_NOT_INSTALLED"
    ) {
      return { ok: false, consent: err.payload as unknown as SdkConsentDetails };
    }
    throw err;
  }
}

export async function approveWorker(
  workerId: string,
  installSdk = false,
): Promise<WrappedWorkerRecord> {
  if (!window.ragshellApi?.approveWorker) {
    throw new Error("Worker approval requires the Electron desktop shell confirmation bridge.");
  }
  return (await window.ragshellApi.approveWorker({
    workerId,
    installSdk,
  })) as WrappedWorkerRecord;
}

export async function fetchWorkerLogs(workerId: string): Promise<WorkerLogsResponse> {
  return request(`/workers/${encodeURIComponent(workerId)}/logs`);
}

export async function deleteWorker(
  workerId: string,
): Promise<{ status: string; worker_id: string }> {
  return request(`/workers/${encodeURIComponent(workerId)}`, {
    method: "DELETE",
  });
}

// ---------------------------------------------------------------------------
// Multi-Session Chat API
// ---------------------------------------------------------------------------

export async function listChatSessions(
  params: { workflowId?: string; limit?: number; cursor?: string | null } = {}
): Promise<ChatSessionListResponse> {
  const qs = new URLSearchParams();
  if (params.workflowId) qs.set("workflow_id", params.workflowId);
  if (typeof params.limit === "number") qs.set("limit", String(params.limit));
  if (params.cursor) qs.set("cursor", params.cursor);
  const query = qs.toString();
  return request(`/chat/sessions${query ? `?${query}` : ""}`);
}

export async function createChatSession(payload: {
  workflow_id: string;
  workflow_name?: string;
  title?: string;
}): Promise<ChatSessionSummary> {
  return request("/chat/sessions", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function renameChatSession(
  sessionId: string,
  title: string
): Promise<ChatSessionSummary> {
  return request(`/chat/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify({ title }),
  });
}

export async function deleteChatSession(
  sessionId: string
): Promise<{ status: string; deleted: boolean; id: string }> {
  return request(`/chat/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
}

export async function listChatMessages(
  sessionId: string,
  params: { limit?: number; before?: string | null } = {}
): Promise<ChatMessageListResponse> {
  const qs = new URLSearchParams();
  if (typeof params.limit === "number") qs.set("limit", String(params.limit));
  if (params.before) qs.set("before", params.before);
  const query = qs.toString();
  return request(`/chat/sessions/${encodeURIComponent(sessionId)}/messages${query ? `?${query}` : ""}`);
}

export async function upsertChatMessage(
  sessionId: string,
  payload: {
    run_id?: string | null;
    client_request_id?: string | null;
    workflow_id: string;
    workflow_name_snapshot?: string;
    query: string;
    answer?: string;
    status?: "streaming" | "done" | "error" | "cancelled" | "interrupted";
    replace_message_id?: string | null;
    error?: string | null;
    sources_count?: number;
    cached_count?: number;
    duration_ms?: number | null;
  }
): Promise<ChatMessageRecord> {
  return request(`/chat/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateChatMessage(
  messageId: string,
  payload: {
    answer?: string;
    status?: "streaming" | "done" | "error" | "cancelled" | "interrupted";
    error?: string | null;
    clear_error?: boolean;
    sources_count?: number;
    cached_count?: number;
    duration_ms?: number | null;
  }
): Promise<ChatMessageRecord> {
  return request(`/chat/messages/${encodeURIComponent(messageId)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function importLegacyChatTurns(payload: {
  workflow_id: string;
  workflow_name: string;
  turns: Array<Record<string, unknown>>;
}): Promise<{ imported: boolean; session_id?: string; title?: string; imported_count: number }> {
  return request("/chat/sessions/import-legacy", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

