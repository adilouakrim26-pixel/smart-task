import React, { useState } from 'react';
import { Check, Copy, Download, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { copyTextSafe } from '../lib/clipboard';

function getDirectAppUrl(): string {
  const origin = window.location.origin;
  if (origin.includes('://ais-dev-')) {
    return origin.replace('://ais-dev-', '://ais-pre-');
  }
  return origin;
}

interface PWAInstallButtonProps {
  compact?: boolean;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ compact = false }) => {
  const { isInstallable, isInstalled, isIOS, isInIframe, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  if (isInstalled) {
    return null;
  }

  const directUrl = getDirectAppUrl();

  const handleCopyUrl = async () => {
    const ok = await copyTextSafe(directUrl);
    if (ok) {
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    }
  };

  if (isInstallable && !isInIframe) {
    return (
      <button
        type="button"
        onClick={install}
        className={`min-h-[38px] inline-flex items-center justify-center gap-1.5 font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors whitespace-nowrap ${
          compact ? 'w-full px-3 py-2 text-xs' : 'px-3.5 py-2 text-xs'
        }`}
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        Installer l&apos;application
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setShowGuide(true)}
        className={`min-h-[38px] inline-flex items-center justify-center gap-1.5 font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] hover:bg-stone-50 dark:hover:bg-slate-800 border border-stone-200 dark:border-white/[0.1] rounded-xl transition-colors whitespace-nowrap ${
          compact ? 'w-full px-3 py-2 text-xs' : 'px-3 py-2 text-xs'
        }`}
      >
        <Smartphone className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400 shrink-0" />
        {isIOS ? 'Ajouter sur iPhone' : 'Installer sur téléphone'}
      </button>

      {showGuide && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4">
          <div className="w-full max-w-md bg-white dark:bg-[#121722] border border-stone-200 dark:border-white/[0.08] rounded-2xl p-6 shadow-xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 font-display">
                  Installer Mon Cahier sur votre téléphone
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  تثبيت التطبيق مباشرة على الشاشة الرئيسية (Android &amp; iPhone)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="min-h-[36px] min-w-[36px] flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-xl"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {isInIframe && (
              <div className="p-3 bg-stone-50 dark:bg-[#0b0e14] rounded-xl space-y-2">
                <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  1. Ouvrez le lien direct dans Chrome (Android) ou Safari (iPhone) :
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={directUrl}
                    className="flex-1 min-w-0 px-2.5 py-1.5 text-[11px] font-mono bg-white dark:bg-[#121722] text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={handleCopyUrl}
                    className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-lg shrink-0"
                  >
                    {copiedUrl ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedUrl ? 'Copié' : 'Copier'}
                  </button>
                </div>
              </div>
            )}

            <div className="divide-y divide-stone-100 dark:divide-white/[0.06] text-xs text-slate-700 dark:text-slate-300">
              <div className="py-3">
                <div className="font-semibold text-slate-900 dark:text-slate-100 mb-1">
                  Android (Chrome)
                </div>
                <p>
                  Cliquez sur le bouton <strong>Installer l&apos;application</strong> ou sur le menu{' '}
                  <strong>⋮</strong> puis <strong>Installer l&apos;application / Ajouter à l&apos;écran d&apos;accueil</strong>.
                </p>
              </div>

              <div className="py-3">
                <div className="font-semibold text-slate-900 dark:text-slate-100 mb-1">
                  iPhone / iPad (Safari)
                </div>
                <p>
                  Appuyez sur le bouton <strong>Partager</strong> en bas de Safari, puis sélectionnez{' '}
                  <strong>Sur l&apos;écran d&apos;accueil</strong>.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setShowGuide(false)}
              className="w-full min-h-[42px] py-2 text-xs font-semibold text-slate-800 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors"
            >
              Fermer
            </button>
          </div>
        </div>
      )}
    </>
  );
};
