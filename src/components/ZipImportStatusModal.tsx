import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, FileArchive, FolderPlus, Loader2, X } from 'lucide-react';
import { splitModuleTitle } from '../constants/moduleCovers';
import type { ModuleItem } from '../types/cahier';
import type { StoredZipLesson } from '../types/zipLesson';

export interface PendingBatchZipItem {
  fileName: string;
  lesson: StoredZipLesson;
  suggestedModuleId: string;
}

export interface BatchZipAssignment {
  lesson: StoredZipLesson;
  targetModuleId: string;
  newModuleName?: string;
}

interface ZipImportStatusModalProps {
  importing: boolean;
  syncing?: boolean;
  syncProgress?: { current: number; total: number } | null;
  inRoom?: boolean;
  error: string | null;
  pendingLesson?: StoredZipLesson | null;
  pendingBatch?: PendingBatchZipItem[] | null;
  batchWarnings?: string[];
  modules?: ModuleItem[];
  suggestedModuleId?: string;
  isMoveOnly?: boolean;
  onConfirmSave?: (targetModuleId: string, newModuleName?: string) => void;
  onConfirmBatchSave?: (assignments: BatchZipAssignment[]) => void;
  onRetryPick: () => void;
  onClose: () => void;
}

export const ZipImportStatusModal: React.FC<ZipImportStatusModalProps> = ({
  importing,
  syncing = false,
  syncProgress = null,
  inRoom = false,
  error,
  pendingLesson = null,
  pendingBatch = null,
  batchWarnings = [],
  modules = [],
  suggestedModuleId = '',
  isMoveOnly = false,
  onConfirmSave,
  onConfirmBatchSave,
  onRetryPick,
  onClose,
}) => {
  const [selectedModId, setSelectedModId] = useState<string>(
    suggestedModuleId || modules[0]?.id || '__new__'
  );
  const [newModName, setNewModName] = useState<string>('');

  const [batchSelections, setBatchSelections] = useState<
    Record<string, { modId: string; newName: string }>
  >({});

  useEffect(() => {
    if (!pendingLesson) return;
    const initialId =
      suggestedModuleId &&
      (suggestedModuleId === '__new__' || modules.some((m) => m.id === suggestedModuleId))
        ? suggestedModuleId
        : modules[0]?.id || '__new__';
    setSelectedModId(initialId);
    setNewModName(
      (pendingLesson.module || pendingLesson.matiere || 'Nouveau module').trim().slice(0, 160)
    );
  }, [pendingLesson, suggestedModuleId, modules]);

  useEffect(() => {
    if (!pendingBatch || pendingBatch.length === 0) return;
    const init: Record<string, { modId: string; newName: string }> = {};
    for (const item of pendingBatch) {
      const initialId =
        item.suggestedModuleId &&
        (item.suggestedModuleId === '__new__' ||
          modules.some((m) => m.id === item.suggestedModuleId))
          ? item.suggestedModuleId
          : modules[0]?.id || '__new__';
      init[item.lesson.id] = {
        modId: initialId,
        newName: (item.lesson.module || item.lesson.matiere || 'Nouveau module')
          .trim()
          .slice(0, 160),
      };
    }
    setBatchSelections(init);
  }, [pendingBatch, modules]);

  const hasBatch = Boolean(pendingBatch && pendingBatch.length > 0);
  if (!importing && !syncing && !error && !pendingLesson && !hasBatch) return null;

  const handleConfirm = (e: React.FormEvent) => {
    e.preventDefault();
    if (!onConfirmSave) return;
    if (selectedModId === '__new__') {
      const cleaned =
        newModName.trim() || pendingLesson?.module || pendingLesson?.matiere || 'Nouveau module';
      onConfirmSave('__new__', cleaned);
    } else {
      onConfirmSave(selectedModId);
    }
  };

  const handleConfirmBatch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!onConfirmBatchSave || !pendingBatch) return;
    const assignments: BatchZipAssignment[] = pendingBatch.map((item) => {
      const sel = batchSelections[item.lesson.id];
      const modId = sel?.modId || item.suggestedModuleId || '__new__';
      const newName =
        modId === '__new__'
          ? sel?.newName.trim() || item.lesson.module || item.lesson.matiere || 'Nouveau module'
          : undefined;
      return {
        lesson: item.lesson,
        targetModuleId: modId,
        newModuleName: newName,
      };
    });
    onConfirmBatchSave(assignments);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={
        hasBatch
          ? 'Import multiple de leçons ZIP'
          : isMoveOnly
            ? 'Déplacer le cours vers un module'
            : 'Import de leçon ZIP'
      }
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs p-4 flex items-center justify-center"
    >
      <div
        className={`${
          hasBatch ? 'max-w-lg' : 'max-w-md'
        } w-full bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] rounded-2xl p-6 space-y-4 shadow-xl animate-settle`}
      >
        {importing || syncing ? (
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-rose-50 dark:bg-rose-950/40 flex items-center justify-center shrink-0">
              <Loader2 className="w-5 h-5 animate-spin text-rose-700 dark:text-rose-400" />
            </div>
            <div className="min-w-0 space-y-0.5">
              <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display tabular-nums">
                {syncing
                  ? syncProgress && syncProgress.total > 1
                    ? `Synchronisation avec le salon (${syncProgress.current}/${syncProgress.total})...`
                    : 'Synchronisation avec le salon...'
                  : 'Importation du ZIP en cours...'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {syncing
                  ? 'Envoi de la leçon, des schémas et des QCM pour tous les membres du salon.'
                  : 'Extraction et sauvegarde locale dans votre navigateur.'}
              </p>
            </div>
          </div>
        ) : hasBatch && pendingBatch ? (
          <form onSubmit={handleConfirmBatch} className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-rose-50 dark:bg-rose-950/40 flex items-center justify-center shrink-0">
                  <FileArchive className="w-5 h-5 text-rose-700 dark:text-rose-400" />
                </div>
                <div className="space-y-0.5 min-w-0">
                  <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display">
                    Importer {pendingBatch.length} leçons ZIP
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Vérifiez le module de destination pour chaque cours avant enregistrement.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Fermer"
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {batchWarnings.length > 0 && (
              <div className="text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/50 rounded-xl p-3 space-y-1 max-h-24 overflow-y-auto">
                <div className="font-semibold">
                  {batchWarnings.length} fichier{batchWarnings.length > 1 ? 's' : ''} ignoré
                  {batchWarnings.length > 1 ? 's' : ''} :
                </div>
                {batchWarnings.map((w, idx) => (
                  <div key={idx} className="truncate">
                    • {w}
                  </div>
                ))}
              </div>
            )}

            <div className="max-h-[48vh] overflow-y-auto space-y-2.5 pr-1">
              {pendingBatch.map((item) => {
                const sel = batchSelections[item.lesson.id] || {
                  modId: item.suggestedModuleId || '__new__',
                  newName: (item.lesson.module || item.lesson.matiere || 'Nouveau module').slice(
                    0,
                    160
                  ),
                };
                return (
                  <div
                    key={item.lesson.id}
                    className="bg-stone-50/85 dark:bg-white/[0.03] border border-stone-200/80 dark:border-white/[0.08] rounded-xl p-3 space-y-2"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                        {item.lesson.titre}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
                        {item.lesson.matiere} · {item.lesson.schemas.length} schéma
                        {item.lesson.schemas.length > 1 ? 's' : ''} · {item.lesson.questions.length}{' '}
                        QCM
                      </div>
                    </div>

                    <select
                      aria-label={`Module pour ${item.lesson.titre}`}
                      value={sel.modId}
                      onChange={(e) =>
                        setBatchSelections((prev) => ({
                          ...prev,
                          [item.lesson.id]: { ...sel, modId: e.target.value },
                        }))
                      }
                      className="w-full min-h-[38px] px-2.5 py-1.5 text-xs bg-white dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-600"
                    >
                      {modules.map((mod) => {
                        const parts = splitModuleTitle(mod.name);
                        const label = parts.kicker ? `${parts.kicker} — ${parts.title}` : parts.title;
                        return (
                          <option key={mod.id} value={mod.id}>
                            {label}
                          </option>
                        );
                      })}
                      <option value="__new__">
                        + Créer : {item.lesson.module || item.lesson.matiere || 'Nouveau module'}
                      </option>
                    </select>

                    {sel.modId === '__new__' && (
                      <input
                        type="text"
                        value={sel.newName}
                        onChange={(e) =>
                          setBatchSelections((prev) => ({
                            ...prev,
                            [item.lesson.id]: { ...sel, newName: e.target.value },
                          }))
                        }
                        maxLength={160}
                        required
                        placeholder="Nom du nouveau module"
                        className="w-full min-h-[36px] px-2.5 py-1.5 text-xs bg-white dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-600"
                      />
                    )}
                  </div>
                );
              })}
            </div>

            {inRoom && (
              <p className="text-[11px] text-emerald-700 dark:text-emerald-400 bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200/70 dark:border-emerald-800/40 rounded-xl px-3 py-2">
                Toutes ces leçons seront synchronisées automatiquement avec les membres du salon.
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[38px] px-3.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl cursor-pointer"
              >
                Annuler
              </button>
              <button
                type="submit"
                className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl shadow-xs cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>Tout enregistrer ({pendingBatch.length})</span>
              </button>
            </div>
          </form>
        ) : pendingLesson ? (
          <form onSubmit={handleConfirm} className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-rose-50 dark:bg-rose-950/40 flex items-center justify-center shrink-0">
                  <FileArchive className="w-5 h-5 text-rose-700 dark:text-rose-400" />
                </div>
                <div className="space-y-0.5 min-w-0">
                  <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display">
                    {isMoveOnly ? 'Déplacer vers un module' : 'Choisir le module de destination'}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {pendingLesson.titre}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Fermer"
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-xs bg-stone-50 dark:bg-white/[0.03] border border-stone-200/80 dark:border-white/[0.08] rounded-xl p-3 space-y-1">
              <div className="font-semibold text-slate-800 dark:text-slate-200 truncate">
                {pendingLesson.matiere}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                1 PDF · {pendingLesson.schemas.length} schéma
                {pendingLesson.schemas.length > 1 ? 's' : ''} · {pendingLesson.questions.length}{' '}
                question{pendingLesson.questions.length > 1 ? 's' : ''} QCM
              </div>
            </div>

            <div className="space-y-2">
              <label
                htmlFor="zip-target-module"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                {isMoveOnly
                  ? 'Déplacer cette leçon vers le module :'
                  : 'Enregistrer cette leçon dans le module :'}
              </label>
              <select
                id="zip-target-module"
                value={selectedModId}
                onChange={(e) => setSelectedModId(e.target.value)}
                className="w-full min-h-[42px] px-3 py-2 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
              >
                {modules.map((mod) => {
                  const parts = splitModuleTitle(mod.name);
                  const label = parts.kicker ? `${parts.kicker} — ${parts.title}` : parts.title;
                  return (
                    <option key={mod.id} value={mod.id}>
                      {label}
                    </option>
                  );
                })}
                <option value="__new__">+ Créer un nouveau module...</option>
              </select>

              {selectedModId === '__new__' && (
                <div className="pt-1 space-y-1.5">
                  <label
                    htmlFor="zip-new-module-name"
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                    <span>Nom du nouveau module</span>
                  </label>
                  <input
                    id="zip-new-module-name"
                    type="text"
                    value={newModName}
                    onChange={(e) => setNewModName(e.target.value)}
                    maxLength={160}
                    required
                    placeholder="Ex: IPS1 - Terminologie et Sémiologie"
                    className="w-full min-h-[40px] px-3 py-2 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                  />
                </div>
              )}
            </div>

            {inRoom && (
              <p className="text-[11px] text-emerald-700 dark:text-emerald-400 bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200/70 dark:border-emerald-800/40 rounded-xl px-3 py-2">
                Cette leçon sera synchronisée automatiquement avec tous les membres du salon.
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[38px] px-3.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl cursor-pointer"
              >
                Annuler
              </button>
              <button
                type="submit"
                className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl shadow-xs cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{isMoveOnly ? 'Déplacer dans ce module' : 'Enregistrer dans ce module'}</span>
              </button>
            </div>
          </form>
        ) : error ? (
          <>
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-red-50 dark:bg-red-950/40 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5 text-red-600 dark:text-red-400" />
                </div>
                <div className="space-y-1 min-w-0">
                  <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display">
                    Impossible d’importer ce ZIP
                  </h2>
                  <p className="text-xs text-red-700 dark:text-red-300 leading-relaxed whitespace-pre-line">
                    {error}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Fermer"
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-[11px] text-slate-500 dark:text-slate-400 bg-stone-50 dark:bg-white/[0.03] border border-stone-200/80 dark:border-white/[0.07] rounded-xl p-3 space-y-1">
              <div className="font-semibold text-slate-700 dark:text-slate-300">
                Structure attendue dans le fichier .zip :
              </div>
              <div>manifest.json · lesson.pdf · schemas/*.svg · questions.json</div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[38px] px-3.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl cursor-pointer"
              >
                Fermer
              </button>
              <button
                type="button"
                onClick={onRetryPick}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl cursor-pointer"
              >
                <FileArchive className="w-3.5 h-3.5" />
                <span>Choisir un autre ZIP</span>
              </button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
};
