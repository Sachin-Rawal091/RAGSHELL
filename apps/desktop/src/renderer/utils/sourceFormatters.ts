export type IndexStatusKind = "fresh" | "stale" | "mismatch" | "missing" | "legacy";

export function formatSourceText(src: { text?: unknown } | unknown): string {
  if (!src || typeof src !== "object") {
    return String(src ?? "");
  }
  const obj = src as { text?: unknown };
  const raw = obj.text;
  if (typeof raw === "string") {
    return raw;
  }
  if (raw && typeof raw === "object") {
    const marker = raw as { __redacted__?: unknown; bytes?: unknown; sha256?: unknown };
    if (marker.__redacted__) {
      const byteLen = typeof marker.bytes === "number" ? marker.bytes : 0;
      const hashPrefix =
        typeof marker.sha256 === "string" && marker.sha256
          ? `, sha256:${marker.sha256.slice(0, 12)}`
          : "";
      return `[Redacted (${byteLen} bytes${hashPrefix})]`;
    }
    return JSON.stringify(raw);
  }
  return JSON.stringify(src);
}

export interface SourceCitationInfo {
  page?: number;
  startChar?: number;
  endChar?: number;
  spanCount?: number;
}

export function extractSourceCitation(src: unknown): SourceCitationInfo | null {
  if (!src || typeof src !== "object") {
    return null;
  }
  const record = src as Record<string, unknown>;
  let meta: Record<string, unknown> | null = null;
  if (typeof record.metadata === "string") {
    try {
      const parsed = JSON.parse(record.metadata);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
    } catch {
      meta = null;
    }
  } else if (record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)) {
    meta = record.metadata as Record<string, unknown>;
  }

  const loc =
    record.location && typeof record.location === "object" && !Array.isArray(record.location)
      ? (record.location as Record<string, unknown>)
      : null;

  const pickInt = (val: unknown): number | undefined =>
    typeof val === "number" && Number.isInteger(val) ? val : undefined;

  const page = pickInt(loc?.page ?? meta?.page);
  const startChar = pickInt(loc?.start_char ?? meta?.start_char);
  const endChar = pickInt(loc?.end_char ?? meta?.end_char);
  const rawSpans = loc?.source_spans ?? meta?.source_spans;
  const spanCount = Array.isArray(rawSpans) && rawSpans.length > 0 ? rawSpans.length : undefined;

  if (
    page === undefined &&
    startChar === undefined &&
    endChar === undefined &&
    spanCount === undefined
  ) {
    return null;
  }
  return { page, startChar, endChar, spanCount };
}

export function summarizeIndexStatus(
  indices: Array<{ status?: string }>
): IndexStatusKind | null {
  if (!indices || indices.length === 0) {
    return null;
  }
  if (indices.some((i) => i.status === "mismatch")) return "mismatch";
  if (indices.some((i) => i.status === "missing")) return "missing";
  if (indices.some((i) => i.status === "stale")) return "stale";
  if (indices.some((i) => i.status === "legacy")) return "legacy";
  return "fresh";
}
