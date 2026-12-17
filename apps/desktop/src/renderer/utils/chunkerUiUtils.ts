/**
 * Pure UI utilities for structured Recursive/Token Chunker editing and Stage 2 validation.
 */

export interface SeparatorPreset {
  label: string;
  value: string;
}

export const SEPARATOR_PRESETS: readonly SeparatorPreset[] = [
  { label: "New paragraph", value: "\n\n" },
  { label: "New line", value: "\n" },
  { label: "Devanagari danda + space", value: "। " },
  { label: "Devanagari danda", value: "।" },
  { label: "CJK full stop", value: "。" },
  { label: "CJK question mark", value: "？" },
  { label: "CJK exclamation", value: "！" },
  { label: "CJK enumeration comma", value: "、" },
  { label: "Full stop + space", value: ". " },
  { label: "Question mark + space", value: "? " },
  { label: "Exclamation + space", value: "! " },
  { label: "Space", value: " " },
  { label: "Character fallback", value: "" },
];

export const DEFAULT_RECURSIVE_SEPARATORS: readonly string[] = [
  "\n\n",
  "\n",
  "। ",
  "।",
  "。",
  "？",
  "！",
  ". ",
  "? ",
  "! ",
  " ",
  "",
];

/**
 * Encode raw separator characters as visible escape tokens (preserving spaces verbatim).
 */
export function encodeEscapedSeparator(sep: string): string {
  if (sep === "") return "";
  return sep
    .replace(/\\/g, "\\\\")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
}

/**
 * Decode user-entered escape sequences back into exact separator strings without stripping spaces.
 */
export function decodeEscapedSeparator(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const nxt = raw[i + 1];
      if (nxt === "n") {
        out += "\n";
        i += 1;
        continue;
      }
      if (nxt === "r") {
        out += "\r";
        i += 1;
        continue;
      }
      if (nxt === "t") {
        out += "\t";
        i += 1;
        continue;
      }
      if (nxt === "\\") {
        out += "\\";
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Produce a human-readable label and escaped display pill for any separator entry.
 */
export function describeSeparatorToken(sep: string): { label: string; escaped: string } {
  const preset = SEPARATOR_PRESETS.find((p) => p.value === sep);
  if (sep === "") {
    return { label: preset?.label ?? "Character fallback", escaped: "(empty string)" };
  }
  if (sep === " ") {
    return { label: preset?.label ?? "Space", escaped: '" "' };
  }
  return {
    label: preset?.label ?? "Custom token",
    escaped: encodeEscapedSeparator(sep),
  };
}

/**
 * Move an entry up or down without sorting or stripping duplicates.
 */
export function moveSeparatorEntry(list: string[], fromIndex: number, delta: -1 | 1): string[] {
  const toIndex = fromIndex + delta;
  if (fromIndex < 0 || fromIndex >= list.length || toIndex < 0 || toIndex >= list.length) {
    return list;
  }
  const next = list.slice();
  const item = next[fromIndex];
  next[fromIndex] = next[toIndex];
  next[toIndex] = item;
  return next;
}

export function removeSeparatorEntry(list: string[], index: number): string[] {
  if (index < 0 || index >= list.length) {
    return list;
  }
  return list.filter((_, idx) => idx !== index);
}

export function appendSeparatorEntry(list: string[], nextSep: string): string[] {
  return [...list, nextSep];
}

/**
 * Return active display unit ("characters" | "tokens") for size/overlap/min_chunk_size fields.
 */
export function getChunkerUnitLabel(
  manifestId: string,
  config: Record<string, unknown>,
  fieldKey: string
): "characters" | "tokens" | null {
  if (
    fieldKey !== "chunk_size" &&
    fieldKey !== "chunk_overlap" &&
    fieldKey !== "min_chunk_size"
  ) {
    return null;
  }
  if (manifestId === "token_chunker") {
    return "tokens";
  }
  if (manifestId === "recursive_chunker") {
    return config.length_unit === "tokens" ? "tokens" : "characters";
  }
  return null;
}

/**
 * Stage 2 UI validation for legacy or invalid chunker configurations without hiding the editor.
 */
export function getChunkerValidationErrors(
  manifestId: string,
  config: Record<string, unknown>
): string[] {
  if (manifestId !== "recursive_chunker" && manifestId !== "token_chunker") {
    return [];
  }
  const defaultSize = manifestId === "recursive_chunker" ? 500 : 250;
  const defaultOverlap = manifestId === "recursive_chunker" ? 50 : 25;

  const chunkSize =
    typeof config.chunk_size === "number" && Number.isFinite(config.chunk_size)
      ? config.chunk_size
      : defaultSize;
  const chunkOverlap =
    typeof config.chunk_overlap === "number" && Number.isFinite(config.chunk_overlap)
      ? config.chunk_overlap
      : defaultOverlap;
  const minChunkSize =
    typeof config.min_chunk_size === "number" && Number.isFinite(config.min_chunk_size)
      ? config.min_chunk_size
      : Math.min(25, Math.max(0, chunkSize - 1));

  const errors: string[] = [];
  if (chunkOverlap >= chunkSize) {
    errors.push(
      `chunk_overlap (${chunkOverlap}) must be < chunk_size (${chunkSize}); lower chunk_overlap or raise chunk_size.`
    );
  }
  if (minChunkSize >= chunkSize) {
    errors.push(
      `min_chunk_size (${minChunkSize}) must be < chunk_size (${chunkSize}); lower min_chunk_size or raise chunk_size.`
    );
  }
  return errors;
}
