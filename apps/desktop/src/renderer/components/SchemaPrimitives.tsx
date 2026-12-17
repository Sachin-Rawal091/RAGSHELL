import React, { useEffect, useState } from "react";
import {
  SEPARATOR_PRESETS,
  appendSeparatorEntry,
  decodeEscapedSeparator,
  describeSeparatorToken,
  moveSeparatorEntry,
  removeSeparatorEntry,
} from "../utils/chunkerUiUtils";
import {
  isStringArraySchema,
  parseSafeNumber,
  parseStringArrayInput,
  ResolvedPropertySchema,
} from "../utils/ingestionSource";

export interface NumberFieldProps {
  id?: string;
  value: number | null | undefined;
  defaultValue: number | null | undefined;
  isInteger: boolean;
  nullable?: boolean;
  minimum?: number;
  maximum?: number;
  compact?: boolean;
  highlighted?: boolean;
  onChange: (nextValue: number | null | undefined) => void;
}

export const NumberField: React.FC<NumberFieldProps> = ({
  id,
  value,
  defaultValue,
  isInteger,
  nullable,
  minimum,
  maximum,
  compact = false,
  highlighted = false,
  onChange,
}) => {
  const formatVal = (v: number | null | undefined) =>
    v !== null && v !== undefined && Number.isFinite(v) ? String(v) : "";

  const [draft, setDraft] = useState(() => formatVal(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setDraft(formatVal(value));
    }
  }, [value, focused]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextRaw = e.target.value;
    setDraft(nextRaw);
    if (!nextRaw.trim()) {
      if (nullable) {
        onChange(null);
      }
      return;
    }
    const parsed = parseSafeNumber(nextRaw, isInteger);
    if (parsed !== undefined) {
      onChange(parsed);
    }
  };

  const handleBlur = () => {
    setFocused(false);
    const parsed = parseSafeNumber(draft, isInteger);
    if (parsed === undefined) {
      if (nullable) {
        onChange(null);
        setDraft("");
      } else {
        const fallback =
          typeof defaultValue === "number" && Number.isFinite(defaultValue) ? defaultValue : 0;
        onChange(fallback);
        setDraft(String(fallback));
      }
      return;
    }
    let clamped = parsed;
    if (typeof minimum === "number" && clamped < minimum) clamped = minimum;
    if (typeof maximum === "number" && clamped > maximum) clamped = maximum;
    onChange(clamped);
    setDraft(String(clamped));
  };

  return (
    <input
      id={id}
      type="number"
      step={isInteger ? "1" : "0.05"}
      min={minimum}
      max={maximum}
      placeholder={nullable ? "Optional" : undefined}
      value={draft}
      onFocus={() => setFocused(true)}
      onBlur={handleBlur}
      onChange={handleChange}
      style={{
        backgroundColor: compact ? "#1e293b" : "#0f172a",
        border: highlighted ? "1px solid #38bdf8" : "1px solid #334155",
        borderRadius: compact ? "4px" : "6px",
        padding: compact ? "3px 6px" : "6px 10px",
        color: "#f8fafc",
        fontSize: compact ? "11px" : "13px",
        outline: "none",
      }}
    />
  );
};

export interface StringArrayFieldProps {
  id?: string;
  value: string[];
  placeholder?: string;
  compact?: boolean;
  highlighted?: boolean;
  onChange: (nextValues: string[]) => void;
}

export const StringArrayField: React.FC<StringArrayFieldProps> = ({
  id,
  value,
  placeholder,
  compact = false,
  highlighted = false,
  onChange,
}) => {
  const [draft, setDraft] = useState(() => value.join(", "));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setDraft(value.join(", "));
    }
  }, [value, focused]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextRaw = e.target.value;
    setDraft(nextRaw);
    onChange(parseStringArrayInput(nextRaw));
  };

  const handleBlur = () => {
    setFocused(false);
    const parsed = parseStringArrayInput(draft);
    onChange(parsed);
    setDraft(parsed.join(", "));
  };

  return (
    <input
      id={id}
      type="text"
      value={draft}
      placeholder={placeholder}
      onFocus={() => setFocused(true)}
      onBlur={handleBlur}
      onChange={handleChange}
      style={{
        backgroundColor: compact ? "#1e293b" : "#0f172a",
        border: highlighted ? "1px solid #38bdf8" : "1px solid #334155",
        borderRadius: compact ? "4px" : "6px",
        padding: compact ? "3px 6px" : "6px 10px",
        color: "#f8fafc",
        fontSize: compact ? "11px" : "12px",
        fontFamily: "monospace",
        outline: "none",
      }}
    />
  );
};

export interface SeparatorsListFieldProps {
  id?: string;
  value: string[];
  compact?: boolean;
  highlighted?: boolean;
  onChange: (nextValues: string[]) => void;
}

export const SeparatorsListField: React.FC<SeparatorsListFieldProps> = ({
  id,
  value,
  compact = false,
  highlighted = false,
  onChange,
}) => {
  const [presetVal, setPresetVal] = useState<string>("\n\n");
  const [customDraft, setCustomDraft] = useState("");
  const entries = Array.isArray(value) ? value : [];

  const handleAddCustom = () => {
    const decoded = decodeEscapedSeparator(customDraft);
    onChange(appendSeparatorEntry(entries, decoded));
    setCustomDraft("");
  };

  return (
    <div
      id={id}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: compact ? "4px" : "6px",
        padding: compact ? "6px" : "8px",
        backgroundColor: compact ? "#1e293b" : "#0f172a",
        border: highlighted ? "1px solid #38bdf8" : "1px solid #334155",
        borderRadius: "6px",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        {entries.length === 0 ? (
          <div style={{ fontSize: "11px", color: "#94a3b8", fontStyle: "italic" }}>
            No custom separators; character boundary fallback applies automatically.
          </div>
        ) : (
          entries.map((sep, idx) => {
            const desc = describeSeparatorToken(sep);
            return (
              <div
                key={`${idx}-${desc.escaped}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                  padding: compact ? "3px 6px" : "4px 8px",
                  backgroundColor: "#020617",
                  border: "1px solid #1e293b",
                  borderRadius: "4px",
                  fontSize: compact ? "11px" : "12px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    minWidth: 0,
                    overflow: "hidden",
                  }}
                >
                  <span style={{ color: "#64748b", fontSize: "10px", fontFamily: "monospace" }}>
                    #{idx + 1}
                  </span>
                  <span
                    style={{
                      color: "#e2e8f0",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {desc.label}
                  </span>
                  <code
                    style={{
                      padding: "1px 5px",
                      backgroundColor: "#1e293b",
                      color: "#7dd3fc",
                      borderRadius: "3px",
                      fontSize: "10px",
                      fontFamily: "monospace",
                      whiteSpace: "pre",
                    }}
                  >
                    {desc.escaped}
                  </code>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "3px", flexShrink: 0 }}>
                  <button
                    type="button"
                    aria-label={`Move separator ${idx + 1} up`}
                    disabled={idx === 0}
                    onClick={() => onChange(moveSeparatorEntry(entries, idx, -1))}
                    style={{
                      padding: "1px 5px",
                      backgroundColor: "#1e293b",
                      color: idx === 0 ? "#475569" : "#cbd5e1",
                      border: "1px solid #334155",
                      borderRadius: "3px",
                      fontSize: "10px",
                      cursor: idx === 0 ? "not-allowed" : "pointer",
                    }}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={`Move separator ${idx + 1} down`}
                    disabled={idx === entries.length - 1}
                    onClick={() => onChange(moveSeparatorEntry(entries, idx, 1))}
                    style={{
                      padding: "1px 5px",
                      backgroundColor: "#1e293b",
                      color: idx === entries.length - 1 ? "#475569" : "#cbd5e1",
                      border: "1px solid #334155",
                      borderRadius: "3px",
                      fontSize: "10px",
                      cursor: idx === entries.length - 1 ? "not-allowed" : "pointer",
                    }}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove separator ${idx + 1}`}
                    onClick={() => onChange(removeSeparatorEntry(entries, idx))}
                    style={{
                      padding: "1px 5px",
                      backgroundColor: "rgba(127, 29, 29, 0.4)",
                      color: "#fca5a5",
                      border: "1px solid rgba(239, 68, 68, 0.35)",
                      borderRadius: "3px",
                      fontSize: "10px",
                      cursor: "pointer",
                    }}
                  >
                    ×
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div style={{ display: "flex", gap: "4px", alignItems: "center", flexWrap: "wrap" }}>
        <select
          aria-label="Separator preset"
          value={presetVal}
          onChange={(e) => setPresetVal(e.target.value)}
          style={{
            flex: 1,
            minWidth: "120px",
            backgroundColor: "#020617",
            border: "1px solid #334155",
            borderRadius: "4px",
            padding: "4px 6px",
            color: "#e2e8f0",
            fontSize: "11px",
            outline: "none",
          }}
        >
          {SEPARATOR_PRESETS.map((p) => (
            <option key={p.label} value={p.value}>
              {p.label} ({describeSeparatorToken(p.value).escaped})
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => onChange(appendSeparatorEntry(entries, presetVal))}
          style={{
            padding: "4px 8px",
            backgroundColor: "#1e293b",
            color: "#7dd3fc",
            border: "1px solid #334155",
            borderRadius: "4px",
            fontSize: "11px",
            fontWeight: 600,
            cursor: "pointer",
            whiteSpace: "nowrap",
          }}
        >
          + Preset
        </button>
      </div>

      <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
        <input
          type="text"
          value={customDraft}
          placeholder="Custom escaped token (e.g. \n, ### , \t)"
          onChange={(e) => setCustomDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              handleAddCustom();
            }
          }}
          style={{
            flex: 1,
            minWidth: 0,
            backgroundColor: "#020617",
            border: "1px solid #334155",
            borderRadius: "4px",
            padding: "4px 6px",
            color: "#f8fafc",
            fontSize: "11px",
            fontFamily: "monospace",
            outline: "none",
          }}
        />
        <button
          type="button"
          onClick={handleAddCustom}
          style={{
            padding: "4px 8px",
            backgroundColor: "#2563eb",
            color: "#ffffff",
            border: "none",
            borderRadius: "4px",
            fontSize: "11px",
            fontWeight: 600,
            cursor: "pointer",
            whiteSpace: "nowrap",
          }}
        >
          + Add
        </button>
      </div>
    </div>
  );
};

export interface JsonValueFieldProps {
  id?: string;
  value: unknown;
  compact?: boolean;
  highlighted?: boolean;
  onChange: (nextVal: unknown) => void;
}

export const JsonValueField: React.FC<JsonValueFieldProps> = ({
  id,
  value,
  compact = false,
  highlighted = false,
  onChange,
}) => {
  const formatJson = (v: unknown) => {
    if (v === undefined || v === null) return "";
    if (typeof v === "string") return v;
    try {
      return JSON.stringify(v, null, compact ? 0 : 2);
    } catch {
      return String(v);
    }
  };

  const [draft, setDraft] = useState(() => formatJson(value));
  const [focused, setFocused] = useState(false);
  const [jsonError, setJsonError] = useState<string | null>(null);

  useEffect(() => {
    if (!focused) {
      setDraft(formatJson(value));
      setJsonError(null);
    }
  }, [value, focused]);

  const tryCommit = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setJsonError(null);
      onChange(undefined);
      return;
    }
    try {
      const parsed = JSON.parse(trimmed);
      setJsonError(null);
      onChange(parsed);
    } catch {
      setJsonError("Invalid JSON");
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
      <textarea
        id={id}
        rows={compact ? 2 : 3}
        spellCheck={false}
        value={draft}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          tryCommit(draft);
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          tryCommit(e.target.value);
        }}
        style={{
          backgroundColor: compact ? "#1e293b" : "#0f172a",
          border: jsonError
            ? "1px solid #f87171"
            : highlighted
            ? "1px solid #38bdf8"
            : "1px solid #334155",
          borderRadius: compact ? "4px" : "6px",
          padding: compact ? "4px 6px" : "6px 8px",
          color: "#f8fafc",
          fontSize: compact ? "11px" : "12px",
          fontFamily: "monospace",
          outline: "none",
          resize: "vertical",
        }}
      />
      {jsonError && <span style={{ fontSize: "10px", color: "#fca5a5" }}>{jsonError}</span>}
    </div>
  );
};

export interface SchemaBasicInputProps {
  id: string;
  fieldKey: string;
  propSchema: ResolvedPropertySchema;
  value: unknown;
  explicitValue?: unknown;
  compact?: boolean;
  highlighted?: boolean;
  onChange: (nextValue: unknown) => void;
}

/**
 * Shared JSON-Schema scalar/array/object field control used across ConfigPanel & CompareTab (Hard Rule 10).
 */
export const SchemaBasicInput: React.FC<SchemaBasicInputProps> = ({
  id,
  fieldKey,
  propSchema,
  value,
  explicitValue,
  compact = false,
  highlighted = false,
  onChange,
}) => {
  const hasEnumOptions = Array.isArray(propSchema.enum) && propSchema.enum.length > 0;
  const isNumType = propSchema.type === "integer" || propSchema.type === "number";

  if (hasEnumOptions) {
    return (
      <select
        id={id}
        value={String(value ?? "")}
        onChange={(e) => {
          const rawStr = e.target.value;
          const matched = propSchema.enum!.find((opt: unknown) => String(opt) === rawStr);
          if (matched !== undefined) {
            onChange(matched);
          } else if (isNumType) {
            const parsed = parseSafeNumber(rawStr, propSchema.type === "integer");
            onChange(parsed !== undefined ? parsed : rawStr);
          } else {
            onChange(rawStr);
          }
        }}
        style={{
          backgroundColor: compact ? "#1e293b" : "#0f172a",
          border: highlighted ? "1px solid #38bdf8" : "1px solid #334155",
          borderRadius: compact ? "4px" : "6px",
          padding: compact ? "3px 5px" : "6px 10px",
          color: "#f8fafc",
          fontSize: compact ? "11px" : "12px",
          outline: "none",
        }}
      >
        {propSchema.enum!.map((opt: unknown) => (
          <option key={String(opt)} value={String(opt)}>
            {String(opt)}
          </option>
        ))}
      </select>
    );
  }

  if (propSchema.type === "boolean") {
    return (
      <label
        htmlFor={id}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "8px",
          cursor: "pointer",
          fontSize: compact ? "11px" : "13px",
          color: "#e2e8f0",
        }}
      >
        <input
          id={id}
          type="checkbox"
          checked={Boolean(value)}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>{compact ? fieldKey : "Enabled"}</span>
      </label>
    );
  }

  if (isNumType) {
    const numVal =
      explicitValue === null
        ? null
        : typeof explicitValue === "number"
        ? explicitValue
        : typeof value === "number"
        ? value
        : typeof propSchema.default === "number"
        ? propSchema.default
        : null;
    return (
      <NumberField
        id={id}
        value={numVal}
        defaultValue={typeof propSchema.default === "number" ? propSchema.default : undefined}
        isInteger={propSchema.type === "integer"}
        nullable={propSchema.nullable}
        minimum={typeof propSchema.minimum === "number" ? propSchema.minimum : undefined}
        maximum={typeof propSchema.maximum === "number" ? propSchema.maximum : undefined}
        compact={compact}
        highlighted={highlighted}
        onChange={onChange}
      />
    );
  }

  if (propSchema.type === "array" && propSchema.format === "separators_list") {
    return (
      <SeparatorsListField
        id={id}
        value={Array.isArray(value) ? value.map((item) => String(item)) : []}
        compact={compact}
        highlighted={highlighted}
        onChange={(nextValues) => onChange(nextValues)}
      />
    );
  }

  if (isStringArraySchema(propSchema)) {
    return (
      <StringArrayField
        id={id}
        value={Array.isArray(value) ? value.map((item) => String(item)) : []}
        placeholder="Comma-separated values"
        compact={compact}
        highlighted={highlighted}
        onChange={(nextValues) => onChange(nextValues)}
      />
    );
  }

  if (propSchema.type === "object" || propSchema.type === "array") {
    return (
      <JsonValueField
        id={id}
        value={value}
        compact={compact}
        highlighted={highlighted}
        onChange={onChange}
      />
    );
  }

  const isMultiline =
    (typeof propSchema.default === "string" && propSchema.default.length > 50) ||
    fieldKey.endsWith("_json") ||
    fieldKey.endsWith("_template");

  if (isMultiline) {
    return (
      <textarea
        id={id}
        rows={compact ? 2 : 4}
        value={value === null || value === undefined ? "" : String(value)}
        onChange={(e) => onChange(e.target.value)}
        style={{
          backgroundColor: compact ? "#1e293b" : "#0f172a",
          border: highlighted ? "1px solid #38bdf8" : "1px solid #334155",
          borderRadius: compact ? "4px" : "6px",
          padding: compact ? "4px 6px" : "8px",
          color: "#f8fafc",
          fontSize: compact ? "11px" : "12px",
          fontFamily: "monospace",
          outline: "none",
          resize: "vertical",
        }}
      />
    );
  }

  return (
    <input
      id={id}
      type="text"
      placeholder={propSchema.nullable ? "Optional" : undefined}
      value={value === null || value === undefined ? "" : String(value)}
      onChange={(e) =>
        onChange(propSchema.nullable && e.target.value === "" ? null : e.target.value)
      }
      style={{
        backgroundColor: compact ? "#1e293b" : "#0f172a",
        border: highlighted ? "1px solid #38bdf8" : "1px solid #334155",
        borderRadius: compact ? "4px" : "6px",
        padding: compact ? "3px 6px" : "6px 10px",
        color: "#f8fafc",
        fontSize: compact ? "11px" : "13px",
        outline: "none",
      }}
    />
  );
};
