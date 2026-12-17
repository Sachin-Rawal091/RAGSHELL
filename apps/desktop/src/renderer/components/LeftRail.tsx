import React, { useState, useMemo, useCallback } from "react";
import { NodeManifest, IndexRecord } from "../types";
import type { LeftRailTab } from "../utils/sessionUtils";
import {
  Layers,
  Database,
  Search,
  Sparkles,
  FileText,
  Binary,
  Split,
  FolderInput,
  ArrowRightLeft,
  RefreshCw,
  Trash2,
  FolderPlus,
  FilePlus,
  ChevronDown,
  ChevronRight,
  Plus,
  Sliders,
  X,
  ChevronsUpDown,
} from "lucide-react";

interface LeftRailProps {
  manifests: NodeManifest[];
  indices?: IndexRecord[];
  onDragStartNode: (e: React.DragEvent, nodeType: string) => void;
  onAddFolderNode?: () => void;
  onAddFileNode?: () => void;
  onOpenWrapRepo?: () => void;
  onReindex?: (collectionName: string) => void;
  onDeleteIndex?: (collectionName: string) => void;
  activeTab?: LeftRailTab;
  onTabChange?: (tab: LeftRailTab) => void;
}

const CATEGORY_ICONS: Record<string, React.ReactNode> = {
  io: <ArrowRightLeft size={14} />,
  loader: <FolderInput size={14} />,
  chunker: <Split size={14} />,
  embedder: <Binary size={14} />,
  store: <Database size={14} />,
  retriever: <Search size={14} />,
  llm: <Sparkles size={14} />,
  prompt: <FileText size={14} />,
  wrapper: <Sliders size={14} />,
};

const CATEGORY_LABELS: Record<string, string> = {
  io: "Input / Output",
  loader: "Loaders",
  chunker: "Chunkers",
  embedder: "Embedders",
  store: "Vector Stores",
  retriever: "Retrievers",
  llm: "LLMs",
  prompt: "Prompts",
  wrapper: "Wrappers",
};

const CATEGORY_ORDER = [
  "io",
  "loader",
  "chunker",
  "embedder",
  "store",
  "retriever",
  "llm",
  "prompt",
  "wrapper",
];

export const LeftRail: React.FC<LeftRailProps> = React.memo(({
  manifests,
  indices = [],
  onDragStartNode,
  onAddFolderNode,
  onAddFileNode,
  onOpenWrapRepo,
  onReindex,
  onDeleteIndex,
  activeTab: controlledTab,
  onTabChange,
}) => {
  const [internalTab, setInternalTab] = useState<LeftRailTab>(controlledTab ?? "components");
  const activeTab = controlledTab ?? internalTab;
  const setActiveTab = useCallback(
    (next: LeftRailTab) => {
      setInternalTab(next);
      onTabChange?.(next);
    },
    [onTabChange]
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedCategories, setCollapsedCategories] = useState<Record<string, boolean>>({});

  // Filter manifests by search query
  const filteredManifests = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return manifests;
    return manifests.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.category.toLowerCase().includes(q) ||
        m.description?.toLowerCase().includes(q)
    );
  }, [manifests, searchQuery]);

  // Group manifests by category, maintaining canonical order
  const grouped = useMemo(() => {
    const map: Record<string, NodeManifest[]> = {};
    for (const m of filteredManifests) {
      const cat = m.category.toLowerCase();
      if (!map[cat]) map[cat] = [];
      map[cat].push(m);
    }

    // Sort keys based on CATEGORY_ORDER
    const ordered: Record<string, NodeManifest[]> = {};
    for (const cat of CATEGORY_ORDER) {
      if (map[cat] && map[cat].length > 0) {
        ordered[cat] = map[cat];
      }
    }
    // Add any remaining categories not in CATEGORY_ORDER
    for (const cat of Object.keys(map)) {
      if (!ordered[cat] && map[cat].length > 0) {
        ordered[cat] = map[cat];
      }
    }
    return ordered;
  }, [filteredManifests]);

  const toggleCategory = (cat: string) => {
    setCollapsedCategories((prev) => ({
      ...prev,
      [cat]: !prev[cat],
    }));
  };

  const collapseAll = () => {
    const next: Record<string, boolean> = {};
    for (const cat of Object.keys(grouped)) {
      next[cat] = true;
    }
    setCollapsedCategories(next);
  };

  const expandAll = () => {
    setCollapsedCategories({});
  };

  const allCollapsed = useMemo(() => {
    const cats = Object.keys(grouped);
    return cats.length > 0 && cats.every((c) => collapsedCategories[c]);
  }, [grouped, collapsedCategories]);

  return (
    <aside
      style={{
        width: "270px",
        backgroundColor: "#1e293b",
        borderRight: "1px solid #334155",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        userSelect: "none",
      }}
    >
      {/* Tabs */}
      <div
        style={{
          display: "flex",
          borderBottom: "1px solid #334155",
          backgroundColor: "#0f172a",
        }}
      >
        <button
          onClick={() => setActiveTab("components")}
          style={{
            flex: 1,
            padding: "10px",
            fontSize: "13px",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "6px",
            backgroundColor: activeTab === "components" ? "#1e293b" : "transparent",
            color: activeTab === "components" ? "#38bdf8" : "#94a3b8",
            border: "none",
            borderBottom: activeTab === "components" ? "2px solid #38bdf8" : "2px solid transparent",
            cursor: "pointer",
          }}
        >
          <Layers size={14} />
          Components
        </button>

        <button
          onClick={() => setActiveTab("data")}
          style={{
            flex: 1,
            padding: "10px",
            fontSize: "13px",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "6px",
            backgroundColor: activeTab === "data" ? "#1e293b" : "transparent",
            color: activeTab === "data" ? "#38bdf8" : "#94a3b8",
            border: "none",
            borderBottom: activeTab === "data" ? "2px solid #38bdf8" : "2px solid transparent",
            cursor: "pointer",
          }}
        >
          <Database size={14} />
          Data
        </button>
      </div>

      {/* Content Area */}
      <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column" }}>
        {activeTab === "components" ? (
          <div style={{ padding: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
            {/* Search and Quick Actions */}
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  backgroundColor: "#0f172a",
                  border: "1px solid #334155",
                  borderRadius: "6px",
                  padding: "4px 8px",
                  gap: "6px",
                }}
              >
                <Search size={13} color="#64748b" />
                <input
                  type="text"
                  placeholder="Filter components..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  style={{
                    flex: 1,
                    backgroundColor: "transparent",
                    border: "none",
                    outline: "none",
                    fontSize: "12px",
                    color: "#f8fafc",
                  }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Clear component search"
                    title="Clear search"
                    onClick={() => setSearchQuery("")}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#94a3b8",
                      cursor: "pointer",
                      padding: 0,
                      display: "flex",
                      alignItems: "center",
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>

              {/* Sub-header with count, + Wrap Repo, & expand/collapse all */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "0 2px",
                  gap: "6px",
                }}
              >
                <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 500 }}>
                  {filteredManifests.length} component{filteredManifests.length === 1 ? "" : "s"}
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  {onOpenWrapRepo && (
                    <button
                      type="button"
                      onClick={onOpenWrapRepo}
                      title="Wrap an external Python RAG repository as a canvas node"
                      style={{
                        background: "#1e293b",
                        border: "1px solid #334155",
                        borderRadius: "4px",
                        fontSize: "10px",
                        fontWeight: 600,
                        color: "#38bdf8",
                        cursor: "pointer",
                        padding: "2px 6px",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "3px",
                      }}
                    >
                      <Plus size={11} aria-hidden="true" />
                      Wrap Repo
                    </button>
                  )}
                  <button
                    onClick={allCollapsed ? expandAll : collapseAll}
                    style={{
                      background: "none",
                      border: "none",
                      fontSize: "11px",
                      color: "#38bdf8",
                      cursor: "pointer",
                      padding: "2px 4px",
                      display: "flex",
                      alignItems: "center",
                      gap: "3px",
                    }}
                  >
                    <ChevronsUpDown size={12} />
                    {allCollapsed ? "Expand All" : "Collapse All"}
                  </button>
                </div>
              </div>
            </div>

            {/* Dropdown / Accordion Categories */}
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginTop: "4px" }}>
              {Object.keys(grouped).length === 0 ? (
                <div
                  style={{
                    padding: "16px 8px",
                    textAlign: "center",
                    color: "#64748b",
                    fontSize: "12px",
                  }}
                >
                  No components match "{searchQuery}"
                </div>
              ) : (
                Object.entries(grouped).map(([category, items]) => {
                  // If searching, keep expanded so user finds items immediately
                  const isCollapsed = !searchQuery && Boolean(collapsedCategories[category]);

                  return (
                    <div
                      key={category}
                      style={{
                        backgroundColor: "#131f33",
                        border: "1px solid #293548",
                        borderRadius: "6px",
                        overflow: "hidden",
                        transition: "border-color 0.15s ease",
                      }}
                    >
                      {/* Accordion Dropdown Header */}
                      <div
                        onClick={() => toggleCategory(category)}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          padding: "7px 10px",
                          backgroundColor: isCollapsed ? "#131f33" : "#172339",
                          cursor: "pointer",
                          transition: "background-color 0.15s ease",
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.backgroundColor = "#1e293b";
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.backgroundColor = isCollapsed ? "#131f33" : "#172339";
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <span style={{ color: "#38bdf8", display: "flex", alignItems: "center" }}>
                            {CATEGORY_ICONS[category] || <Layers size={14} />}
                          </span>
                          <span
                            style={{
                              fontSize: "11px",
                              fontWeight: 700,
                              textTransform: "uppercase",
                              letterSpacing: "0.05em",
                              color: "#cbd5e1",
                            }}
                          >
                            {CATEGORY_LABELS[category] || category}
                          </span>
                          <span
                            style={{
                              fontSize: "10px",
                              padding: "1px 6px",
                              backgroundColor: "#0f172a",
                              borderRadius: "10px",
                              color: "#94a3b8",
                              fontWeight: 600,
                            }}
                          >
                            {items.length}
                          </span>
                        </div>

                        <span
                          style={{
                            color: "#94a3b8",
                            display: "flex",
                            alignItems: "center",
                            transition: "transform 0.15s ease",
                          }}
                        >
                          {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                        </span>
                      </div>

                      {/* Dropdown Content */}
                      {!isCollapsed && (
                        <div
                          style={{
                            padding: "6px 8px 8px 8px",
                            display: "flex",
                            flexDirection: "column",
                            gap: "5px",
                            backgroundColor: "#0c1322",
                            borderTop: "1px solid #1e293b",
                          }}
                        >
                          {items.map((manifest) => (
                            <div
                              key={manifest.id}
                              draggable
                              onDragStart={(e) => onDragStartNode(e, manifest.id)}
                              style={{
                                padding: "7px 10px",
                                backgroundColor: "#1e293b",
                                border: "1px solid #334155",
                                borderRadius: "5px",
                                fontSize: "12px",
                                fontWeight: 500,
                                color: "#f1f5f9",
                                cursor: "grab",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                transition: "all 0.15s ease",
                              }}
                              onMouseEnter={(e) => {
                                e.currentTarget.style.borderColor = "#38bdf8";
                                e.currentTarget.style.backgroundColor = "#243248";
                              }}
                              onMouseLeave={(e) => {
                                e.currentTarget.style.borderColor = "#334155";
                                e.currentTarget.style.backgroundColor = "#1e293b";
                              }}
                            >
                              <span style={{ textTransform: "capitalize" }}>
                                {manifest.id.replace(/_/g, " ")}
                              </span>
                              <span
                                style={{
                                  fontSize: "9px",
                                  padding: "2px 5px",
                                  backgroundColor: "#0f172a",
                                  borderRadius: "4px",
                                  color: "#94a3b8",
                                  fontWeight: 600,
                                }}
                              >
                                {manifest.inputs.length} in / {manifest.outputs.length} out
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        ) : (
          /* Data Tab (Confirmed Decision L3) */
          <div style={{ padding: "12px", display: "flex", flexDirection: "column", gap: "12px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" }}>
              <span style={{ fontSize: "11px", fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>
                Indices ({indices.length})
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                {onAddFolderNode && (
                  <button
                    onClick={onAddFolderNode}
                    title="Browse for a local folder to ingest"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "3px 7px",
                      backgroundColor: "#2563eb",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "4px",
                      fontSize: "11px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <FolderPlus size={12} />
                    + Folder
                  </button>
                )}
                {onAddFileNode && (
                  <button
                    onClick={onAddFileNode}
                    title="Browse for a local file to ingest"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "3px 7px",
                      backgroundColor: "#334155",
                      color: "#f8fafc",
                      border: "1px solid #475569",
                      borderRadius: "4px",
                      fontSize: "11px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <FilePlus size={12} />
                    + File
                  </button>
                )}
              </div>
            </div>

            {indices.length === 0 ? (
              <div
                style={{
                  padding: "16px 10px",
                  backgroundColor: "#0f172a",
                  border: "1px dashed #475569",
                  borderRadius: "6px",
                  textAlign: "center",
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                }}
              >
                <Database size={24} color="#64748b" style={{ margin: "0 auto" }} />
                <div style={{ fontSize: "12px", color: "#cbd5e1", fontWeight: 500 }}>
                  No vector indices yet
                </div>
                <div style={{ fontSize: "11px", color: "#64748b" }}>
                  Switch to Ingestion Graph and run an ingestion pipeline to index documents.
                </div>
              </div>
            ) : (
              indices.map((idx) => {
                const statusColor =
                  idx.status === "fresh"
                    ? "#34d399"
                    : idx.status === "stale" || idx.status === "legacy"
                    ? "#fde047"
                    : "#fca5a5";
                const statusBg =
                  idx.status === "fresh"
                    ? "#065f46"
                    : idx.status === "stale" || idx.status === "legacy"
                    ? "#854d0e"
                    : "#991b1b";

                return (
                  <div
                    key={idx.id || idx.collection_name}
                    style={{
                      padding: "10px",
                      backgroundColor: "#0f172a",
                      border: "1px solid #334155",
                      borderRadius: "6px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontWeight: 600, fontSize: "13px", color: "#f8fafc" }}>
                        {idx.collection_name}
                      </span>
                      <span
                        style={{
                          fontSize: "10px",
                          padding: "1px 6px",
                          backgroundColor: statusBg,
                          color: statusColor,
                          borderRadius: "4px",
                          fontWeight: 600,
                          textTransform: "uppercase",
                        }}
                      >
                        {idx.status}
                      </span>
                    </div>

                    <div style={{ fontSize: "11px", color: "#94a3b8" }}>
                      Model: <span style={{ color: "#38bdf8" }}>{idx.embedder_model}</span> (dim {idx.dimension})
                    </div>

                    <div style={{ fontSize: "11px", color: "#64748b" }}>
                      {idx.chunk_count} chunks • {idx.document_count} docs
                    </div>

                    <div style={{ display: "flex", gap: "8px", marginTop: "4px" }}>
                      {onReindex && (
                        <button
                          onClick={() => onReindex(idx.collection_name)}
                          style={{
                            flex: 1,
                            padding: "4px",
                            backgroundColor: "#1e293b",
                            border: "1px solid #334155",
                            borderRadius: "4px",
                            color: "#38bdf8",
                            fontSize: "11px",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: "4px",
                            cursor: "pointer",
                          }}
                        >
                          <RefreshCw size={11} /> Re-index
                        </button>
                      )}
                      {onDeleteIndex && (
                        <button
                          type="button"
                          aria-label={`Delete index ${idx.collection_name}`}
                          title={`Delete index ${idx.collection_name}`}
                          onClick={() => onDeleteIndex(idx.collection_name)}
                          style={{
                            padding: "4px 8px",
                            backgroundColor: "#1e293b",
                            border: "1px solid #334155",
                            borderRadius: "4px",
                            color: "#ef4444",
                            fontSize: "11px",
                            cursor: "pointer",
                          }}
                        >
                          <Trash2 size={11} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </aside>
  );
});

LeftRail.displayName = "LeftRail";
