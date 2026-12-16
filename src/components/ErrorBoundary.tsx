import React from 'react';
import { RefreshCw } from 'lucide-react';
import { reloadAppFresh } from '../lib/apiClient';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || 'Une erreur inattendue est survenue.',
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#f8f6f2] dark:bg-[#090c12] flex items-center justify-center p-6">
          <div className="max-w-lg w-full bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 shadow-sm space-y-5">
            <div className="space-y-2">
              <h1 className="text-xl font-bold font-display text-slate-900 dark:text-slate-100">
                Erreur d&apos;application
              </h1>
              <p className="text-sm text-slate-600 dark:text-slate-400 break-words leading-relaxed">
                {this.state.message}
              </p>
              <p dir="rtl" className="font-arabic text-xs text-slate-500 dark:text-slate-400">
                وقع مشكل مؤقت. ضغط على الزر لتحت باش تعاود تفتح التطبيق بشكل نظيف.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void reloadAppFresh()}
              className="min-h-[42px] inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Recharger l&apos;application</span>
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
