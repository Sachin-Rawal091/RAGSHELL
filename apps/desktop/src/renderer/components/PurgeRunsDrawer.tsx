import React, { useCallback, useState } from "react";
import { purgeRuns } from "../api";
import type { RunPurgeResponse } from "../types";

export interface PurgeRunsDrawerProps {
  open: boolean;
  isRunning: boolean;
  inputId?: string;
}

export const PurgeRunsDrawer: React.FC<PurgeRunsDrawerProps> = ({
  open,
  isRunning,
  inputId = "rs-purge-keep",
}) => {
  const [keepLatest, setKeepLatest] = useState(10);
  const [preview, setPreview] = useState<RunPurgeResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const handlePreview = useCallback(() => {
    if (busy || isRunning) return;
    setBusy(true);
    setNotice(null);
    void purgeRuns({ dry_run: true, keep_latest: keepLatest })
      .then((res) => setPreview(res))
      .catch((err) =>
        setNotice(
          err instanceof Error ? err.message : "Failed to preview run purge."
        )
      )
      .finally(() => setBusy(false));
  }, [busy, isRunning, keepLatest]);

  const handleConfirm = useCallback(() => {
    if (busy || isRunning) return;
    setBusy(true);
    void purgeRuns({ dry_run: false, keep_latest: keepLatest })
      .then((res) => {
        setPreview(null);
        setNotice(`Purged ${res.deleted_count} historical run(s).`);
      })
      .catch((err) =>
        setNotice(err instanceof Error ? err.message : "Failed to purge runs.")
      )
      .finally(() => setBusy(false));
  }, [busy, isRunning, keepLatest]);

  if (!open) return null;

  return (
    <div className="rs-purge-drawer" role="region" aria-label="Purge historical runs">
      <div className="rs-purge-row">
        <label htmlFor={inputId} className="rs-purge-label">
          Keep latest
        </label>
        <input
          id={inputId}
          type="number"
          min={0}
          max={500}
          value={keepLatest}
          onChange={(e) => {
            const val = Number.parseInt(e.target.value, 10);
            setKeepLatest(Number.isNaN(val) ? 0 : Math.max(0, val));
            setPreview(null);
          }}
          className="rs-purge-input"
        />
        <button
          type="button"
          className="rs-theme-btn rs-theme-btn-outline rs-theme-btn-sm"
          disabled={busy || isRunning}
          onClick={handlePreview}
        >
          Preview
        </button>
      </div>
      {preview && (
        <div className="rs-purge-preview">
          <span>
            {preview.candidate_count === 0
              ? "No older runs match this filter."
              : `${preview.candidate_count} run(s) (${preview.node_run_count} traces, ~${Math.max(
                  1,
                  Math.round(preview.estimated_bytes / 1024)
                )} KB) ready to remove.`}
          </span>
          <div className="rs-purge-actions">
            {preview.candidate_count > 0 && (
              <button
                type="button"
                className="rs-theme-btn rs-theme-btn-danger rs-theme-btn-sm"
                disabled={busy}
                onClick={handleConfirm}
              >
                Confirm purge
              </button>
            )}
            <button
              type="button"
              className="rs-theme-btn rs-theme-btn-ghost rs-theme-btn-sm"
              onClick={() => setPreview(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {notice && (
        <div className="rs-purge-notice" role="status">
          {notice}
        </div>
      )}
    </div>
  );
};
