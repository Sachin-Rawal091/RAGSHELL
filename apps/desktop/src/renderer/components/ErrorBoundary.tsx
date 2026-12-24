import React from "react";

export interface ErrorBoundaryProps {
  scope?: string;
  children: React.ReactNode;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  copied: boolean;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: "",
      copied: false,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      errorMessage: error?.message || "Unexpected rendering error.",
      copied: false,
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[Ragshell ErrorBoundary:${this.props.scope ?? "App"}]`, error, info.componentStack);
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: "", copied: false });
    this.props.onReset?.();
  };

  private handleReload = (): void => {
    if (typeof window !== "undefined" && window.location?.reload) {
      window.location.reload();
    }
  };

  private handleCopy = async (): Promise<void> => {
    const scope = this.props.scope ?? "Application";
    const payload = `Ragshell UI error (${scope}): ${this.state.errorMessage}`;
    try {
      await navigator.clipboard.writeText(payload);
      this.setState({ copied: true });
    } catch {
      this.setState({ copied: false });
    }
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const scope = this.props.scope ?? "Application";
    return (
      <div
        role="alert"
        aria-live="assertive"
        style={{
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "24px",
          backgroundColor: "var(--bg-primary)",
          color: "var(--text-primary)",
        }}
      >
        <div
          style={{
            maxWidth: "520px",
            width: "100%",
            backgroundColor: "var(--surface-panel)",
            border: "1px solid var(--border-subtle)",
            borderRadius: "var(--radius-panel)",
            padding: "24px",
            boxShadow: "var(--shadow-card)",
          }}
        >
          <h2 style={{ fontSize: "18px", fontWeight: 600, marginBottom: "8px" }}>
            Something went wrong in {scope}
          </h2>
          <p style={{ fontSize: "13px", color: "var(--text-secondary)", marginBottom: "16px", lineHeight: 1.5 }}>
            Ragshell hit an unexpected UI error. Your saved workflows and local database were not deleted.
          </p>
          <pre
            style={{
              backgroundColor: "var(--bg-secondary)",
              border: "1px solid var(--border-subtle)",
              borderRadius: "10px",
              padding: "12px",
              fontSize: "12px",
              color: "var(--status-error)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              marginBottom: "16px",
              maxHeight: "180px",
              overflow: "auto",
            }}
          >
            {this.state.errorMessage}
          </pre>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={this.handleReset}
              style={{
                backgroundColor: "var(--accent-primary)",
                color: "var(--bg-primary)",
                border: "none",
                borderRadius: "10px",
                padding: "8px 14px",
                fontSize: "13px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Try Again
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              style={{
                backgroundColor: "var(--surface-elevated)",
                color: "var(--text-primary)",
                border: "1px solid var(--border-subtle)",
                borderRadius: "10px",
                padding: "8px 14px",
                fontSize: "13px",
                cursor: "pointer",
              }}
            >
              Reload Window
            </button>
            <button
              type="button"
              onClick={() => void this.handleCopy()}
              style={{
                backgroundColor: "transparent",
                color: "var(--text-secondary)",
                border: "1px solid var(--border-subtle)",
                borderRadius: "10px",
                padding: "8px 14px",
                fontSize: "13px",
                cursor: "pointer",
              }}
            >
              {this.state.copied ? "Copied" : "Copy Details"}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
