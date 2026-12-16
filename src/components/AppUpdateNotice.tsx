import React from 'react';
import { RefreshCw, X } from 'lucide-react';
import { useAppUpdate } from '../lib/appVersion';

export const AppUpdateNotice: React.FC = () => {
  const { updateAvailable, refreshing, dismissed, triggerRefresh, dismissNotice } =
    useAppUpdate();

  if (!updateAvailable || (dismissed && !refreshing)) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="no-print fixed top-16 inset-x-3 sm:left-1/2 sm:-translate-x-1/2 sm:right-auto sm:w-full sm:max-w-md z-50"
    >
      <div className="relative overflow-hidden rounded-2xl bg-white/95 dark:bg-[#121722]/95 backdrop-blur-md border border-rose-300/90 dark:border-rose-500/35 shadow-[0_14px_38px_-10px_rgba(190,18,60,0.28)] dark:shadow-[0_16px_42px_-10px_rgba(0,0,0,0.7)] px-3.5 py-3 flex items-center gap-3">
        <div className="relative shrink-0 w-10 h-10 rounded-xl bg-rose-700 text-white flex items-center justify-center shadow-sm">
          <RefreshCw
            className={`w-4.5 h-4.5 ${refreshing ? 'animate-spin' : ''}`}
            strokeWidth={2.1}
          />
          {!refreshing && (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 flex h-2.5 w-2.5"
            >
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-85" />
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-rose-300 ring-2 ring-white dark:ring-[#121722]" />
            </span>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-bold text-slate-900 dark:text-slate-100 leading-tight">
            Nouvelle mise à jour disponible
          </p>
          <p className="mt-0.5 text-[11.5px] text-slate-600 dark:text-slate-300 leading-snug">
            {refreshing
              ? 'Actualisation de l’application en cours…'
              : 'Appuyez sur Actualiser pour charger la dernière version.'}
          </p>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={triggerRefresh}
            disabled={refreshing}
            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-700 hover:bg-rose-800 active:scale-[0.97] text-white text-xs font-semibold shadow-sm transition-all cursor-pointer disabled:opacity-75"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`}
              strokeWidth={2.2}
            />
            <span>{refreshing ? 'Mise à jour…' : 'Actualiser'}</span>
          </button>

          {!refreshing && (
            <button
              type="button"
              onClick={dismissNotice}
              title="Plus tard"
              aria-label="Fermer la notification de mise à jour"
              className="p-2 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.06] transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
