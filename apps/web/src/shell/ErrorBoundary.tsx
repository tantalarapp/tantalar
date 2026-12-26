import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  readonly children: ReactNode;
  readonly resetKey?: string;
  readonly title?: string;
  readonly actionLabel?: string;
  readonly onReset?: () => void;
}

interface ErrorBoundaryState {
  readonly failed: boolean;
  readonly chunkFailed: boolean;
}

function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
  return /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i.test(message);
}

/** A safe recovery surface for render failures. Error details stay in logs. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { failed: false, chunkFailed: false };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { failed: true, chunkFailed: isChunkLoadError(error) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Tantalar interface failure", error, info.componentStack);
  }

  override componentDidUpdate(previous: ErrorBoundaryProps): void {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.setState({ failed: false, chunkFailed: false });
    }
  }

  private readonly reset = (): void => {
    this.setState({ failed: false, chunkFailed: false });
    this.props.onReset?.();
  };

  private readonly reload = (): void => {
    window.location.reload();
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;

    return (
      <section className="tantalar-error-boundary" role="alert" data-testid="error-boundary">
        <h1>{this.props.title ?? "This page could not be displayed"}</h1>
        <p>
          {this.state.chunkFailed
            ? "A page file could not be downloaded. Check your connection and reload the page."
            : "Your data is safe. Try again, or return to a known working page."}
        </p>
        {this.state.chunkFailed ? (
          <button type="button" onClick={this.reload}>
            Reload page
          </button>
        ) : (
          <button type="button" onClick={this.reset}>
            {this.props.actionLabel ?? "Try again"}
          </button>
        )}
      </section>
    );
  }
}
