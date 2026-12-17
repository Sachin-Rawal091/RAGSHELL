import React from "react";
import { ArrowLeftRight, AlertTriangle, CheckCircle2, ShieldAlert, ShieldCheck } from "lucide-react";
import type {
  CacheMode,
  ComparisonPreviewResponse,
  ComparisonProtocol,
  ExecutionOrder,
  JudgeConfigSpec,
  ProviderProfileRecord,
  SnapshotPolicy,
  WorkflowSummary,
  WorkflowTemplateSummary,
} from "../../types";
import { normalizeWorkflowRef } from "../../utils/routeUtils";
import { Badge, Button, Input } from "../ui/primitives";

interface WorkflowSelectorProps {
  workflowARef: string;
  workflowBRef: string;
  savedWorkflows: WorkflowSummary[];
  templates: WorkflowTemplateSummary[];
  protocol: ComparisonProtocol;
  judgeConfig: JudgeConfigSpec;
  providerProfiles: ProviderProfileRecord[];
  preview: ComparisonPreviewResponse | null;
  previewLoading: boolean;
  previewError: string | null;
  disabled: boolean;
  onChangeWorkflowA: (ref: string) => void;
  onChangeWorkflowB: (ref: string) => void;
  onSwapSides: () => void;
  onChangeProtocol: (next: ComparisonProtocol) => void;
  onChangeJudgeConfig: (next: JudgeConfigSpec) => void;
  onAuthorizeJudge: () => void;
  authorizingJudge: boolean;
}

export const WorkflowSelector: React.FC<WorkflowSelectorProps> = ({
  workflowARef,
  workflowBRef,
  savedWorkflows,
  templates,
  protocol,
  judgeConfig,
  providerProfiles,
  preview,
  previewLoading,
  previewError,
  disabled,
  onChangeWorkflowA,
  onChangeWorkflowB,
  onSwapSides,
  onChangeProtocol,
  onChangeJudgeConfig,
  onAuthorizeJudge,
  authorizingJudge,
}) => {
  const renderWorkflowSelect = (label: string, id: string, value: string, onChange: (v: string) => void) => (
    <div style={{ flex: 1, minWidth: "240px", display: "flex", flexDirection: "column", gap: "6px" }}>
      <label htmlFor={id} style={{ fontSize: "12px", fontWeight: 600, color: "var(--rs-fg-muted)" }}>
        {label}
      </label>
      <select
        id={id}
        className="rs-input"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Select workflow or template...</option>
        {savedWorkflows.length > 0 && (
          <optgroup label="Saved Workflows">
            {savedWorkflows.map((wf) => (
              <option key={`saved:${wf.id}`} value={normalizeWorkflowRef(wf.id)}>
                {wf.name} (Saved · {wf.mode})
              </option>
            ))}
          </optgroup>
        )}
        {templates.length > 0 && (
          <optgroup label="Starter Templates">
            {templates.map((tpl) => (
              <option key={`template:${tpl.id}`} value={`template:${tpl.id}`}>
                {tpl.name} (Template · {tpl.category})
              </option>
            ))}
          </optgroup>
        )}
      </select>
    </div>
  );

  const idxTone =
    preview?.index_compatibility === "compatible"
      ? "success"
      : preview?.index_compatibility === "warning"
      ? "warning"
      : "danger";

  const snapTone = preview?.corpus_snapshot_consistent ? "success" : "warning";

  return (
    <section aria-label="Workflow Selectors and Execution Protocol" className="rs-cmp-card">
      <div style={{ display: "flex", alignItems: "flex-end", gap: "12px", flexWrap: "wrap" }}>
        {renderWorkflowSelect("Workflow A (Baseline)", "cmp-wf-a", workflowARef, onChangeWorkflowA)}
        <Button
          variant="secondary"
          size="md"
          disabled={disabled || (!workflowARef && !workflowBRef)}
          onClick={onSwapSides}
          title="Swap Workflow A and Workflow B"
          aria-label="Swap Workflow A and Workflow B"
        >
          <ArrowLeftRight size={14} aria-hidden="true" />
          A ↔ B
        </Button>
        {renderWorkflowSelect("Workflow B (Candidate)", "cmp-wf-b", workflowBRef, onChangeWorkflowB)}
      </div>

      {/* Snapshot Hash Provenance Badges */}
      {preview && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "10px",
            marginTop: "10px",
            fontSize: "11px",
            color: "var(--rs-fg-muted)",
          }}
        >
          <span>
            A Hash: <code className="rs-mono">{preview.graph_a_hash.slice(0, 10)}</code>
            {preview.template_a_version ? ` (${preview.template_a_version.slice(0, 16)})` : ""}
          </span>
          <span>·</span>
          <span>
            B Hash: <code className="rs-mono">{preview.graph_b_hash.slice(0, 10)}</code>
            {preview.template_b_version ? ` (${preview.template_b_version.slice(0, 16)})` : ""}
          </span>
        </div>
      )}

      {/* Execution Protocol Controls */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
          gap: "10px",
          marginTop: "12px",
          paddingTop: "12px",
          borderTop: "1px solid var(--rs-border)",
        }}
      >
        <div>
          <label htmlFor="cmp-cache-mode" className="rs-cmp-label">
            Cache Policy
          </label>
          <select
            id="cmp-cache-mode"
            className="rs-input"
            value={protocol.cache_mode}
            disabled={disabled}
            onChange={(e) => {
              const cm = e.target.value as CacheMode;
              onChangeProtocol({
                ...protocol,
                cache_mode: cm,
                warmup_trials: cm === "warm_isolated" ? protocol.warmup_trials : 0,
              });
            }}
          >
            <option value="cold">Cold (reads &amp; writes off)</option>
            <option value="warm_isolated">Warm Isolated (separate caches)</option>
            <option value="shared">Shared Global Cache (observational)</option>
          </select>
        </div>

        <div>
          <label htmlFor="cmp-order" className="rs-cmp-label">
            Execution Order
          </label>
          <select
            id="cmp-order"
            className="rs-input"
            value={protocol.execution_order}
            disabled={disabled}
            onChange={(e) =>
              onChangeProtocol({ ...protocol, execution_order: e.target.value as ExecutionOrder })
            }
          >
            <option value="alternating">Alternating A/B per case/trial</option>
            <option value="ab">Always A then B</option>
            <option value="ba">Always B then A</option>
          </select>
        </div>

        <div>
          <label htmlFor="cmp-reps" className="rs-cmp-label">
            Trials / Case
          </label>
          <select
            id="cmp-reps"
            className="rs-input"
            value={String(protocol.repetitions)}
            disabled={disabled}
            onChange={(e) =>
              onChangeProtocol({ ...protocol, repetitions: Number(e.target.value) || 1 })
            }
          >
            {[1, 2, 3, 5].map((n) => (
              <option key={n} value={String(n)}>
                {n} {n === 1 ? "trial" : "trials"} (Sequential)
              </option>
            ))}
          </select>
        </div>

        {protocol.cache_mode === "warm_isolated" && (
          <div>
            <label htmlFor="cmp-warmup" className="rs-cmp-label">
              Warmup Run
            </label>
            <select
              id="cmp-warmup"
              className="rs-input"
              value={String(protocol.warmup_trials)}
              disabled={disabled}
              onChange={(e) =>
                onChangeProtocol({ ...protocol, warmup_trials: Number(e.target.value) })
              }
            >
              <option value="0">0 warmup (first measured)</option>
              <option value="1">1 excluded warmup / case</option>
            </select>
          </div>
        )}

        <div>
          <label htmlFor="cmp-snap-policy" className="rs-cmp-label">
            Snapshot Policy
          </label>
          <select
            id="cmp-snap-policy"
            className="rs-input"
            value={protocol.snapshot_policy}
            disabled={disabled}
            onChange={(e) =>
              onChangeProtocol({ ...protocol, snapshot_policy: e.target.value as SnapshotPolicy })
            }
          >
            <option value="warn_and_qualify">Warn &amp; Qualify if unverified</option>
            <option value="strict_require_consistent">Strict (require verified snapshot)</option>
          </select>
        </div>
      </div>

      {/* Optional Blind LLM Judge Configuration + Main Grant */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "flex-end",
          gap: "10px",
          marginTop: "12px",
          paddingTop: "12px",
          borderTop: "1px solid var(--rs-border)",
        }}
      >
        <div style={{ minWidth: "200px" }}>
          <label htmlFor="cmp-judge-enable" className="rs-cmp-label">
            Evaluation Mode
          </label>
          <select
            id="cmp-judge-enable"
            className="rs-input"
            value={judgeConfig.enabled ? "judge" : "indicators"}
            disabled={disabled}
            onChange={(e) =>
              onChangeJudgeConfig({
                ...judgeConfig,
                enabled: e.target.value === "judge",
                grant_id: null,
              })
            }
          >
            <option value="indicators">Deterministic Indicators Only (det-v1.0)</option>
            <option value="judge">Deterministic + Blind LLM Judge (rag-judge-v1)</option>
          </select>
        </div>

        {judgeConfig.enabled && (
          <>
            <div style={{ minWidth: "160px" }}>
              <label htmlFor="cmp-judge-prof" className="rs-cmp-label">
                Judge Provider Profile
              </label>
              <select
                id="cmp-judge-prof"
                className="rs-input"
                value={judgeConfig.provider_profile}
                disabled={disabled}
                onChange={(e) =>
                  onChangeJudgeConfig({
                    ...judgeConfig,
                    provider_profile: e.target.value,
                    grant_id: null,
                  })
                }
              >
                <option value="auto">auto (infer from model)</option>
                {providerProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id} ({p.provider})
                  </option>
                ))}
              </select>
            </div>
            <div style={{ flex: 1, minWidth: "190px" }}>
              <label htmlFor="cmp-judge-model" className="rs-cmp-label">
                Judge Model
              </label>
              <Input
                id="cmp-judge-model"
                placeholder="e.g. ollama/llama3.1:8b or gpt-5.4-mini"
                value={judgeConfig.model}
                disabled={disabled}
                onChange={(e) =>
                  onChangeJudgeConfig({
                    ...judgeConfig,
                    model: e.target.value,
                    grant_id: null,
                  })
                }
              />
            </div>

            {preview?.judge_requirement?.requires_external_consent ? (
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                {judgeConfig.grant_id ? (
                  <Badge tone="success">
                    <ShieldCheck size={12} aria-hidden="true" />
                    External Transfer Granted
                  </Badge>
                ) : (
                  <Badge tone="warning">
                    <ShieldAlert size={12} aria-hidden="true" />
                    External Consent Required
                  </Badge>
                )}
                <Button
                  variant="secondary"
                  size="md"
                  disabled={disabled || authorizingJudge || !judgeConfig.model.trim()}
                  onClick={onAuthorizeJudge}
                >
                  {authorizingJudge
                    ? "Authorizing..."
                    : judgeConfig.grant_id
                    ? "Re-authorize Judge"
                    : "Authorize External Judge..."}
                </Button>
              </div>
            ) : judgeConfig.model.trim() ? (
              <Badge tone="info">Local Endpoint · Direct Execution</Badge>
            ) : null}
          </>
        )}
      </div>

      {/* Preflight Index Compatibility & Corpus Snapshot Consistency */}
      {previewLoading && (
        <div style={{ marginTop: "10px", fontSize: "12px", color: "var(--rs-fg-muted)" }}>
          Checking workflow alignment, index compatibility, and corpus snapshot state...
        </div>
      )}
      {previewError && (
        <div role="alert" className="rs-cmp-alert rs-cmp-alert-danger" style={{ marginTop: "10px" }}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{previewError}</span>
        </div>
      )}
      {preview && !previewError && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "12px" }}>
          <Badge tone={idxTone}>
            {preview.index_compatibility === "compatible" ? (
              <CheckCircle2 size={11} aria-hidden="true" />
            ) : (
              <AlertTriangle size={11} aria-hidden="true" />
            )}
            Index Config: {preview.index_compatibility}
          </Badge>
          <Badge tone={snapTone}>
            {preview.corpus_snapshot_consistent ? (
              <CheckCircle2 size={11} aria-hidden="true" />
            ) : (
              <AlertTriangle size={11} aria-hidden="true" />
            )}
            Corpus Snapshot: {preview.corpus_snapshot_state}
          </Badge>
          {preview.index_issues.concat(preview.snapshot_reasons).map((msg, i) => (
            <span key={i} style={{ fontSize: "11px", color: "#fcd34d" }}>
              {msg}
            </span>
          ))}
        </div>
      )}
    </section>
  );
};
