import { normalizeSettingsSection, type SettingsSectionId } from "./appSettingsUtils";

/**
 * Pure SPA routing & URL state serialization for Home (/home), Builder (/ or /builder),
 * Chat (/chat), Settings (/settings), and Workflow Comparison (/compare).
 * Kept DOM-free in parsing helpers so Node unit tests verify routes directly.
 */

export type AppPage = "home" | "builder" | "chat" | "compare" | "settings";

export interface CompareRouteParams {
  page: AppPage;
  a: string;
  b: string;
  cid: string;
  section?: SettingsSectionId;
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
  if (cleanPath === "/home" || cleanPath === "/index.html") {
    return { page: "home", a: "", b: "", cid: "" };
  }
  if (cleanPath === "/chat") {
    return { page: "chat", a: "", b: "", cid: "" };
  }
  if (cleanPath === "/builder") {
    return { page: "builder", a: "", b: "", cid: "" };
  }
  if (cleanPath === "/settings") {
    const params = new URLSearchParams(search || "");
    return {
      page: "settings",
      a: "",
      b: "",
      cid: "",
      section: normalizeSettingsSection(params.get("section")),
    };
  }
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

export function buildAppRouteUrl(
  page: AppPage,
  routeParams?: {
    a?: string | null;
    b?: string | null;
    cid?: string | null;
    section?: SettingsSectionId | null;
  }
): string {
  switch (page) {
    case "home":
      return "/home";
    case "chat":
      return "/chat";
    case "settings":
      return routeParams?.section
        ? `/settings?section=${encodeURIComponent(routeParams.section)}`
        : "/settings";
    case "compare":
      return buildCompareUrl(routeParams ?? {});
    case "builder":
    default:
      return "/builder";
  }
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
