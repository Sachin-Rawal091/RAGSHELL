/**
 * Pure SPA routing & URL state serialization for the Workflow Comparison page (/compare).
 * Kept DOM-free in parsing helpers so Node unit tests verify routes directly.
 */

export type AppPage = "builder" | "compare";

export interface CompareRouteParams {
  page: AppPage;
  a: string;
  b: string;
  cid: string;
}

export function normalizeWorkflowRef(raw: string | null | undefined): string {
  const clean = (raw ?? "").trim();
  if (!clean) return "";
  if (clean.startsWith("template:") || clean.startsWith("saved:")) {
    return clean;
  }
  return `saved:${clean}`;
}

export function parseAppRoute(pathname: string, search: string): CompareRouteParams {
  const cleanPath = (pathname || "/").replace(/\/+$/, "") || "/";
  if (cleanPath !== "/compare") {
    return { page: "builder", a: "", b: "", cid: "" };
  }
  const params = new URLSearchParams(search || "");
  return {
    page: "compare",
    a: params.get("a")?.trim() ?? "",
    b: params.get("b")?.trim() ?? "",
    cid: params.get("cid")?.trim() ?? "",
  };
}

export function buildCompareUrl(params: {
  a?: string | null;
  b?: string | null;
  cid?: string | null;
}): string {
  const sp = new URLSearchParams();
  const a = (params.a ?? "").trim();
  const b = (params.b ?? "").trim();
  const cid = (params.cid ?? "").trim();
  if (a) sp.set("a", a);
  if (b) sp.set("b", b);
  if (cid) sp.set("cid", cid);
  const qs = sp.toString();
  return qs ? `/compare?${qs}` : "/compare";
}
