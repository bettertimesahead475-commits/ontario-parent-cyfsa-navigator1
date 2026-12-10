import React, { ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";

interface Props {
  children: ReactNode;
  /** The current route. Navigating elsewhere clears an error shown for the previous page. */
  resetKey?: string;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

const ComponentClass = (React as any).Component as new (props: Props) => {
  props: Props;
  state: State;
  setState(state: Partial<State> | ((prevState: State) => Partial<State>)): void;
};

export class ErrorBoundary extends ComponentClass {
  state: State = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidUpdate(prev: Props) {
    if (this.state.hasError && prev.resetKey !== this.props.resetKey) this.setState({ hasError: false, error: null });
  }

  public componentDidCatch(error: Error, errorInfo: any) {
    console.error("[CYFSA Navigator] Uncaught runtime error:", error, errorInfo);
  }

  private handleReset = () => {
    // Every step is a promise, so a missing API or a refused step ends in a rejection that allSettled absorbs.
    // The reload still runs, and a step that never settles cannot hold it back for more than a moment.
    const clearCaches = Promise.resolve()
      .then(() => caches.keys())
      .then((names) => Promise.all(names.map((name) => caches.delete(name))));
    const unregisterWorkers = Promise.resolve()
      .then(() => navigator.serviceWorker.getRegistrations())
      .then((regs) => Promise.all(regs.map((reg) => reg.unregister())));
    const settled = Promise.allSettled([clearCaches, unregisterWorkers]);
    const limit = new Promise<void>((resolve) => setTimeout(resolve, 1500));
    void Promise.race([settled, limit]).then(() => window.location.reload());
  };

  public render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="min-h-[60vh] flex flex-col items-center justify-center p-6 text-center font-sans">
          <div className="w-14 h-14 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center mb-4 text-rose-600">
            <AlertTriangle className="w-7 h-7" />
          </div>
          <h2 className="font-display font-bold text-xl text-slate-900 mb-2">
            Unable to Load View
          </h2>
          <p className="text-sm text-slate-600 max-w-md mb-6 leading-relaxed">
            The application encountered a temporary display issue. Click below to reload and clear cached assets.
          </p>
          <div className="flex gap-3">
            <button
              onClick={this.handleReset}
              className="px-5 py-2.5 bg-brand-600 hover:bg-brand-700 text-white rounded-xl text-xs font-bold transition flex items-center gap-2 cursor-pointer shadow-sm"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Reload &amp; Clear Cache</span>
            </button>
          </div>
          {this.state.error && (
            <details className="mt-6 text-left max-w-lg bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs text-slate-500 font-mono">
              <summary className="cursor-pointer font-bold text-slate-700">Diagnostic Details</summary>
              <pre className="mt-2 whitespace-pre-wrap overflow-x-auto">{this.state.error.message}</pre>
            </details>
          )}
        </div>
      );
    }

    return this.props.children;
  }
}
