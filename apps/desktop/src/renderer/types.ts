export type PortType =
  | "Query"
  | "Documents"
  | "Chunks"
  | "Embeddings"
  | "Context"
  | "Messages"
  | "Answer"
  | "Image"
  | "Audio"
  | "Video"
  | "Frames"
  | "Transcript";

export type NodeCategory =
  | "loader"
  | "chunker"
  | "embedder"
  | "store"
  | "retriever"
  | "llm"
  | "prompt"
  | "io"
  | "wrapper";

export interface PortDef {
  name: string;
  type: PortType;
  required?: boolean;
}

export interface NodeManifest {
  id: string;
  category: NodeCategory;
  inputs: PortDef[];
  outputs: PortDef[];
  config_schema: Record<string, any>;
  capabilities: string[];
  description?: string;
  cacheable?: boolean;
}

export interface GraphNode {
  id: string;
  type: string;
  config: Record<string, any>;
  position?: { x: number; y: number };
}

export interface GraphEdge {
  source_node: string;
  source_port: string;
  target_node: string;
  target_port: string;
}

export interface GraphDefinition {
  id: string;
  name: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface RunEvent {
  type: "started" | "progress" | "token" | "output" | "error" | "finished";
  node_id?: string;
  data?: any;
  seq?: number;
  timestamp: string;
}

export interface ReplayStatusEvent {
  type: "replay_status";
  run_id: string;
  replay_complete: boolean;
  oldest_available_seq: number | null;
  latest_seq: number;
}

export interface SubscribeRunEventsOptions {
  sinceSeq?: number;
  onClose?: (info: { code?: number; reason?: string; wasClean?: boolean }) => void;
  onReplayStatus?: (status: ReplayStatusEvent) => void;
}

export interface NodeRun {
  id: string;
  run_id: string;
  node_id: string;
  cache_key?: string;
  inputs?: any;
  outputs?: any;
  duration_ms?: number;
  error?: string;
  iteration?: number;
  cache_hit?: boolean | number;
  original_duration_ms?: number | null;
}

export interface DialogFilter {
  name: string;
  extensions: string[];
}

export interface SelectPathOptions {
  mode: "directory" | "file";
  defaultPath?: string;
  title?: string;
  filters?: DialogFilter[];
}

export interface IndexRecord {
  id: string;
  workflow_id?: string;
  collection_name: string;
  embedder_model: string;
  dimension: number;
  chunker_hash: string;
  status: "fresh" | "stale" | "mismatch" | "missing" | "legacy";
  document_count: number;
  chunk_count: number;
  updated_at: string;
}

export interface EmbeddingModelPreset {
  id: string;
  dimension: number;
}

export interface ProviderCatalogEntry {
  id: string;
  label: string;
  kind: "local" | "cloud" | "custom";
  env_var: string | null;
  alt_env_vars: string[];
  default_base_url: string | null;
  supports_chat: boolean;
  supports_embeddings: boolean;
  model_prefix: string | null;
  default_chat_model?: string | null;
  chat_models: string[];
  embedding_models: EmbeddingModelPreset[];
  embedding_note?: string | null;
}

export interface ProviderProfileRecord {
  id: string;
  provider: string;
  base_url: string | null;
  secret_ref: string | null;
  builtin: boolean;
  has_api_key: boolean;
  key_source: "local" | "keychain" | "env" | "none";
}

export interface ProviderCatalogResponse {
  catalog: ProviderCatalogEntry[];
  profiles: ProviderProfileRecord[];
  env_file: string | null;
}

export interface ProviderTestResult {
  status: "ok" | "error";
  code?: number | null;
  message?: string;
  models?: string[];
}

export interface ProviderModelsResponse {
  profile_id: string;
  models: string[];
  chat_models?: string[];
  embedding_models?: EmbeddingModelPreset[];
  source?: "live" | "catalog" | "error" | string;
  error?: string;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  mode: "query" | "ingestion" | string;
  trust_level?: "trusted" | "untrusted" | string;
  trust_hash?: string | null;
  updated_at: string;
}

export interface SavedWorkflowRecord {
  id: string;
  name: string;
  mode: "query" | "ingestion" | string;
  trust_level?: "trusted" | "untrusted" | string;
  trust_hash?: string | null;
  updated_at: string;
  graph: GraphDefinition;
}

export interface WorkflowTemplateSummary {
  id: string;
  name: string;
  description: string;
  category: "query" | "ingestion" | string;
}

export interface WorkflowTemplateDetail extends WorkflowTemplateSummary {
  graph: GraphDefinition;
}

export type NodeRunStatus = "idle" | "running" | "success" | "cached" | "error" | "skipped";

export interface NodeExecutionState {
  status: NodeRunStatus;
  durationMs?: number;
  error?: string;
}

export interface RunFlowSnapshotNode {
  id: string;
  label: string;
  type: string;
}

export interface RunFlowSnapshot {
  runId: string | null;
  signature: string;
  mode: "query" | "ingestion";
  nodes: RunFlowSnapshotNode[];
  edges: GraphEdge[];
  queryText: string;
  workflowId?: string | null;
  workflowName?: string;
}

export interface ChatTurn {
  runId: string;
  query: string;
  answer: string;
  status: "streaming" | "done" | "error" | "cancelled";
  error?: string | null;
  sourcesCount?: number;
  cachedCount?: number;
  durationMs?: number;
  createdAt: number;
}

export const PORT_COLORS: Record<PortType, string> = {
  Query: "#38bdf8", // Sky blue
  Documents: "#a855f7", // Purple
  Chunks: "#ec4899", // Pink
  Embeddings: "#f59e0b", // Amber
  Context: "#10b981", // Emerald
  Messages: "#6366f1", // Indigo
  Answer: "#22c55e", // Green
  Image: "#eab308", // Yellow
  Audio: "#14b8a6", // Teal
  Video: "#f97316", // Orange
  Frames: "#84cc16", // Lime
  Transcript: "#06b6d4", // Cyan
};

export interface VariantRecord {
  id: string;
  workflow_id: string | null;
  name: string;
  overrides: Record<string, Record<string, unknown>>;
  created_at: string;
  updated_at: string;
}

export interface CompareChunkDiffItem {
  key: string;
  asset_id?: string;
  text_preview: string;
  rank_a?: number;
  rank_b?: number;
  rank_delta?: number;
  score_a?: number | null;
  score_b?: number | null;
}

export interface CompareTimingNode {
  node_id: string;
  iteration: number;
  duration_ms: number;
  original_duration_ms: number;
  cache_hit: boolean;
  bypassed: boolean;
  error?: string | null;
}

export interface CompareTimingSummary {
  wall_ms: number;
  effective_ms: number;
  cached_nodes: number;
  bypassed_nodes: number;
  node_count: number;
  per_node: CompareTimingNode[];
}

export interface CompareDiff {
  answer_a: string;
  answer_b: string;
  answers_identical: boolean;
  shared_chunks: CompareChunkDiffItem[];
  only_a_chunks: CompareChunkDiffItem[];
  only_b_chunks: CompareChunkDiffItem[];
  timing_a: CompareTimingSummary;
  timing_b: CompareTimingSummary;
  summary: {
    shared_count: number;
    only_a_count: number;
    only_b_count: number;
    wall_delta_ms: number;
    effective_delta_ms: number;
    run_a_status?: string | null;
    run_b_status?: string | null;
  };
}

export interface CompareStartResponse {
  compare_group_id: string;
  run_a_id: string;
  run_b_id: string;
  variant_a_name: string;
  variant_b_name: string;
  execution_order?: string;
  status: string;
  warnings: string[];
}

export interface CompareGroupDetail {
  compare_group_id: string;
  status: string;
  warnings: string[];
  variant_a_name: string;
  variant_b_name: string;
  execution_order?: string;
  run_a_id: string | null;
  run_b_id: string | null;
  run_a: Record<string, unknown> | null;
  run_b: Record<string, unknown> | null;
  node_runs_a: NodeRun[];
  node_runs_b: NodeRun[];
  diff: CompareDiff;
}

export interface WrappedWorkerRecord {
  worker_id: string;
  name?: string;
  status?: string;
  repo_path?: string;
  command?: string[];
  cwd?: string | null;
  secret_refs?: string[];
  env_passthrough?: string[];
  allow_proxy_env?: boolean;
  manifest?: NodeManifest;
  cacheable?: boolean;
  command_hash?: string;
  approved_hash?: string | null;
  approved: boolean;
  sdk_installed?: boolean;
  install_command?: string[] | null;
  alive: boolean;
  port?: number | null;
  base_url?: string | null;
  log_count?: number;
  updated_at?: string;
}

export interface WorkerLogsResponse {
  worker_id: string;
  alive: boolean;
  logs: string[];
}

export interface SdkConsentDetails {
  code: "SDK_NOT_INSTALLED";
  detail: string;
  python_executable: string;
  install_command: string[];
}

export interface RunPurgeResponse {
  dry_run: boolean;
  candidate_count: number;
  candidate_run_ids: string[];
  node_run_count: number;
  estimated_bytes: number;
  deleted_count: number;
  deleted_run_ids: string[];
}

export type GraphMode = "query" | "ingestion";

export type TraceHydrationState =
  | "none"
  | "idle"
  | "loading"
  | "ready"
  | "running_unstreamed"
  | "unavailable";

export type RunExecutionStatus =
  | "idle"
  | "launching"
  | "running"
  | "cancelling"
  | "terminal";

export interface ActiveRunRecord {
  runId: string;
  role: "primary" | "compare_a" | "compare_b";
  status: "running" | "cancelling";
}

export interface ActiveCompareGroup {
  groupId: string;
  runAId: string;
  runBId: string;
  status: "running" | "cancelling";
}

export interface SourceRecord {
  id?: string;
  asset_id?: string;
  chunk_id?: string;
  doc_id?: string;
  score?: number;
  _distance?: number | null;
  text?: unknown;
  metadata?: unknown;
  source?: string;
  start_char?: number;
  end_char?: number;
  source_spans?: number[][];
  location?: {
    page?: number;
    start_char?: number;
    end_char?: number;
    source_spans?: number[][];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface IngestionRunRecord {
  runId: string;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "cancelling" | "done" | "error" | "cancelled";
  workflowId?: string | null;
  workflowName?: string;
  nodeCount: number;
  summary?: string;
  error?: string | null;
  durationMs?: number;
}

export interface RunEventStreamMeta {
  latest_seq: number;
  oldest_available_seq: number | null;
}

export interface RunDetailsResponse {
  run: {
    id: string;
    workflow_id?: string | null;
    status: string;
    started_at?: string | null;
    finished_at?: string | null;
    graph_snapshot?: unknown;
    variant_id?: string | null;
    compare_group_id?: string | null;
    request_fingerprint?: string | null;
  };
  node_runs: NodeRun[];
  event_stream?: RunEventStreamMeta;
}

