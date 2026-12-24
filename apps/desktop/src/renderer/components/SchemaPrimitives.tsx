import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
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

export interface CollapsibleSectionProps {
  id: string;
  title: string;
  badgeText?: string;
  isOpen: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}

/**
 * Accessible UI-only collapsible section accordion for schema config inspectors.
 * Fold state lives purely in UI state and is never written into workflow data.
 */
export const CollapsibleSection: React.FC<CollapsibleSectionProps> = ({
  id,
  title,
  badgeText,
  isOpen,
  onToggle,
  children,
}) => {
  const panelId = `${id}-panel`;
  return (
    <section className={`rs-cfg-section${isOpen ? " is-open" : ""}`}>
      <button
        type="button"
        className="rs-cfg-section-trigger"
        aria-expanded={isOpen}
        aria-controls={panelId}
        onClick={onToggle}
      >
        <span className="rs-cfg-section-title-group">
          {isOpen ? (
            <ChevronDown size={14} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} aria-hidden="true" />
          )}
          <span className="rs-cfg-section-title">{title}</span>
        </span>
        {badgeText && <span className="rs-cfg-section-badge">{badgeText}</span>}
      </button>
      {isOpen && (
        <div id={panelId} className="rs-cfg-section-body">
          {children}
        </div>
      )}
    </section>
  );
};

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
      className={`rs-cfg-control${compact ? " is-compact" : ""}${highlighted ? " is-highlighted" : ""}`}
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
      className={`rs-cfg-control rs-cfg-mono${compact ? " is-compact" : ""}${
        highlighted ? " is-highlighted" : ""
      }`}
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
      className={`rs-cfg-sep-box${compact ? " is-compact" : ""}${
        highlighted ? " is-highlighted" : ""
      }`}
    >
      <div className="rs-cfg-sep-list">
        {entries.length === 0 ? (
          <div className="rs-cfg-empty-note">
            No custom separators; character boundary fallback applies automatically.
          </div>
        ) : (
          entries.map((sep, idx) => {
            const desc = describeSeparatorToken(sep);
            return (
              <div key={`${idx}-${desc.escaped}`} className="rs-cfg-sep-row">
                <div className="rs-cfg-sep-meta">
                  <span className="rs-cfg-sep-idx">#{idx + 1}</span>
                  <span className="rs-cfg-sep-label">{desc.label}</span>
                  <code className="rs-cfg-sep-code">{desc.escaped}</code>
                </div>
                <div className="rs-cfg-sep-actions">
                  <button
                    type="button"
                    aria-label={`Move separator ${idx + 1} up`}
                    disabled={idx === 0}
                    onClick={() => onChange(moveSeparatorEntry(entries, idx, -1))}
                    className="rs-cfg-mini-btn"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={`Move separator ${idx + 1} down`}
                    disabled={idx === entries.length - 1}
                    onClick={() => onChange(moveSeparatorEntry(entries, idx, 1))}
                    className="rs-cfg-mini-btn"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove separator ${idx + 1}`}
                    onClick={() => onChange(removeSeparatorEntry(entries, idx))}
                    className="rs-cfg-mini-btn is-danger"
                  >
                    ×
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="rs-cfg-inline-row">
        <select
          aria-label="Separator preset"
          value={presetVal}
          onChange={(e) => setPresetVal(e.target.value)}
          className="rs-cfg-control is-compact rs-cfg-flex-1"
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
          className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
        >
          + Preset
        </button>
      </div>

      <div className="rs-cfg-inline-row">
        <input
          type="text"
          value={customDraft}
          placeholder="Custom escaped token (e.g. \n, \t)"
          onChange={(e) => setCustomDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              handleAddCustom();
            }
          }}
          className="rs-cfg-control rs-cfg-mono is-compact rs-cfg-flex-1"
        />
        <button
          type="button"
          onClick={handleAddCustom}
          className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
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
    <div className="rs-cfg-field-stack">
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
        className={`rs-cfg-control rs-cfg-textarea rs-cfg-mono${compact ? " is-compact" : ""}${
          jsonError ? " is-error" : highlighted ? " is-highlighted" : ""
        }`}
      />
      {jsonError && <span className="rs-cfg-field-error">{jsonError}</span>}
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
 * Shared JSON-Schema scalar/array/object field control used across schema inspectors (Hard Rule 10).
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
        className={`rs-cfg-control${compact ? " is-compact" : ""}${
          highlighted ? " is-highlighted" : ""
        }`}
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
        className={`rs-cfg-checkbox-label${compact ? " is-compact" : ""}`}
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
        className={`rs-cfg-control rs-cfg-textarea rs-cfg-mono${compact ? " is-compact" : ""}${
          highlighted ? " is-highlighted" : ""
        }`}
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
      className={`rs-cfg-control${compact ? " is-compact" : ""}${
        highlighted ? " is-highlighted" : ""
      }`}
    />
  );
};
