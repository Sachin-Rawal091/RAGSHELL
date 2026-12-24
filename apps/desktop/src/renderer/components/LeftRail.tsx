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
  ChevronLeft,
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
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onExpandToTab?: (tab: LeftRailTab) => void;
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
  collapsed = false,
  onToggleCollapse,
  onExpandToTab,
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

  const grouped = useMemo(() => {
    const map: Record<string, NodeManifest[]> = {};
    for (const m of filteredManifests) {
      const cat = m.category.toLowerCase();
      if (!map[cat]) map[cat] = [];
      map[cat].push(m);
    }
    const ordered: Record<string, NodeManifest[]> = {};
    for (const cat of CATEGORY_ORDER) {
      if (map[cat] && map[cat].length > 0) {
        ordered[cat] = map[cat];
      }
    }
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

  if (collapsed) {
    return (
      <aside className="rs-strip rs-strip-left" aria-label="Collapsed component palette">
        <button
          type="button"
          className="rs-strip-btn"
          aria-label="Expand component palette"
          title="Expand palette"
          onClick={onToggleCollapse}
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="rs-strip-vertical-label"
          aria-label="Expand component palette"
          onClick={onToggleCollapse}
        >
          Components
        </button>

        <div className="rs-strip-icons">
          <button
            type="button"
            className={`rs-strip-btn${activeTab === "components" ? " is-active" : ""}`}
            aria-label="Open Components palette"
            title="Components"
            onClick={() => (onExpandToTab ? onExpandToTab("components") : onToggleCollapse?.())}
          >
            <Layers size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`rs-strip-btn${activeTab === "data" ? " is-active" : ""}`}
            aria-label="Open Data panel"
            title="Data"
            onClick={() => (onExpandToTab ? onExpandToTab("data") : onToggleCollapse?.())}
          >
            <Database size={15} aria-hidden="true" />
          </button>
        </div>
      </aside>
    );
  }

  return (
    <aside className="rs-palette-shell" aria-label="Component palette">
      {/* Header + Collapse Button & Tabs */}
      <div className="rs-palette-header">
        <span className="rs-palette-title">
          {activeTab === "components" ? "Components" : "Data"}
        </span>
        {onToggleCollapse && (
          <button
            type="button"
            className="rs-strip-btn"
            aria-label="Collapse component palette"
            title="Collapse palette"
            onClick={onToggleCollapse}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="rs-palette-tabs" role="tablist" aria-label="Palette mode">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "components"}
          onClick={() => setActiveTab("components")}
          className={`rs-palette-tab${activeTab === "components" ? " is-active" : ""}`}
        >
          <Layers size={13} aria-hidden="true" />
          <span>Components</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "data"}
          onClick={() => setActiveTab("data")}
          className={`rs-palette-tab${activeTab === "data" ? " is-active" : ""}`}
        >
          <Database size={13} aria-hidden="true" />
          <span>Data</span>
        </button>
      </div>

      {/* Content Area */}
      <div className="rs-palette-scroll">
        {activeTab === "components" ? (
          <div className="rs-palette-section">
            <div className="rs-palette-search-group">
              <div className="rs-palette-search-box">
                <Search size={13} className="rs-palette-search-icon" aria-hidden="true" />
                <input
                  type="text"
                  placeholder="Filter components..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="rs-palette-search-input"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Clear component search"
                    title="Clear search"
                    onClick={() => setSearchQuery("")}
                    className="rs-palette-clear-btn"
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>

              <div className="rs-palette-subheader">
                <span className="rs-palette-count">
                  {filteredManifests.length} item{filteredManifests.length === 1 ? "" : "s"}
                </span>
                <div className="rs-palette-subactions">
                  {onOpenWrapRepo && (
                    <button
                      type="button"
                      onClick={onOpenWrapRepo}
                      title="Wrap an external Python RAG repository as a canvas node"
                      className="rs-palette-wrap-btn"
                    >
                      <Plus size={11} aria-hidden="true" />
                      Wrap Repo
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={allCollapsed ? expandAll : collapseAll}
                    className="rs-palette-collapse-btn"
                  >
                    <ChevronsUpDown size={12} aria-hidden="true" />
                    {allCollapsed ? "Expand" : "Collapse"}
                  </button>
                </div>
              </div>
            </div>

            <div className="rs-palette-groups">
              {Object.keys(grouped).length === 0 ? (
                <div className="rs-palette-empty-msg">
                  No components match &ldquo;{searchQuery}&rdquo;
                </div>
              ) : (
                Object.entries(grouped).map(([category, items]) => {
                  const isCollapsed = !searchQuery && Boolean(collapsedCategories[category]);

                  return (
                    <div key={category} className="rs-palette-group">
                      <button
                        type="button"
                        aria-expanded={!isCollapsed}
                        onClick={() => toggleCategory(category)}
                        className={`rs-palette-group-header${isCollapsed ? " is-collapsed" : ""}`}
                      >
                        <span className="rs-palette-group-left">
                          <span className="rs-palette-group-icon" aria-hidden="true">
                            {CATEGORY_ICONS[category] || <Layers size={14} />}
                          </span>
                          <span className="rs-palette-group-label">
                            {CATEGORY_LABELS[category] || category}
                          </span>
                          <span className="rs-palette-group-count">{items.length}</span>
                        </span>
                        <span className="rs-palette-group-chevron" aria-hidden="true">
                          {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                        </span>
                      </button>

                      {!isCollapsed && (
                        <div className="rs-palette-group-items">
                          {items.map((manifest) => (
                            <div
                              key={manifest.id}
                              draggable
                              onDragStart={(e) => onDragStartNode(e, manifest.id)}
                              className="rs-palette-item"
                            >
                              <span className="rs-palette-item-name">
                                {manifest.id.replace(/_/g, " ")}
                              </span>
                              <span className="rs-palette-item-ports">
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
          <div className="rs-palette-section rs-palette-data-section">
            <div className="rs-palette-data-header">
              <span className="rs-palette-data-title">Indices ({indices.length})</span>
              <div className="rs-palette-data-actions">
                {onAddFolderNode && (
                  <button
                    type="button"
                    onClick={onAddFolderNode}
                    title="Browse for a local folder to ingest"
                    className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
                  >
                    <FolderPlus size={12} aria-hidden="true" />
                    Folder
                  </button>
                )}
                {onAddFileNode && (
                  <button
                    type="button"
                    onClick={onAddFileNode}
                    title="Browse for a local file to ingest"
                    className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
                  >
                    <FilePlus size={12} aria-hidden="true" />
                    File
                  </button>
                )}
              </div>
            </div>

            {indices.length === 0 ? (
              <div className="rs-palette-empty-card">
                <Database size={22} className="rs-palette-empty-icon" aria-hidden="true" />
                <div className="rs-palette-empty-title">No vector indices yet</div>
                <div className="rs-palette-empty-desc">
                  Switch to Ingestion Graph and run an ingestion pipeline to index documents.
                </div>
              </div>
            ) : (
              indices.map((idx) => {
                const badgeClass =
                  idx.status === "fresh"
                    ? "rs-theme-badge-success"
                    : idx.status === "stale" || idx.status === "legacy"
                    ? "rs-theme-badge-warning"
                    : "rs-theme-badge-error";

                return (
                  <div key={idx.id || idx.collection_name} className="rs-palette-index-card">
                    <div className="rs-palette-index-head">
                      <span className="rs-palette-index-name">{idx.collection_name}</span>
                      <span className={`rs-theme-badge ${badgeClass}`}>{idx.status}</span>
                    </div>

                    <div className="rs-palette-index-meta">
                      Model: <span className="rs-palette-index-model">{idx.embedder_model}</span>{" "}
                      (dim {idx.dimension})
                    </div>

                    <div className="rs-palette-index-stats">
                      {idx.chunk_count} chunks &bull; {idx.document_count} docs
                    </div>

                    <div className="rs-palette-index-actions">
                      {onReindex && (
                        <button
                          type="button"
                          onClick={() => onReindex(idx.collection_name)}
                          className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm rs-palette-index-reindex"
                        >
                          <RefreshCw size={11} aria-hidden="true" />
                          Re-index
                        </button>
                      )}
                      {onDeleteIndex && (
                        <button
                          type="button"
                          aria-label={`Delete index ${idx.collection_name}`}
                          title={`Delete index ${idx.collection_name}`}
                          onClick={() => onDeleteIndex(idx.collection_name)}
                          className="rs-wf-icon-btn is-danger"
                        >
                          <Trash2 size={12} aria-hidden="true" />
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
