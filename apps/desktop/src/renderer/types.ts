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

export interface VectorStoreCapabilities {
  list_documents: boolean;
  delete_documents: boolean;
  browse_chunks: boolean;
  drop_collection: boolean;
  reconcile: boolean;
  fts: boolean;
  metrics: string[];
  requires_local_uri: boolean;
}

export interface VectorStoreBackendInfo {
  id: string;
  display_name: string;
  capabilities: VectorStoreCapabilities;
}

export interface VectorDocumentSummary {
  asset_id: string;
  file_name: string;
  source: string;
  chunk_count: number;
  is_unidentified: boolean;
  sources: string[];
}

export interface VectorDocumentsResponse {
  collection_name: string;
  backend: string;
  backend_label: string;
  uri: string;
  record_state: "registered" | "unregistered";
  documents: VectorDocumentSummary[];
  total_documents: number;
  total_chunks: number;
  unidentified_chunk_count: number;
  recorded_document_count: number | null;
  recorded_chunk_count: number | null;
  drift_detected: boolean;
  truncated: boolean;
}

export interface DeleteVectorDocumentsResponse {
  success: boolean;
  collection_name: string;
  backend: string;
  uri: string;
  deleted_chunks: number;
  remaining_chunks: number;
  remaining_documents: number;
  remaining_unidentified_chunks: number;
  dropped_collection: boolean;
  deleted_record?: boolean;
  sync_status: "ok" | "partial_failure";
  sync_error?: string;
  reconcile_available?: boolean;
}

export interface DeleteVectorIndexResponse {
  success: boolean;
  collection_name: string;
  backend: string;
  uri: string;
  dropped_collection: boolean;
  deleted_record?: boolean;
  sync_status: "ok" | "partial_failure";
  sync_error?: string;
  reconcile_available?: boolean;
}

export interface ReconcileVectorIndexResponse {
  status: string;
  action: "removed_missing_or_empty" | "updated_counts" | "registered_unregistered";
  collection_name: string;
  backend: string;
  uri: string;
  document_count: number;
  chunk_count: number;
  unidentified_chunk_count?: number;
  dropped_collection?: boolean;
  deleted_record?: boolean;
}

export interface ClearVectorStoresResponse {
  success: boolean;
  sync_status: "ok" | "partial_failure";
  cleared_collections: Array<{
    collection_name: string;
    backend: string;
    uri: string;
    record_state: "registered" | "unregistered";
    dropped_collection: boolean;
    deleted_record: boolean;
  }>;
  deleted_records: number;
  partial_failures: Array<{
    collection_name: string | null;
    backend: string;
    uri: string | null;
    error: string;
    dropped_collection?: boolean;
  }>;
  reconcile_available?: boolean;
}

export interface IndexRecord {
  id: string;
  workflow_id?: string | null;
  collection_name: string;
  embedder_model: string;
  dimension: number;
  chunker_hash: string;
  prefix_scheme?: string;
  uri?: string | null;
  backend?: string;
  backend_label?: string;
  capabilities?: Partial<VectorStoreCapabilities>;
  record_state?: "registered" | "unregistered";
  unregistered?: boolean;
  status: "fresh" | "stale" | "mismatch" | "missing" | "legacy";
  document_count: number;
  chunk_count: number;
  updated_at: string;
}

export interface KnowledgeBaseRevision {
  kb_id: string;
  revision: number;
  manifest_hash: string;
  ingestion_pipeline_id?: string | null;
  embedding: {
    provider?: string | null;
    model?: string | null;
    dimension?: number | null;
    prefix_scheme?: string | null;
    legacy?: boolean;
  };
  chunking: {
    algo_version?: string | null;
    method?: string | null;
    chunk_size?: number | null;
    chunk_overlap?: number | null;
    length_unit?: string | null;
    tiktoken_encoding?: string | null;
    min_chunk_size?: number | null;
    chunker_hash?: string | null;
    legacy?: boolean;
    parameters_unknown?: boolean;
  };
  documents: Array<{
    asset_id: string;
    file_name: string;
    source: string;
    chunk_count: number;
    content_hash?: string | null;
    is_unidentified?: boolean;
  }>;
  document_count: number;
  chunk_count: number;
  change_reason: string;
  source_run_id?: string | null;
  created_at: string;
  revision_created?: boolean;
}

export interface KnowledgeBaseRecord {
  id: string;
  display_name: string;
  description: string;
  backend: string;
  uri: string;
  collection_name: string;
  created_by_pipeline_id?: string | null;
  active_revision: number;
  frozen: boolean;
  sync_status: "ok" | "needs_reconcile" | string;
  last_sync_error?: string | null;
  is_legacy?: boolean;
  latest_manifest?: KnowledgeBaseRevision | null;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeBaseDetailResponse extends KnowledgeBaseRecord {
  revisions: KnowledgeBaseRevision[];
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
  originalDurationMs?: number | null;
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
  messageId?: string;
  sessionId?: string;
  workflowId?: string;
  workflowName?: string;
  traceAvailable?: boolean;
  query: string;
  answer: string;
  status: "streaming" | "done" | "error" | "cancelled" | "interrupted";
  error?: string | null;
  sourcesCount?: number;
  cachedCount?: number;
  durationMs?: number;
  createdAt: number;
}

export interface ChatSessionSummary {
  id: string;
  workflow_id: string;
  workflow_name: string;
  title: string;
  message_count: number;
  last_message_preview: string;
  created_at: string;
  updated_at: string;
}

export interface ChatMessageRecord {
  id: string;
  session_id: string;
  run_id: string | null;
  client_request_id?: string | null;
  workflow_id: string;
  workflow_name_snapshot: string;
  query: string;
  answer: string;
  status: "streaming" | "done" | "error" | "cancelled" | "interrupted";
  error: string | null;
  sources_count: number;
  cached_count: number;
  duration_ms: number | null;
  trace_available: boolean;
  created_at: string;
  updated_at: string;
}

export interface ChatSessionListResponse {
  sessions: ChatSessionSummary[];
  next_cursor: string | null;
}

export interface ChatMessageListResponse {
  messages: ChatMessageRecord[];
  has_more: boolean;
  next_before: string | null;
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
  role: "primary";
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
    wall_ms?: number | null;
  };
  node_runs: NodeRun[];
  event_stream?: RunEventStreamMeta;
}

// -- Workflow Comparison Types ----------------------------------------------

export type ComparisonStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "finished"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted";

export type CacheMode = "cold" | "warm_isolated" | "shared";
export type ExecutionOrder = "alternating" | "ab" | "ba";
export type SnapshotPolicy = "warn_and_qualify" | "strict_require_consistent";

export interface ComparisonProtocol {
  cache_mode: CacheMode;
  execution_order: ExecutionOrder;
  repetitions: number;
  warmup_trials: number;
  concurrency: "sequential";
  snapshot_policy: SnapshotPolicy;
  equivalence_margin?: number | null;
  include_security_suite?: boolean;
}

export interface RelevanceJudgment {
  asset_id?: string | null;
  chunk_id?: string | null;
  source_spans?: number[][] | null;
  page?: number | null;
  start_ms?: number | null;
  end_ms?: number | null;
  grade?: number;
  coord_semantics?: "0based_end_exclusive";
}

export interface ComparisonTestCaseInput {
  query: string;
  expected_answer?: string | null;
  relevant_items?: RelevanceJudgment[];
  eval_k?: number | null;
}

export interface MetricResult {
  metric_id: string;
  version: string;
  level: "chunk" | "evidence" | "context" | "system";
  fairness_level:
    | "span_verified"
    | "time_verified"
    | "page_verified"
    | "asset_only"
    | "chunk_id_only"
    | "not_required"
    | "unavailable";
  value: number | string | boolean | Record<string, unknown> | null;
  unit: string;
  status: "ok" | "partial" | "unavailable" | "not_applicable" | "error";
  inputs_available: string[];
  missing_reason?: string | null;
  evidence?: Record<string, unknown>;
  warnings?: string[];
}

export interface ScorecardRow {
  metric_id: string;
  unit: string;
  level: string;
  fairness_level: string;
  status: string;
  mean_a: number | null;
  mean_b: number | null;
  delta_b_minus_a: number | null;
  missing_reason?: string | null;
  warnings?: string[];
}

export interface TopologyDiff {
  has_topology_changes: boolean;
  added_nodes: Array<{ node_id: string; node_type?: string; role?: string; depth: number }>;
  removed_nodes: Array<{ node_id: string; node_type?: string; role?: string; depth: number }>;
  added_edges: Array<{ source: string; source_port: string; target: string; target_port: string }>;
  removed_edges: Array<{ source: string; source_port: string; target: string; target_port: string }>;
  order_changes: Array<{ canonical_id: string; node_a_id: string; node_b_id: string; depth_a: number; depth_b: number }>;
  fan_out_changes: Array<{ node: string; out_a: number; out_b: number }>;
  fan_in_changes: Array<{ node: string; in_a: number; in_b: number }>;
  routing_changes: Array<{
    node: string;
    node_type: string;
    routes_a: Array<{ port: string; target: string }>;
    routes_b: Array<{ port: string; target: string }>;
  }>;
  added_loops: string[][];
  removed_loops: string[][];
  parallel_stage_changes: {
    max_parallel_width_a: number;
    max_parallel_width_b: number;
    stages_a: Record<string, string[]>;
    stages_b: Record<string, string[]>;
  };
  summary: string[];
}

export interface BootstrapCIItem {
  metric_id: string;
  status: "ok" | "unavailable";
  n: number;
  mean_delta: number | null;
  median_delta: number | null;
  ci_low: number | null;
  ci_high: number | null;
  confidence: number;
  crosses_zero: boolean | null;
  equivalence_margin: number | null;
  equivalent: boolean | null;
  missing_reason?: string | null;
  warnings: string[];
}

export interface DistributionSummary {
  status: "ok" | "unavailable";
  n: number;
  min?: number;
  whisker_low?: number;
  q1?: number;
  median?: number;
  q3?: number;
  whisker_high?: number;
  max?: number;
  iqr?: number;
  outliers: number[];
  kde: Array<[number, number]>;
}

export interface LatencyPercentiles {
  status: "ok" | "unavailable";
  n: number;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
  p99_reason?: string | null;
  p95_warning?: string | null;
  min_p99_samples?: number;
}

export interface TrialOrderPoint {
  seq: number;
  side: string;
  case_index: number;
  trial_index: number;
  wall_ms: number | null;
  cache_hits: number;
  warmup_excluded: boolean;
  status: string;
}

export interface ComparisonStats {
  stats_version: string;
  confidence_intervals: BootstrapCIItem[];
  distributions: {
    answer_composite?: { a: DistributionSummary; b: DistributionSummary };
    wall_ms?: { a: DistributionSummary; b: DistributionSummary };
  };
  latency_percentiles: { a: LatencyPercentiles; b: LatencyPercentiles };
  trial_order_series: TrialOrderPoint[];
  outcomes: {
    a: { succeeded: number; partial: number; failed: number; cancelled: number; interrupted: number };
    b: { succeeded: number; partial: number; failed: number; cancelled: number; interrupted: number };
  };
  failing_nodes: {
    a: Array<{ node_id: string; count: number }>;
    b: Array<{ node_id: string; count: number }>;
  };
}

export interface JudgeConfigSpec {
  enabled: boolean;
  provider_profile: string;
  model: string;
  api_base?: string | null;
  temperature: number;
  grant_id?: string | null;
}

export interface SwapOperation {
  kind: "replace_node" | "config_transplant" | "insert_node" | "splice_out_node";
  base_side: "a" | "b";
  source_node_id?: string | null;
  target_node_id?: string | null;
  target_edge?: GraphEdge | null;
  port_mapping?: Record<string, string>;
}

export interface ConfigDiffEntry {
  key: string;
  status: "added" | "removed" | "changed";
  a: unknown;
  b: unknown;
}

export interface AlignedComponentRow {
  node_a_id: string | null;
  node_b_id: string | null;
  node_a_type: string | null;
  node_b_type: string | null;
  diff_status: "unchanged" | "changed_config" | "replaced_type" | "removed" | "added";
  config_diffs: ConfigDiffEntry[];
  config_a: Record<string, unknown> | null;
  config_b: Record<string, unknown> | null;
  match_confidence: number;
  match_reason: string;
  ambiguous: boolean;
  alternative_node_ids: string[];
  eligible_for_attribution: boolean;
  swap_plan_ids?: string[];
}

export interface SwapPlanItem {
  plan_id: string;
  label: string;
  eligible: boolean;
  reason: string;
  base_side: "a" | "b";
  operation: SwapOperation | null;
  swapped_graph_hash?: string;
  trust_changed?: boolean;
}

export interface WorkflowAlignmentPayload {
  alignment_version: string;
  order_a: string[];
  order_b: string[];
  components: AlignedComponentRow[];
  swap_plans: SwapPlanItem[];
  summary: {
    total_rows: number;
    unchanged_count: number;
    changed_config_count: number;
    replaced_count: number;
    removed_count: number;
    added_count: number;
    ambiguous_count: number;
  };
}

export interface JudgeRequirementInfo {
  enabled: boolean;
  requires_external_consent: boolean;
  provider?: string | null;
  resolved_model?: string | null;
  api_base?: string | null;
  resolved_origin?: string | null;
  data_categories?: string[];
}

export interface ComparisonPreviewResponse {
  workflow_a_ref: string;
  workflow_b_ref: string;
  name_a: string;
  name_b: string;
  graph_a_hash: string;
  graph_b_hash: string;
  template_a_version?: string | null;
  template_b_version?: string | null;
  index_compatibility: "compatible" | "warning" | "mismatch" | string;
  index_issues: string[];
  corpus_snapshot_consistent: boolean;
  corpus_snapshot_state: string;
  comparison_scope?: "workflow_only" | "indexing_experiment" | string;
  snapshot_reasons: string[];
  snapshot_manifest_hash: string;
  alignment: WorkflowAlignmentPayload & { topology_diff?: TopologyDiff };
  judge_requirement: JudgeRequirementInfo;
}

export interface DeterministicIndicators {
  scoring_version: string;
  run_status: string;
  answer_present: boolean;
  is_refusal: boolean;
  has_reference: boolean;
  excluded_no_finished_trials?: boolean;
  query_term_overlap: number | null;
  answer_context_lexical_overlap: number | null;
  answer_context_note: string;
  reference_match: number | null;
  evidence_coverage_estimate: number | null;
  completeness_notice: string;
  deterministic_indicator_composite: number | null;
  retrieved_chunk_count: number;
}

export interface SideOperationalMetrics {
  succeeded: boolean;
  partial_success?: boolean;
  median_wall_ms: number | null;
  cache_hits: number;
  actual_cost_usd: number | null;
  cost_completeness: string;
  cached_original_cost_usd?: number | null;
  estimated_uncached_cost_usd?: number | null;
  failing_nodes?: string[];
}

export interface TraceNodePreview {
  node_id: string;
  iteration: number;
  duration_ms?: number | null;
  original_duration_ms?: number | null;
  cache_hit: boolean;
  error?: string | null;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;
  tokens_partial?: boolean;
  cost_usd?: number | null;
  cost_source?: string | null;
  request_count?: number;
  cached_original_cost_usd?: number | null;
  cached_original_cost_source?: string | null;
  inputs_preview?: unknown;
  outputs_preview?: unknown;
}

export interface ComparisonTrialRecord {
  id: string;
  comparison_id: string;
  case_id: string;
  case_index: number;
  trial_index: number;
  side: "a" | "b";
  execution_order: string;
  run_id: string;
  status: string;
  elapsed_ms?: number | null;
  cache_mode: string;
  cache_hits: number;
  warmup_excluded: boolean;
  traces: TraceNodePreview[];
  result?: { answer?: string; telemetry?: Record<string, unknown> } | null;
  error?: string | null;
}

export interface ComparisonCaseRecord {
  id: string;
  comparison_id: string;
  case_index: number;
  query: string;
  expected_answer?: string | null;
  status: string;
  deterministic_a?: DeterministicIndicators | null;
  deterministic_b?: DeterministicIndicators | null;
  judge?: {
    judge_status: string;
    judge_error?: string | null;
    judge_notice?: string | null;
    judge_model?: string | null;
    winner?: "a" | "b" | "tie" | null;
    score_a?: { relevance: number; groundedness: number; completeness: number; clarity: number; overall: number; reason: string } | null;
    score_b?: { relevance: number; groundedness: number; completeness: number; clarity: number; overall: number; reason: string } | null;
    summary?: string | null;
    usage?: Record<string, unknown> | null;
  } | null;
  operational_a?: SideOperationalMetrics | null;
  operational_b?: SideOperationalMetrics | null;
  relevance_judgments?: RelevanceJudgment[] | null;
  evaluator_results?: {
    a?: Record<string, MetricResult[]>;
    b?: Record<string, MetricResult[]>;
  } | null;
  error?: string | null;
  trials?: ComparisonTrialRecord[];
}

export interface ComparisonSwapRecord {
  id: string;
  comparison_id: string;
  case_id: string;
  base_side: "a" | "b";
  operation: SwapOperation;
  transformation_diff: Record<string, unknown>;
  base_graph_hash: string;
  swapped_graph_hash: string;
  swapped_run_id: string;
  status: string;
  baseline_snapshot?: Record<string, unknown> | null;
  swapped_snapshot?: {
    answer?: string;
    deterministic?: DeterministicIndicators;
    telemetry?: Record<string, unknown>;
    traces_preview?: TraceNodePreview[];
    wall_ms?: number | null;
  } | null;
  attribution?: {
    delta_indicator_composite?: number | null;
    delta_wall_ms?: number | null;
    delta_actual_cost_usd?: number | null;
    outcome?: string;
  } | null;
  error?: string | null;
}

export interface QualityVerdictDetail {
  status: "decided" | "tie" | "blocked" | "inconclusive" | "not_configured" | "partial" | "failed";
  winner: "a" | "b" | "tie" | "inconclusive" | null;
  confidence: "high" | "moderate" | "low" | "inconclusive";
  threshold_used: number;
  median_delta_b_minus_a: number | null;
  delta_iqr: number;
  ci?: {
    ci_low: number | null;
    ci_high: number | null;
    crosses_zero: boolean | null;
    n?: number;
  } | null;
  case_wins: { a: number; b: number; tie: number };
  reason: string;
}

export interface RecommendationDetail {
  side: "a" | "b" | "tie" | "inconclusive";
  basis:
    | "quality_judge"
    | "quality_deterministic"
    | "reliability"
    | "latency"
    | "cost"
    | "blocked"
    | "tie";
  confidence: "high" | "moderate" | "low" | "inconclusive";
  reason: string;
}

export interface CaseVerdictDetail {
  winner_deterministic: "a" | "b" | "tie" | "inconclusive";
  winner_judge: "a" | "b" | "tie" | null;
  delta_deterministic: number | null;
  delta_judge: number | null;
  threshold_deterministic: number;
  threshold_judge: number;
}

export interface RetrievalVerdictDetail {
  status: "decided" | "tie" | "blocked" | "not_available";
  winner: "a" | "b" | "tie" | "inconclusive" | null;
  metrics_won: { a: number; b: number; tie: number };
  metrics_total: number;
  chunk_count_a?: number | null;
  chunk_count_b?: number | null;
  deadband: number;
  reason: string;
}

export interface ComparisonVerdictSummary {
  verdict_version?: string;
  winner: "a" | "b" | "inconclusive";
  confidence: "high" | "moderate" | "low" | "inconclusive";
  verdicts?: {
    deterministic: QualityVerdictDetail;
    llm_judge: QualityVerdictDetail;
    retrieval?: RetrievalVerdictDetail;
  };
  recommendation?: RecommendationDetail;
  case_verdicts?: Record<string, CaseVerdictDetail>;
  answer_quality: {
    scoring_version: string;
    evaluation_mode: string;
    threshold_used: number;
    median_score_delta_b_minus_a: number;
    score_delta_iqr: number;
    excluded_cases?: number;
    case_wins: { a: number; b: number; inconclusive: number };
    mean_query_overlap_a?: number | null;
    mean_query_overlap_b?: number | null;
    mean_context_lexical_a?: number | null;
    mean_context_lexical_b?: number | null;
    mean_reference_match_a?: number | null;
    mean_reference_match_b?: number | null;
    mean_judge_overall_a?: number | null;
    mean_judge_overall_b?: number | null;
    verdict_qualified: boolean;
    limitations: string[];
  };
  operational_metrics: {
    success_rate_a: number;
    success_rate_b: number;
    partial_failure_rate: number;
    total_trials_a?: number | null;
    total_trials_b?: number | null;
    failed_trials_a?: number | null;
    failed_trials_b?: number | null;
    trial_failure_rate_a?: number | null;
    trial_failure_rate_b?: number | null;
    median_wall_ms_a?: number | null;
    median_wall_ms_b?: number | null;
    wall_ms_iqr_a?: number;
    wall_ms_iqr_b?: number;
    latency_ci?: {
      ci_low: number | null;
      ci_high: number | null;
      crosses_zero: boolean | null;
      n?: number;
    } | null;
    actual_cost_usd_a?: number | null;
    cost_completeness_a?: string;
    actual_cost_usd_b?: number | null;
    cost_completeness_b?: string;
    cached_original_cost_usd_a?: number | null;
    cached_original_cost_usd_b?: number | null;
    estimated_uncached_cost_usd_a?: number | null;
    estimated_uncached_cost_usd_b?: number | null;
    judge_cost_usd?: number | null;
    judge_cost_completeness?: string;
    judge_total_tokens?: number | null;
    judge_request_count?: number;
    cache_mode: string;
    total_cache_hits_a: number;
    total_cache_hits_b: number;
  };
  scorecard?: Record<string, ScorecardRow[]>;
  stats?: ComparisonStats;
}

export interface ComparisonDetail {
  id: string;
  dataset_name?: string | null;
  workflow_a_ref: string;
  workflow_b_ref: string;
  name_a: string;
  name_b: string;
  graph_a: GraphDefinition;
  graph_b: GraphDefinition;
  graph_a_hash: string;
  graph_b_hash: string;
  template_a_version?: string | null;
  template_b_version?: string | null;
  protocol: ComparisonProtocol;
  protocol_hash: string;
  snapshot_manifest_hash: string;
  cases_input_hash: string;
  scoring_version: string;
  alignment_version: string;
  version_compatibility?: {
    compatible: boolean;
    scoring_version: string;
    current_scoring_version: string;
    alignment_version: string;
    current_alignment_version: string;
    warnings: string[];
  } | null;
  judge_config?: JudgeConfigSpec | null;
  status: ComparisonStatus;
  index_compatibility: string;
  corpus_snapshot_consistent: boolean;
  corpus_snapshot_state: string;
  comparison_scope?: "workflow_only" | "indexing_experiment" | string;
  snapshot_policy: string;
  has_side_effects: boolean;
  alignment: WorkflowAlignmentPayload & { topology_diff?: TopologyDiff };
  summary?: ComparisonVerdictSummary | null;
  error?: string | null;
  created_at: string;
  finished_at?: string | null;
  cases: ComparisonCaseRecord[];
  swaps: ComparisonSwapRecord[];
}

export interface ComparisonListItem {
  id: string;
  workflow_a_ref: string;
  workflow_b_ref: string;
  name_a: string;
  name_b: string;
  status: ComparisonStatus;
  index_compatibility: string;
  corpus_snapshot_consistent: boolean;
  corpus_snapshot_state: string;
  comparison_scope?: "workflow_only" | "indexing_experiment" | string;
  snapshot_policy: string;
  summary?: ComparisonVerdictSummary | null;
  error?: string | null;
  created_at: string;
  finished_at?: string | null;
}

