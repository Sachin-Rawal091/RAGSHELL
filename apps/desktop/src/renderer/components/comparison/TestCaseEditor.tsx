import React, { useState } from "react";
import { FileText, Play, Plus, Square, Trash2 } from "lucide-react";
import type { ComparisonTestCaseInput } from "../../types";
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
        {cases.map((c, idx) => (
          <div
            key={idx}
            style={{
              display: "grid",
              gridTemplateColumns: "34px 1.4fr 1fr 34px",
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
              size="icon"
              disabled={isRunning || cases.length <= 1}
              onClick={() => removeCase(idx)}
              aria-label={`Remove test case #${idx + 1}`}
              title="Remove test case"
            >
              <Trash2 size={13} aria-hidden="true" />
            </Button>
          </div>
        ))}
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "12px" }}>
        {isRunning ? (
          <Button variant="destructive" size="md" disabled={isCancelling} onClick={onCancel}>
            <Square size={12} fill="#ffffff" aria-hidden="true" />
            {isCancelling ? "Cancelling Comparison..." : "Cancel Comparison"}
          </Button>
        ) : (
          <Button
            variant="success"
            size="md"
            disabled={!canRun || nonEmptyCount === 0}
            onClick={onRun}
          >
            <Play size={13} fill="#ffffff" aria-hidden="true" />
            Run Comparison ({nonEmptyCount} {nonEmptyCount === 1 ? "Case" : "Cases"})
          </Button>
        )}
      </div>
    </section>
  );
};
