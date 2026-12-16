import React, { useEffect, useState } from 'react';
import { Save, RotateCcw, Check } from 'lucide-react';
import { doc, updateDoc, serverTimestamp } from 'firebase/firestore';
import { commitOfflineSafe, db, handleFirestoreError, OperationType } from '../lib/firebase';
import { DEFAULT_CAHIER_RULES } from '../constants/defaultRules';

interface RulesEditorProps {
  roomId: string;
  currentRules: string;
}

export const RulesEditor: React.FC<RulesEditorProps> = ({ roomId, currentRules }) => {
  const [draft, setDraft] = useState(currentRules || DEFAULT_CAHIER_RULES);
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);

  useEffect(() => {
    setDraft(currentRules || DEFAULT_CAHIER_RULES);
  }, [currentRules]);

  const isDirty = draft !== (currentRules || DEFAULT_CAHIER_RULES);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    const roomPath = `rooms/${roomId}`;
    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', roomId), {
          customRules: draft.slice(0, 15000),
          updatedAt: serverTimestamp(),
        })
      );
      setSavedToast(true);
      setTimeout(() => setSavedToast(false), 2500);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, roomPath);
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefault = () => {
    setDraft(DEFAULT_CAHIER_RULES);
  };

  return (
    <div className="space-y-6 max-w-4xl mx-auto animate-settle">
      {/* Unboxed Editorial Header */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pt-1">
        <div className="space-y-1.5 min-w-0">
          <p className="text-xs font-medium text-rose-700 dark:text-rose-400">
            Consignes partagées
          </p>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight leading-tight">
            Règles du cahier
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
            Consignes et notes partagées dans le salon.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleResetDefault}
            className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] rounded-xl transition-colors whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Par défaut</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className={`min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-xl transition-colors whitespace-nowrap disabled:opacity-60 ${
              savedToast
                ? 'bg-emerald-600 text-white'
                : isDirty
                ? 'bg-rose-700 hover:bg-rose-800 text-white'
                : 'bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 text-white dark:text-slate-900'
            }`}
          >
            {savedToast ? <Check className="w-3.5 h-3.5" /> : <Save className="w-3.5 h-3.5" />}
            <span>{savedToast ? 'Enregistré' : saving ? 'Sauvegarde...' : 'Enregistrer'}</span>
          </button>
        </div>
      </header>

      <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3 shadow-xs">
        <textarea
          dir="auto"
          rows={18}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={15000}
          aria-label="Règles de rédaction du cahier"
          className="w-full p-4 text-sm font-arabic leading-relaxed bg-stone-50/80 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200/90 dark:border-white/[0.08] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600 resize-y"
        />

        <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 tabular-nums px-1">
          <span>
            {isDirty
              ? 'Modifications non enregistrées'
              : 'Synchronisé avec le salon'}
          </span>
          <span>{draft.length.toLocaleString('fr-FR')} / 15 000</span>
        </div>
      </div>
    </div>
  );
};
