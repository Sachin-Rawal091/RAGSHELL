import React, { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Database,
  FileText,
  Play,
  Plus,
  Search,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { fetchIndexChunks, fetchIndices, type IndexedChunkPreview } from "../../api";
import type { ComparisonTestCaseInput, RelevanceJudgment } from "../../types";
import { MAX_COMPARE_CASES, parseBulkTestCases } from "../../utils/comparisonUtils";
import { Button, Input } from "../ui/primitives";

interface TestCaseEditorProps {
  cases: ComparisonTestCaseInput[];
  onChangeCases: (next: ComparisonTestCaseInput[]) => void;
  onRun: () => void;
  onCancel: () => void;
  canRun: boolean;
  isRunning: boolean;
  isCancelling: boolean;
}

const SAMPLE_CASES: ComparisonTestCaseInput[] = [
  {
    query: "How do documents flow through ingestion into vector retrieval?",
    expected_answer: "Documents are loaded, split into chunks, embedded with matching dimensions, and stored in LanceDB for vector retrieval.",
  },
  {
    query: "What enforces embedding compatibility between ingestion and querying?",
    expected_answer: "The embedding fingerprint matches modality, embedder model, vector dimension, and chunker hash before querying.",
  },
  {
    query: "When is a component bypass valid?",
    expected_answer: null,
  },
];

function formatSpanText(spans?: number[][] | null): string {
  if (!spans || spans.length === 0) return "";
  return spans.map(([s, e]) => `${s}-${e}`).join(", ");
}

function parseSpanText(raw: string): number[][] | null {
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const spans: number[][] = [];
  for (const part of parts) {
    const m = part.match(/^(\d+)\s*[-:]\s*(\d+)$/);
    if (!m) return null;
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end) {
      return null;
    }
    spans.push([start, end]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  return spans;
}

export const TestCaseEditor: React.FC<TestCaseEditorProps> = ({
  cases,
  onChangeCases,
  onRun,
  onCancel,
  canRun,
  isRunning,
  isCancelling,
}) => {
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const [expandedEvidence, setExpandedEvidence] = useState<Record<number, boolean>>({});
  const [spanDrafts, setSpanDrafts] = useState<Record<string, string>>({});

  // Indexed Docs evidence picker state
  const [pickerCaseIdx, setPickerCaseIdx] = useState<number | null>(null);
  const [pickerIndices, setPickerIndices] = useState<string[]>([]);
  const [pickerCollection, setPickerCollection] = useState<string>("");
  const [pickerQuery, setPickerQuery] = useState<string>("");
  const [pickerItems, setPickerItems] = useState<IndexedChunkPreview[]>([]);
  const [pickerTotal, setPickerTotal] = useState<number>(0);
  const [pickerLoading, setPickerLoading] = useState<boolean>(false);
  const [pickerError, setPickerError] = useState<string | null>(null);

  useEffect(() => {
    if (pickerCaseIdx === null) return;
    let active = true;
    setPickerError(null);
    fetchIndices()
      .then((rows) => {
        if (!active) return;
        const names = (rows || [])
          .filter((r) => r && r.status !== "missing" && r.collection_name)
          .map((r) => String(r.collection_name));
        setPickerIndices(names);
        setPickerCollection((prev) => (prev && names.includes(prev) ? prev : names[0] || ""));
      })
      .catch((err) => {
        if (!active) return;
        setPickerError(err instanceof Error ? err.message : "Failed to load indices.");
      });
    return () => {
      active = false;
    };
  }, [pickerCaseIdx]);

  useEffect(() => {
    if (pickerCaseIdx === null || !pickerCollection) {
      setPickerItems([]);
      setPickerTotal(0);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      setPickerLoading(true);
      setPickerError(null);
      fetchIndexChunks(pickerCollection, { q: pickerQuery, limit: 30 })
        .then((res) => {
          if (!active) return;
          setPickerItems(res.items || []);
          setPickerTotal(res.total || 0);
        })
        .catch((err) => {
          if (!active) return;
          setPickerError(err instanceof Error ? err.message : "Failed to load chunks.");
        })
        .finally(() => {
          if (active) setPickerLoading(false);
        });
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pickerCaseIdx, pickerCollection, pickerQuery]);

  useEffect(() => {
    if (pickerCaseIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPickerCaseIdx(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pickerCaseIdx]);

  const attachPickedChunk = (chunk: IndexedChunkPreview) => {
    if (pickerCaseIdx === null) return;
    const current = cases[pickerCaseIdx]?.relevant_items ?? [];
    updateCase(pickerCaseIdx, {
      relevant_items: [
        ...current,
        {
          asset_id: chunk.asset_id || "",
          page: chunk.page ?? null,
          source_spans: chunk.source_spans ?? null,
          chunk_id: chunk.chunk_id || null,
          grade: 3,
          coord_semantics: "0based_end_exclusive",
        },
      ],
    });
    setExpandedEvidence((prev) => ({ ...prev, [pickerCaseIdx]: true }));
    setPickerCaseIdx(null);
  };

  const addCase = () => {
    if (cases.length >= MAX_COMPARE_CASES) return;
    onChangeCases([...cases, { query: "", expected_answer: null }]);
  };

  const removeCase = (idx: number) => {
    if (cases.length <= 1) return;
    onChangeCases(cases.filter((_, i) => i !== idx));
  };

  const updateCase = (idx: number, patch: Partial<ComparisonTestCaseInput>) => {
    onChangeCases(cases.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };

  const toggleEvidence = (idx: number) => {
    setExpandedEvidence((prev) => ({ ...prev, [idx]: !prev[idx] }));
  };

  const addEvidenceItem = (caseIdx: number) => {
    const current = cases[caseIdx]?.relevant_items ?? [];
    updateCase(caseIdx, {
      relevant_items: [
        ...current,
        {
          asset_id: "",
          page: null,
          source_spans: null,
          chunk_id: null,
          grade: 3,
          coord_semantics: "0based_end_exclusive",
        },
      ],
    });
    setExpandedEvidence((prev) => ({ ...prev, [caseIdx]: true }));
  };

  const updateEvidenceItem = (
    caseIdx: number,
    evIdx: number,
    patch: Partial<RelevanceJudgment>
  ) => {
    const next = [...(cases[caseIdx]?.relevant_items ?? [])];
    next[evIdx] = { ...next[evIdx], ...patch };
    updateCase(caseIdx, { relevant_items: next });
  };

  const removeEvidenceItem = (caseIdx: number, evIdx: number) => {
    const next = (cases[caseIdx]?.relevant_items ?? []).filter((_, i) => i !== evIdx);
    updateCase(caseIdx, { relevant_items: next });
    setSpanDrafts((prev) => {
      const copy = { ...prev };
      delete copy[`${caseIdx}:${evIdx}`];
      return copy;
    });
  };

  const applyBulk = () => {
    const parsed = parseBulkTestCases(bulkText);
    if (parsed.length > 0) {
      onChangeCases(parsed);
      setBulkOpen(false);
      setBulkText("");
    }
  };

  const nonEmptyCount = cases.filter((c) => c.query.trim().length > 0).length;

  return (
    <section aria-label="Test Cases" className="rs-cmp-card">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          flexWrap: "wrap",
          marginBottom: "10px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <h2 className="rs-cmp-section-title">
            Test Suite ({cases.length} / {MAX_COMPARE_CASES} max)
          </h2>
          <span style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
            Run multiple inputs to measure reliability &amp; variance
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          <Button
            variant="secondary"
            size="sm"
            disabled={isRunning || cases.length >= MAX_COMPARE_CASES}
            onClick={addCase}
          >
            <Plus size={12} aria-hidden="true" />
            Add Case
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={isRunning}
            onClick={() => setBulkOpen((v) => !v)}
          >
            <FileText size={12} aria-hidden="true" />
            Bulk Paste
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={isRunning}
            onClick={() => onChangeCases(SAMPLE_CASES)}
          >
            Load Sample Set
          </Button>
        </div>
      </div>

      {bulkOpen && (
        <div
          style={{
            marginBottom: "12px",
            padding: "10px",
            borderRadius: "6px",
            border: "1px solid var(--rs-border)",
            backgroundColor: "var(--rs-bg)",
          }}
        >
          <label htmlFor="cmp-bulk-input" className="rs-cmp-label">
            Paste one test case per line (`query` or `query || expected answer`):
          </label>
          <textarea
            id="cmp-bulk-input"
            rows={4}
            className="rs-input"
            value={bulkText}
            onChange={(e) => setBulkText(e.target.value)}
            placeholder={"What is Ragshell? || Local RAG builder\nHow does hybrid retrieval merge results?"}
          />
          <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "8px" }}>
            <Button variant="ghost" size="sm" onClick={() => setBulkOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" disabled={!bulkText.trim()} onClick={applyBulk}>
              Apply Lines
            </Button>
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        {cases.map((c, idx) => {
          const evItems = c.relevant_items ?? [];
          const isExpanded = Boolean(expandedEvidence[idx]);
          return (
            <div key={idx} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "34px 1.4fr 1fr auto 34px",
                  gap: "8px",
                  alignItems: "center",
                }}
              >
                <span
                  className="rs-tabular"
                  style={{ fontSize: "12px", fontWeight: 600, color: "var(--rs-fg-muted)" }}
                >
                  #{idx + 1}
                </span>
                <Input
                  aria-label={`Test query #${idx + 1}`}
                  placeholder="Enter test query..."
                  value={c.query}
                  disabled={isRunning}
                  onChange={(e) => updateCase(idx, { query: e.target.value })}
                />
                <Input
                  aria-label={`Expected answer #${idx + 1} (optional)`}
                  placeholder="Expected answer (optional — omitted marks ref unavailable)"
                  value={c.expected_answer ?? ""}
                  disabled={isRunning}
                  onChange={(e) => updateCase(idx, { expected_answer: e.target.value || null })}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isRunning}
                  aria-expanded={isExpanded}
                  onClick={() => toggleEvidence(idx)}
                  title="Attach ground-truth relevant evidence to compute Precision@K, Recall@K, MRR@K, NDCG@K, and Context Utilization"
                >
                  {isExpanded ? (
                    <ChevronDown size={12} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={12} aria-hidden="true" />
                  )}
                  <span>Evidence ({evItems.length})</span>
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={isRunning || cases.length <= 1}
                  onClick={() => removeCase(idx)}
                  aria-label={`Remove test case #${idx + 1}`}
                  title="Remove test case"
                >
                  <Trash2 size={13} aria-hidden="true" />
                </Button>
              </div>

              {isExpanded && (
                <div
                  style={{
                    marginLeft: "42px",
                    padding: "10px",
                    borderRadius: "8px",
                    border: "1px dashed var(--border-subtle)",
                    backgroundColor: "var(--bg-secondary)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    <span style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
                      Ground-truth source evidence (unlocks Retrieval &amp; Context Precision@K,
                      Recall@K, MRR@K, NDCG@K, Hit Rate@K, Coverage &amp; Utilization).
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isRunning}
                        onClick={() => {
                          setPickerQuery(c.query || "");
                          setPickerCaseIdx(idx);
                        }}
                      >
                        <Database size={11} aria-hidden="true" />
                        Pick from Indexed Docs
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isRunning}
                        onClick={() => addEvidenceItem(idx)}
                      >
                        <Plus size={11} aria-hidden="true" />
                        Add Manually
                      </Button>
                    </div>
                  </div>

                  {evItems.length === 0 ? (
                    <div style={{ fontSize: "11px", color: "var(--rs-fg-muted)" }}>
                      No relevance judgments attached. Leave empty to skip ground-truth retrieval
                      scoring.
                    </div>
                  ) : (
                    evItems.map((ev, evIdx) => {
                      const draftKey = `${idx}:${evIdx}`;
                      const spanText =
                        spanDrafts[draftKey] ?? formatSpanText(ev.source_spans);
                      return (
                        <div
                          key={evIdx}
                          style={{
                            display: "grid",
                            gridTemplateColumns: "1.4fr 78px 140px 1fr 104px 30px",
                            gap: "6px",
                            alignItems: "center",
                          }}
                        >
                          <Input
                            aria-label={`Case #${idx + 1} evidence #${evIdx + 1} asset ID`}
                            placeholder="asset_id (16-hex hash)"
                            value={ev.asset_id ?? ""}
                            disabled={isRunning}
                            onChange={(e) =>
                              updateEvidenceItem(idx, evIdx, { asset_id: e.target.value })
                            }
                          />
                          <Input
                            aria-label={`Case #${idx + 1} evidence #${evIdx + 1} page`}
                            placeholder="page"
                            type="number"
                            min={1}
                            value={ev.page ?? ""}
                            disabled={isRunning}
                            onChange={(e) => {
                              const v = e.target.value.trim();
                              updateEvidenceItem(idx, evIdx, {
                                page: v ? Math.max(1, Math.floor(Number(v))) : null,
                              });
                            }}
                          />
                          <Input
                            aria-label={`Case #${idx + 1} evidence #${evIdx + 1} source spans`}
                            placeholder="spans (e.g. 0-120)"
                            value={spanText}
                            disabled={isRunning}
                            onChange={(e) => {
                              const raw = e.target.value;
                              setSpanDrafts((prev) => ({ ...prev, [draftKey]: raw }));
                              updateEvidenceItem(idx, evIdx, {
                                source_spans: parseSpanText(raw),
                              });
                            }}
                          />
                          <Input
                            aria-label={`Case #${idx + 1} evidence #${evIdx + 1} chunk ID`}
                            placeholder="chunk_id (optional)"
                            value={ev.chunk_id ?? ""}
                            disabled={isRunning}
                            onChange={(e) =>
                              updateEvidenceItem(idx, evIdx, {
                                chunk_id: e.target.value || null,
                              })
                            }
                          />
                          <select
                            aria-label={`Case #${idx + 1} evidence #${evIdx + 1} grade`}
                            className="rs-input"
                            value={String(ev.grade ?? 3)}
                            disabled={isRunning}
                            onChange={(e) =>
                              updateEvidenceItem(idx, evIdx, {
                                grade: Number(e.target.value),
                              })
                            }
                          >
                            <option value="3">3 · High</option>
                            <option value="2">2 · Relevant</option>
                            <option value="1">1 · Marginal</option>
                            <option value="0">0 · Irrelevant</option>
                          </select>
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={isRunning}
                            onClick={() => removeEvidenceItem(idx, evIdx)}
                            aria-label={`Remove evidence #${evIdx + 1}`}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </Button>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "12px" }}>
        {isRunning ? (
          <Button variant="destructive" size="md" disabled={isCancelling} onClick={onCancel}>
            <Square size={12} fill="currentColor" aria-hidden="true" />
            {isCancelling ? "Cancelling Comparison..." : "Cancel Comparison"}
          </Button>
        ) : (
          <Button
            variant="success"
            size="md"
            disabled={!canRun || nonEmptyCount === 0}
            onClick={onRun}
          >
            <Play size={13} fill="currentColor" aria-hidden="true" />
            Run Comparison ({nonEmptyCount} {nonEmptyCount === 1 ? "Case" : "Cases"})
          </Button>
        )}
      </div>

      {pickerCaseIdx !== null && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Pick indexed evidence chunk"
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "color-mix(in srgb, var(--bg-tertiary) 72%, transparent)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "20px",
            zIndex: 60,
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPickerCaseIdx(null);
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: "740px",
              maxHeight: "82vh",
              display: "flex",
              flexDirection: "column",
              gap: "12px",
              backgroundColor: "var(--surface-panel)",
              border: "1px solid var(--border-subtle)",
              borderRadius: "var(--radius-panel)",
              padding: "18px",
              boxShadow: "var(--shadow-card)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <div>
                <h3 style={{ fontSize: "15px", fontWeight: 600, color: "var(--text-primary)" }}>
                  Pick Ground-Truth Evidence (Case #{pickerCaseIdx + 1})
                </h3>
                <div style={{ fontSize: "11.5px", color: "var(--rs-fg-muted)" }}>
                  Select an indexed chunk to auto-fill asset_id, page, spans, and chunk_id.
                </div>
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Close evidence picker"
                onClick={() => setPickerCaseIdx(null)}
              >
                <X size={15} aria-hidden="true" />
              </Button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "200px 1fr", gap: "8px" }}>
              <select
                aria-label="Select indexed collection"
                className="rs-input"
                value={pickerCollection}
                onChange={(e) => setPickerCollection(e.target.value)}
              >
                {pickerIndices.length === 0 ? (
                  <option value="">No indexed collections</option>
                ) : (
                  pickerIndices.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))
                )}
              </select>
              <div style={{ position: "relative" }}>
                <Search
                  size={13}
                  aria-hidden="true"
                  style={{
                    position: "absolute",
                    left: "10px",
                    top: "50%",
                    transform: "translateY(-50%)",
                    color: "var(--rs-fg-muted)",
                    pointerEvents: "none",
                  }}
                />
                <Input
                  autoFocus
                  aria-label="Search indexed chunks"
                  placeholder="Filter by filename, text snippet, or asset_id..."
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  style={{ paddingLeft: "30px" }}
                />
              </div>
            </div>

            {pickerError && (
              <div style={{ fontSize: "12px", color: "var(--status-error)" }}>{pickerError}</div>
            )}

            <div
              style={{
                flex: 1,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
                paddingRight: "4px",
              }}
            >
              {pickerLoading ? (
                <div style={{ padding: "20px", textAlign: "center", fontSize: "12px", color: "var(--rs-fg-muted)" }}>
                  Searching indexed chunks...
                </div>
              ) : pickerIndices.length === 0 ? (
                <div style={{ padding: "20px", textAlign: "center", fontSize: "12px", color: "var(--rs-fg-muted)" }}>
                  No local LanceDB collections found. Run an Ingestion workflow first.
                </div>
              ) : pickerItems.length === 0 ? (
                <div style={{ padding: "20px", textAlign: "center", fontSize: "12px", color: "var(--rs-fg-muted)" }}>
                  No chunks matched &ldquo;{pickerQuery}&rdquo;. Try a shorter keyword or clear search.
                </div>
              ) : (
                pickerItems.map((item) => (
                  <div
                    key={`${item.asset_id}:${item.chunk_id}`}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "flex-start",
                      gap: "12px",
                      padding: "10px 12px",
                      borderRadius: "10px",
                      backgroundColor: "var(--bg-secondary)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginBottom: "4px" }}>
                        <strong style={{ fontSize: "12.5px", color: "var(--text-primary)" }}>
                          {item.file_name}
                        </strong>
                        {item.page != null && (
                          <span className="rs-theme-badge rs-theme-badge-info">p.{item.page}</span>
                        )}
                        {item.source_spans && item.source_spans.length > 0 && (
                          <span className="rs-theme-badge">
                            spans {formatSpanText(item.source_spans)}
                          </span>
                        )}
                        {item.asset_id && (
                          <code style={{ fontSize: "10.5px", color: "var(--rs-fg-muted)" }}>
                            {item.asset_id}
                          </code>
                        )}
                      </div>
                      <div style={{ fontSize: "11.5px", color: "var(--text-secondary)", lineHeight: 1.45 }}>
                        {item.text_preview || "(empty text)"}
                      </div>
                    </div>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => attachPickedChunk(item)}
                    >
                      Select
                    </Button>
                  </div>
                ))
              )}
            </div>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11px", color: "var(--rs-fg-muted)" }}>
              <span>
                Showing {pickerItems.length} of {pickerTotal} matching chunks
              </span>
              <Button variant="ghost" size="sm" onClick={() => setPickerCaseIdx(null)}>
                Close
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
