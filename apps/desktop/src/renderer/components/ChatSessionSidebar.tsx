import React, { useMemo, useState } from "react";
import {
  Check,
  MessageSquare,
  MessageSquarePlus,
  PanelLeftClose,
  Pencil,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { ChatSessionSummary } from "../types";
import {
  formatRelativeChatTime,
  groupSessionsByDate,
} from "../utils/chatSessionUtils";

export interface ChatSessionSidebarProps {
  sessions: ChatSessionSummary[];
  activeSessionId: string | null;
  filter: "workflow" | "all";
  loading?: boolean;
  error?: string | null;
  nextCursor?: string | null;
  loadingMore?: boolean;
  onFilterChange: (next: "workflow" | "all") => void;
  onSelectSession: (sessionId: string) => void;
  onNewChat: () => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onLoadMore: () => void;
  onCollapse: () => void;
  onDismissError?: () => void;
}

export const ChatSessionSidebar: React.FC<ChatSessionSidebarProps> = React.memo(
  ({
    sessions,
    activeSessionId,
    filter,
    loading = false,
    error = null,
    nextCursor = null,
    loadingMore = false,
    onFilterChange,
    onSelectSession,
    onNewChat,
    onRenameSession,
    onDeleteSession,
    onLoadMore,
    onCollapse,
    onDismissError,
  }) => {
    const [searchQuery, setSearchQuery] = useState("");
    const [renamingId, setRenamingId] = useState<string | null>(null);
    const [renameDraft, setRenameDraft] = useState("");
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    const [busyId, setBusyId] = useState<string | null>(null);

    const filteredSessions = useMemo(() => {
      const q = searchQuery.trim().toLowerCase();
      if (!q) return sessions;
      return sessions.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.workflow_name.toLowerCase().includes(q) ||
          (s.last_message_preview || "").toLowerCase().includes(q)
      );
    }, [sessions, searchQuery]);

    const groups = useMemo(
      () => groupSessionsByDate(filteredSessions),
      [filteredSessions]
    );

    const beginRename = (s: ChatSessionSummary) => {
      setConfirmDeleteId(null);
      setRenamingId(s.id);
      setRenameDraft(s.title);
    };

    const commitRename = async () => {
      const targetId = renamingId;
      const trimmed = renameDraft.trim();
      if (!targetId) return;
      if (!trimmed) {
        setRenamingId(null);
        return;
      }
      setBusyId(targetId);
      try {
        await onRenameSession(targetId, trimmed);
        setRenamingId(null);
      } catch {
        // Error surfaced by parent state; keep rename input open so user can retry.
      } finally {
        setBusyId(null);
      }
    };

    const handleDelete = async (sessionId: string) => {
      setBusyId(sessionId);
      try {
        await onDeleteSession(sessionId);
        setConfirmDeleteId(null);
      } catch {
        // Error surfaced by parent state.
      } finally {
        setBusyId(null);
      }
    };

    return (
      <aside className="rs-chat-sidebar" aria-label="Chat sessions">
        <div className="rs-chat-sidebar-top">
          <div className="rs-chat-sidebar-brand-row">
            <div className="rs-chat-sidebar-brand">
              <span className="rs-chat-sidebar-heading">Chats</span>
              {sessions.length > 0 && (
                <span className="rs-chat-sidebar-count">
                  {nextCursor ? `${sessions.length}+` : sessions.length}
                </span>
              )}
            </div>
            <button
              type="button"
              className="rs-topbar-icon-btn"
              onClick={onCollapse}
              aria-label="Hide chat history"
              title="Hide chat history"
            >
              <PanelLeftClose size={15} aria-hidden="true" />
            </button>
          </div>

          <button
            type="button"
            className="rs-chat-new-btn"
            onClick={onNewChat}
            title="Start a new chat thread"
          >
            <span className="rs-chat-new-btn-icon" aria-hidden="true">
              <MessageSquarePlus size={14} />
            </span>
            <span>New chat</span>
          </button>

          <div className="rs-chat-sidebar-search">
            <Search size={13} className="rs-chat-search-icon" aria-hidden="true" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search chats..."
              aria-label="Search chat sessions"
              className="rs-chat-search-input"
            />
            {searchQuery && (
              <button
                type="button"
                className="rs-chat-search-clear"
                aria-label="Clear search"
                onClick={() => setSearchQuery("")}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>

          <div
            className="rs-chat-sidebar-filter"
            role="tablist"
            aria-label="Filter chat sessions"
          >
            <button
              type="button"
              role="tab"
              aria-selected={filter === "workflow"}
              className={`rs-chat-filter-btn${filter === "workflow" ? " is-active" : ""}`}
              onClick={() => onFilterChange("workflow")}
            >
              This workflow
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === "all"}
              className={`rs-chat-filter-btn${filter === "all" ? " is-active" : ""}`}
              onClick={() => onFilterChange("all")}
            >
              All flows
            </button>
          </div>
        </div>

        {error && (
          <div className="rs-chat-sidebar-error" role="alert">
            <span>{error}</span>
            {onDismissError && (
              <button
                type="button"
                className="rs-chat-sidebar-err-close"
                aria-label="Dismiss error"
                onClick={onDismissError}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        <div className="rs-chat-sidebar-scroll">
          {loading && sessions.length === 0 ? (
            <div className="rs-chat-sidebar-empty">Loading chats...</div>
          ) : groups.length === 0 ? (
            <div className="rs-chat-sidebar-empty">
              <MessageSquare size={18} className="rs-chat-empty-sb-icon" aria-hidden="true" />
              <span>
                {searchQuery.trim()
                  ? "No chats match your search."
                  : filter === "workflow"
                  ? "No chats for this workflow yet."
                  : "No saved chats yet."}
              </span>
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.label} className="rs-chat-session-group">
                <div className="rs-chat-session-group-label">{group.label}</div>
                {group.sessions.map((s) => {
                  const isActive = s.id === activeSessionId;
                  const isRenaming = renamingId === s.id;
                  const isConfirmingDelete = confirmDeleteId === s.id;
                  const isBusy = busyId === s.id;
                  const relTime = formatRelativeChatTime(s.updated_at || s.created_at);
                  const msgLabel =
                    s.message_count === 1 ? "1 msg" : `${s.message_count} msgs`;

                  return (
                    <div
                      key={s.id}
                      className={`rs-chat-session-item${isActive ? " is-active" : ""}${
                        isConfirmingDelete ? " is-confirming" : ""
                      }`}
                    >
                      {isRenaming ? (
                        <form
                          className="rs-chat-session-rename-form"
                          onSubmit={(e) => {
                            e.preventDefault();
                            void commitRename();
                          }}
                        >
                          <input
                            type="text"
                            autoFocus
                            value={renameDraft}
                            maxLength={120}
                            aria-label="Rename chat session"
                            className="rs-chat-session-rename-input"
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                setRenamingId(null);
                              }
                            }}
                          />
                          <button
                            type="submit"
                            disabled={isBusy}
                            className="rs-chat-session-icon-btn"
                            aria-label="Save session name"
                          >
                            <Check size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="rs-chat-session-icon-btn"
                            aria-label="Cancel rename"
                            onClick={() => setRenamingId(null)}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        </form>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="rs-chat-session-select"
                            onClick={() => onSelectSession(s.id)}
                            title={s.title}
                            aria-current={isActive ? "true" : undefined}
                          >
                            <span className="rs-chat-session-icon-tile" aria-hidden="true">
                              <MessageSquare size={12} />
                            </span>
                            <span className="rs-chat-session-copy">
                              <span className="rs-chat-session-title">{s.title}</span>
                              <span className="rs-chat-session-meta">
                                {filter === "all" && s.workflow_name ? (
                                  <span className="rs-chat-session-wf-tag">
                                    {s.workflow_name}
                                  </span>
                                ) : (
                                  <span>{msgLabel}</span>
                                )}
                                {relTime && (
                                  <>
                                    <span className="rs-chat-session-dot" aria-hidden="true">
                                      ·
                                    </span>
                                    <span>{relTime}</span>
                                  </>
                                )}
                              </span>
                            </span>
                          </button>

                          <div className="rs-chat-session-actions">
                            {isConfirmingDelete ? (
                              <>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  className="rs-chat-session-icon-btn is-danger"
                                  aria-label="Confirm delete session"
                                  title="Confirm delete"
                                  onClick={() => void handleDelete(s.id)}
                                >
                                  <Check size={12} aria-hidden="true" />
                                </button>
                                <button
                                  type="button"
                                  className="rs-chat-session-icon-btn"
                                  aria-label="Cancel delete"
                                  title="Cancel"
                                  onClick={() => setConfirmDeleteId(null)}
                                >
                                  <X size={12} aria-hidden="true" />
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="rs-chat-session-icon-btn"
                                  aria-label={`Rename ${s.title}`}
                                  title="Rename"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    beginRename(s);
                                  }}
                                >
                                  <Pencil size={11} aria-hidden="true" />
                                </button>
                                <button
                                  type="button"
                                  className="rs-chat-session-icon-btn is-danger"
                                  aria-label={`Delete ${s.title}`}
                                  title="Delete"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setRenamingId(null);
                                    setConfirmDeleteId(s.id);
                                  }}
                                >
                                  <Trash2 size={11} aria-hidden="true" />
                                </button>
                              </>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}

          {nextCursor && !searchQuery.trim() && (
            <button
              type="button"
              disabled={loadingMore}
              className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm rs-chat-sidebar-more"
              onClick={onLoadMore}
            >
              {loadingMore ? "Loading..." : "Load more chats"}
            </button>
          )}
        </div>

        <div className="rs-chat-sidebar-foot">
          <span>Local history</span>
          <span className="rs-chat-sidebar-foot-dot" aria-hidden="true" />
          <span>SQLite</span>
        </div>
      </aside>
    );
  }
);

ChatSessionSidebar.displayName = "ChatSessionSidebar";
