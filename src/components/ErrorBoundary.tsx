import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || 'Unexpected runtime error.' };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="h-screen w-screen flex items-center justify-center bg-slate-50 p-6">
          <div className="max-w-md w-full bg-white border border-slate-300 p-6 space-y-4 shadow-sm">
            <div className="flex items-center gap-2 text-red-700">
              <AlertTriangle className="w-5 h-5 shrink-0" />
              <h1 className="text-[15px] font-semibold">Workspace Recovery</h1>
            </div>
            <p className="text-[13px] text-slate-600 leading-relaxed">
              The studio encountered an unexpected error while rendering the board model:
            </p>
            <pre className="p-2.5 bg-slate-50 border border-slate-200 font-mono text-[11px] text-red-800 overflow-auto max-h-32">
              {this.state.message}
            </pre>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="h-8 px-3 bg-slate-900 hover:bg-slate-800 text-white text-[12px] font-medium flex items-center gap-1.5"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reload Studio</span>
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
