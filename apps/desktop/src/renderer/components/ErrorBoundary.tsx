import { Component, type ErrorInfo, type ReactNode } from "react";
import { OaMark } from "./Icons.tsx";

export interface ErrorBoundaryProps {
  children: ReactNode;
  onReload?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

/**
 * Top-level Studio error boundary catching unexpected Chrome renderer crashes
 * so the desktop window never white-screens.
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Intentionally handled gracefully by rendering the Studio recovery card.
  }

  private handleReload = () => {
    if (this.props.onReload) {
      this.setState({ hasError: false });
      this.props.onReload();
      return;
    }
    window.location.reload();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <main
        style={{
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
        }}
      >
        <section
          className="oa-win solo"
          role="alert"
          aria-label="Something went wrong"
        >
          <div className="oa-solo-body">
            <div className="oa-app-tile">
              <OaMark size={30} />
            </div>
            <h1 className="oa-solo-h">Something went wrong</h1>
            <p className="oa-solo-p">
              Open Artifacts hit an unexpected display error. Your open tabs and
              local files are safe.
            </p>
            <button
              type="button"
              className="oa-btn accent"
              onClick={this.handleReload}
            >
              Reload
            </button>
          </div>
        </section>
      </main>
    );
  }
}
