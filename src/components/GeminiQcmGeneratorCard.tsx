import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  Sparkles,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  extractCahierFromZipLesson,
  generateAiQcmWithGemini,
  MAX_AI_QCM_COUNT,
  qcmQuestionsToZipQuestions,
  saveGeneratedCahierQcm,
  stripLessonForQcm,
} from '../lib/qcmGenerator';
import { saveZipLesson } from '../lib/zipLessonsStore';
import { updateZipLessonQuestionsInRoom } from '../lib/zipRoomSync';
import type {
  LessonDocument,
  QcmDifficulty,
  QcmDocument,
  QcmFormat,
} from '../types/cahier';
import type { StoredZipLesson } from '../types/zipLesson';

export type GeminiQcmTarget =
  | {
      kind: 'lesson';
      lesson: LessonDocument;
      existingQcms: QcmDocument[];
    }
  | {
      kind: 'zip';
      zip: StoredZipLesson;
    };

interface GeminiQcmGeneratorCardProps {
  roomId: string;
  user: User;
  target: GeminiQcmTarget;
  onClose?: () => void;
  onGeneratedLessonQcm?: (qcm: QcmDocument) => void;
  onGeneratedZipQuestions?: (updatedZip: StoredZipLesson, addedCount: number) => void;
}

const LESSON_FORMATS: Array<{ id: QcmFormat; label: string }> = [
  { id: 'single_choice', label: 'QCS (Choix unique)' },
  { id: 'true_false', label: 'Vrai / Faux' },
  { id: 'multiple_choice', label: 'QCM (Multiples)' },
  { id: 'clinical_case', label: 'Cas pratique' },
  { id: 'mixed', label: 'Mixte' },
];

const ZIP_FORMATS: Array<{ id: QcmFormat; label: string }> = [
  { id: 'single_choice', label: 'QCS (Choix unique)' },
  { id: 'true_false', label: 'Vrai / Faux' },
  { id: 'clinical_case', label: 'Cas pratique' },
];

const DIFFICULTIES: Array<{ id: QcmDifficulty; label: string }> = [
  { id: 'facile', label: 'Facile' },
  { id: 'moyen', label: 'Moyen' },
  { id: 'difficile', label: 'Difficile' },
];

const COUNT_PRESETS = [5, 10, 15, 20, 30, 50];

export const GeminiQcmGeneratorCard: React.FC<GeminiQcmGeneratorCardProps> = ({
  roomId,
  user,
  target,
  onClose,
  onGeneratedLessonQcm,
  onGeneratedZipQuestions,
}) => {
  const availableFormats = target.kind === 'zip' ? ZIP_FORMATS : LESSON_FORMATS;
  const [format, setFormat] = useState<QcmFormat>('single_choice');
  const [difficulty, setDifficulty] = useState<QcmDifficulty>('moyen');
  const [count, setCount] = useState<number>(10);
  const [generating, setGenerating] = useState<boolean>(false);
  const [progressText, setProgressText] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const lessonTitle =
    target.kind === 'lesson' ? target.lesson.title : target.zip.titre;
  const subjectLabel =
    target.kind === 'lesson' ? target.lesson.subject : target.zip.matiere;

  const existingPrompts = useMemo(() => {
    if (target.kind === 'lesson') {
      const list: string[] = [];
      for (const qcm of target.existingQcms) {
        for (const q of qcm.questions || []) {
          if (q?.prompt) list.push(q.prompt);
        }
      }
      return list;
    }
    return (target.zip.questions || []).map((q) => q.q).filter(Boolean);
  }, [target]);

  const effectiveFormat =
    target.kind === 'zip' && !ZIP_FORMATS.some((f) => f.id === format)
      ? 'single_choice'
      : format;

  const handleGenerate = async () => {
    if (generating) return;
    setGenerating(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    const safeCount = Math.max(1, Math.min(MAX_AI_QCM_COUNT, Math.round(count || 10)));

    try {
      if (target.kind === 'lesson') {
        setProgressText('Préparation du cours...');
        const compactCahier = stripLessonForQcm(target.lesson);
        const generated = await generateAiQcmWithGemini({
          user,
          cahierData: compactCahier,
          count: safeCount,
          format: effectiveFormat,
          difficulty,
          existingPrompts,
          onProgress: (detail) => setProgressText(detail),
        });

        setProgressText('Enregistrement du QCM dans le salon...');
        const saved = await saveGeneratedCahierQcm({
          roomId,
          user,
          lesson: target.lesson,
          title: generated.title,
          format: effectiveFormat,
          difficulty,
          questions: generated.questions,
        });

        setSuccessMsg(`${saved.questions.length} questions générées avec Gemini !`);
        onGeneratedLessonQcm?.(saved);
      } else {
        setProgressText('Extraction du texte du cours PDF...');
        const compactCahier = await extractCahierFromZipLesson(target.zip);
        const generated = await generateAiQcmWithGemini({
          user,
          cahierData: compactCahier,
          count: safeCount,
          format: effectiveFormat,
          difficulty,
          existingPrompts,
          onProgress: (detail) => setProgressText(detail),
        });

        const converted = qcmQuestionsToZipQuestions(generated.questions, difficulty);
        const existingNorm = new Set(
          (target.zip.questions || []).map((q) => q.q.trim().toLowerCase())
        );
        const uniqueNew = converted.filter((q) => !existingNorm.has(q.q.trim().toLowerCase()));
        const toAppend = uniqueNew.length > 0 ? uniqueNew : converted;
        const mergedQuestions = [...(target.zip.questions || []), ...toAppend].slice(0, 300);

        setProgressText('Sauvegarde et synchronisation des nouvelles questions...');
        let updatedZip: StoredZipLesson = {
          ...target.zip,
          questions: mergedQuestions,
          updatedAt: Date.now(),
        };

        await saveZipLesson(updatedZip).catch(() => {});
        if (roomId) {
          try {
            updatedZip = await updateZipLessonQuestionsInRoom(
              roomId,
              user,
              updatedZip,
              mergedQuestions
            );
            await saveZipLesson(updatedZip).catch(() => {});
          } catch {
            // Keep locally saved questions even if room sync is temporarily unavailable
          }
        }

        setSuccessMsg(
          `${toAppend.length} nouvelles questions ajoutées à ce cours (Total : ${mergedQuestions.length} Q).`
        );
        onGeneratedZipQuestions?.(updatedZip, toAppend.length);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error && err.message
          ? err.message
          : 'Impossible de générer le QCM avec Gemini pour le moment.'
      );
    } finally {
      setGenerating(false);
      setProgressText('');
    }
  };

  return (
    <div className="bg-white dark:bg-[#121722] border border-rose-200/80 dark:border-rose-500/25 rounded-2xl p-4 sm:p-5 space-y-4 shadow-[0_2px_10px_-4px_rgba(190,18,60,0.08)] animate-settle">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-rose-700 dark:text-rose-400">
            <Sparkles className="w-3.5 h-3.5 shrink-0" />
            <span>Générateur Gemini · {subjectLabel}</span>
          </div>
          <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
            {lessonTitle}
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Basé uniquement sur ce cours
            {existingPrompts.length > 0
              ? ` · ${existingPrompts.length} Q existantes envoyées pour éviter les doublons`
              : ''}
          </p>
        </div>

        {onClose && (
          <button
            type="button"
            disabled={generating}
            onClick={onClose}
            aria-label="Fermer le générateur Gemini"
            className="w-8 h-8 inline-flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.08] transition-colors cursor-pointer shrink-0 disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Format */}
      <div className="space-y-1.5">
        <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
          Format des questions
        </label>
        <div className="flex flex-wrap gap-1.5">
          {availableFormats.map((f) => {
            const active = effectiveFormat === f.id;
            return (
              <button
                key={f.id}
                type="button"
                disabled={generating}
                onClick={() => setFormat(f.id)}
                className={`min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-xl border transition-colors cursor-pointer disabled:opacity-50 ${
                  active
                    ? 'bg-rose-700 text-white border-rose-700'
                    : 'bg-stone-50 dark:bg-[#0b0e14] text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06]'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Difficulty */}
      <div className="space-y-1.5">
        <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
          Niveau de difficulté
        </label>
        <div className="grid grid-cols-3 gap-2">
          {DIFFICULTIES.map((d) => {
            const active = difficulty === d.id;
            return (
              <button
                key={d.id}
                type="button"
                disabled={generating}
                onClick={() => setDifficulty(d.id)}
                className={`min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-xl border transition-colors cursor-pointer disabled:opacity-50 ${
                  active
                    ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                    : 'bg-stone-50 dark:bg-[#0b0e14] text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06]'
                }`}
              >
                {d.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Count (1..50 max) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="gemini-qcm-count"
            className="text-xs font-semibold text-slate-700 dark:text-slate-300"
          >
            Nombre de questions (max {MAX_AI_QCM_COUNT})
          </label>
          <span className="text-xs font-bold text-rose-700 dark:text-rose-400 tabular-nums">
            {count} Q
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {COUNT_PRESETS.map((n) => (
            <button
              key={n}
              type="button"
              disabled={generating}
              onClick={() => setCount(n)}
              className={`min-h-[34px] px-3 py-1 text-xs font-semibold rounded-xl border tabular-nums transition-colors cursor-pointer disabled:opacity-50 ${
                count === n
                  ? 'bg-rose-700 text-white border-rose-700'
                  : 'bg-stone-50 dark:bg-[#0b0e14] text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06]'
              }`}
            >
              {n}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 pt-1">
          <input
            id="gemini-qcm-count"
            type="range"
            min={1}
            max={MAX_AI_QCM_COUNT}
            step={1}
            value={count}
            disabled={generating}
            onChange={(e) => setCount(Math.max(1, Math.min(MAX_AI_QCM_COUNT, Number(e.target.value) || 1)))}
            className="flex-1 accent-rose-700 cursor-pointer"
          />
          <input
            type="number"
            min={1}
            max={MAX_AI_QCM_COUNT}
            value={count}
            disabled={generating}
            aria-label="Nombre exact de questions"
            onChange={(e) => {
              const val = Math.round(Number(e.target.value) || 1);
              setCount(Math.max(1, Math.min(MAX_AI_QCM_COUNT, val)));
            }}
            className="w-16 min-h-[36px] px-2 py-1 text-xs font-bold text-center tabular-nums bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
          />
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-red-200 dark:border-red-800/60 bg-red-50 dark:bg-red-950/40 px-3.5 py-2.5 flex items-start gap-2 text-xs text-red-800 dark:text-red-300">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="leading-relaxed">{errorMsg}</span>
        </div>
      )}

      {successMsg && (
        <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/40 px-3.5 py-2.5 flex items-start gap-2 text-xs font-medium text-emerald-800 dark:text-emerald-300">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{successMsg}</span>
        </div>
      )}

      <div className="pt-2 border-t border-stone-100 dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-3">
        <span className="text-[11px] text-slate-500 dark:text-slate-400">
          {generating && progressText
            ? progressText
            : 'Mode économe en quota · Gemini API directe'}
        </span>

        <button
          type="button"
          disabled={generating}
          onClick={() => void handleGenerate()}
          className="min-h-[42px] inline-flex items-center justify-center gap-2 px-5 py-2 text-xs sm:text-sm font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-60 rounded-xl shadow-xs transition-colors cursor-pointer"
        >
          {generating ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Génération en cours...</span>
            </>
          ) : (
            <>
              <Sparkles className="w-4 h-4" />
              <span>Générer avec Gemini ({count} Q)</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
};
