import React, { useEffect, useState } from "react";

const BOOT_WORD = "RAGSHELL";

export interface BootSplashProps {
  status: "connecting" | "ready" | "error";
  error?: string | null;
}

/**
 * Zero-dependency pure-CSS 3D stagger cube-flip startup splash.
 * Fades out smoothly once the local Python engine reports ready.
 */
export const BootSplash: React.FC<BootSplashProps> = React.memo(({ status, error }) => {
  const [mounted, setMounted] = useState(status !== "ready");
  const [fadingOut, setFadingOut] = useState(false);

  useEffect(() => {
    if (status === "ready") {
      setFadingOut(true);
      const unmountTimer = window.setTimeout(() => {
        setMounted(false);
      }, 240);
      return () => {
        window.clearTimeout(unmountTimer);
      };
    }
    setFadingOut(false);
    setMounted(true);
  }, [status]);

  if (!mounted) return null;

  return (
    <div
      className={`rs-boot-screen${fadingOut ? " is-leaving" : ""}`}
      role={status === "error" ? "alert" : "status"}
      aria-label={status === "error" ? "Engine startup failed" : "Starting Ragshell"}
    >
      <div className="rs-flip-word" aria-label={BOOT_WORD}>
        {Array.from(BOOT_WORD).map((char, idx) => (
          <span
            key={idx}
            className="rs-flip-char"
            style={{ "--i": idx } as React.CSSProperties}
            aria-hidden="true"
          >
            <span className="rs-flip-face rs-flip-front">{char}</span>
            <span className="rs-flip-face rs-flip-back">{char}</span>
          </span>
        ))}
      </div>

      {status === "error" ? (
        <div className="rs-boot-error-card">
          <span className="rs-boot-error-text">
            {error || "Could not reach local Python engine."}
          </span>
          <button
            type="button"
            className="rs-theme-btn rs-theme-btn-primary rs-theme-btn-sm"
            onClick={() => window.location.reload()}
          >
            Retry
          </button>
        </div>
      ) : (
        <span className="rs-boot-status">Starting local engine...</span>
      )}
    </div>
  );
});

BootSplash.displayName = "BootSplash";
