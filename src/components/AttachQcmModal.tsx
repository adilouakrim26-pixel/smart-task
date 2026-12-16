import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  FileCode,
  FileText,
  FolderOpen,
  HelpCircle,
  ListPlus,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import { commitOfflineSafe, db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  parseAndValidateQuestions,
  zipQuestionsToQcmQuestions,
} from '../lib/zipLessonImporter';
import { updateZipLessonQuestionsInRoom } from '../lib/zipRoomSync';
import { saveZipLesson } from '../lib/zipLessonsStore';
import { splitModuleTitle } from '../constants/moduleCovers';
import type {
  LessonDocument,
  ModuleItem,
  QcmDifficulty,
  QcmFormat,
  QcmQuestion,
} from '../types/cahier';
import type { StoredZipLesson, ZipQuestion, ZipQuestionDifficulty } from '../types/zipLesson';

interface AttachQcmModalProps {
  isOpen: boolean;
  onClose: () => void;
  roomId: string;
  user: User;
  lessons: LessonDocument[];
  zipLessons?: StoredZipLesson[];
  modules: ModuleItem[];
  preselectedCourseKey?: string; // "lesson:id" or "zip:id"
  onZipLessonUpdated?: (updated: StoredZipLesson) => void;
  onSuccessNotice?: (message: string) => void;
}

type InputMode = 'file' | 'paste' | 'manual';

interface ManualQuestionDraft {
  prompt: string;
  options: string[];
  correctIndex: number;
  difficulty: ZipQuestionDifficulty;
  explanation: string;
}

const DEFAULT_MANUAL_QUESTION: ManualQuestionDraft = {
  prompt: '',
  options: ['', '', '', ''],
  correctIndex: 0,
  difficulty: 'moyen',
  explanation: '',
};

const EXAMPLE_JSON_PREVIEW = `[
  {
    "q": "Quelle est l'artère coronaire principale vascularisant la paroi antérieure ?",
    "options": [
      "Artère interventriculaire antérieure (IVA)",
      "Artère circonflexe",
      "Artère coronaire droite",
      "Artère marginale"
    ],
    "correct": 0,
    "difficulty": "moyen",
    "explication": "L'IVA est la branche principale vascularisant les 2/3 antérieurs du septum et la paroi antérieure."
  }
]`;

export const AttachQcmModal: React.FC<AttachQcmModalProps> = ({
  isOpen,
  onClose,
  roomId,
  user,
  lessons,
  zipLessons = [],
  modules,
  preselectedCourseKey = '',
  onZipLessonUpdated,
  onSuccessNotice,
}) => {
  // Course selection
  const [selectedCourseKey, setSelectedCourseKey] = useState<string>(preselectedCourseKey);

  // Input source mode
  const [mode, setMode] = useState<InputMode>('file');

  // File upload state
  const [pickedFile, setPickedFile] = useState<File | null>(null);
  const [fileParsing, setFileParsing] = useState(false);

  // Paste JSON state
  const [pastedJson, setPastedJson] = useState('');
  const [showExample, setShowExample] = useState(false);

  // Manual question builder state
  const [manualQuestions, setManualQuestions] = useState<ZipQuestion[]>([]);
  const [currentManual, setCurrentManual] = useState<ManualQuestionDraft>(DEFAULT_MANUAL_QUESTION);

  // Parsed questions buffer
  const [parsedQuestions, setParsedQuestions] = useState<ZipQuestion[]>([]);
  const [parseError, setParseError] = useState<string | null>(null);

  // Customization
  const [customTitle, setCustomTitle] = useState('');
  const [zipMergeMode, setZipMergeMode] = useState<'append' | 'replace'>('append');

  // Saving state
  const [saving, setSaving] = useState(false);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Available course options
  const courseOptions = useMemo(() => {
    const list: Array<{
      key: string;
      kind: 'lesson' | 'zip';
      title: string;
      subject: string;
      qcmCount: number;
      moduleId?: string;
    }> = [];

    for (const l of lessons) {
      list.push({
        key: `lesson:${l.id}`,
        kind: 'lesson',
        title: l.title,
        subject: l.subject || 'Cours',
        qcmCount: 0, // will be enriched
        moduleId: l.moduleId,
      });
    }

    for (const z of zipLessons) {
      list.push({
        key: `zip:${z.id}`,
        kind: 'zip',
        title: z.titre,
        subject: z.matiere || 'ZIP',
        qcmCount: z.questions.length,
        moduleId: z.moduleId,
      });
    }

    return list;
  }, [lessons, zipLessons]);

  // Set initial selected course
  useEffect(() => {
    if (preselectedCourseKey) {
      setSelectedCourseKey(preselectedCourseKey);
    } else if (
      (!selectedCourseKey || !courseOptions.some((c) => c.key === selectedCourseKey)) &&
      courseOptions.length > 0
    ) {
      setSelectedCourseKey(courseOptions[0].key);
    }
  }, [preselectedCourseKey, courseOptions, selectedCourseKey]);

  // Reset modal state on open
  useEffect(() => {
    if (isOpen) {
      setParseError(null);
      setSaveSuccessMsg(null);
      setSaving(false);
      setPickedFile(null);
      setPastedJson('');
      setParsedQuestions([]);
      setManualQuestions([]);
      setCurrentManual(DEFAULT_MANUAL_QUESTION);
      setCustomTitle('');
      if (preselectedCourseKey) {
        setSelectedCourseKey(preselectedCourseKey);
      } else if (courseOptions.length > 0) {
        setSelectedCourseKey((prev) =>
          prev && courseOptions.some((c) => c.key === prev) ? prev : courseOptions[0].key
        );
      }
    }
  }, [isOpen, preselectedCourseKey]);

  // Close on ESC
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, saving, onClose]);

  // Auto-fill suggested title when course changes
  const targetCourse = useMemo(() => {
    if (selectedCourseKey.startsWith('lesson:')) {
      const id = selectedCourseKey.slice(7);
      const l = lessons.find((item) => item.id === id);
      return l ? { kind: 'lesson' as const, lesson: l, title: l.title } : null;
    }
    if (selectedCourseKey.startsWith('zip:')) {
      const id = selectedCourseKey.slice(4);
      const z = zipLessons.find((item) => item.id === id);
      return z ? { kind: 'zip' as const, zip: z, title: z.titre } : null;
    }
    return null;
  }, [selectedCourseKey, lessons, zipLessons]);

  useEffect(() => {
    if (targetCourse && !customTitle) {
      setCustomTitle(`Exercices QCM — ${targetCourse.title}`);
    }
  }, [targetCourse]);

  // Handle parsing from pasted JSON
  useEffect(() => {
    if (mode !== 'paste') return;
    const trimmed = pastedJson.trim();
    if (!trimmed) {
      setParsedQuestions([]);
      setParseError(null);
      return;
    }
    try {
      const parsed = parseAndValidateQuestions(trimmed, 'texte collé');
      setParsedQuestions(parsed);
      setParseError(null);
    } catch (err) {
      setParsedQuestions([]);
      setParseError(err instanceof Error ? err.message : 'JSON invalide');
    }
  }, [pastedJson, mode]);

  // Handle file selection (.json or .zip)
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPickedFile(file);
    setFileParsing(true);
    setParseError(null);

    try {
      const fileNameLower = file.name.toLowerCase();
      if (fileNameLower.endsWith('.json')) {
        const text = await file.text();
        const parsed = parseAndValidateQuestions(text, file.name);
        setParsedQuestions(parsed);
      } else if (fileNameLower.endsWith('.zip')) {
        // Extract questions.json from ZIP
        const [{ default: JSZipRuntime }, buffer] = await Promise.all([
          import('jszip'),
          file.arrayBuffer(),
        ]);
        const zip = await JSZipRuntime.loadAsync(buffer);
        let qFileEntry = zip.file('questions.json');
        if (!qFileEntry) {
          // Look for any file ending in questions.json
          for (const [key, obj] of Object.entries(zip.files)) {
            if (!obj.dir && key.toLowerCase().endsWith('questions.json')) {
              qFileEntry = obj;
              break;
            }
          }
        }
        if (!qFileEntry) {
          throw new Error('Fichier manquant dans le ZIP : « questions.json » est introuvable.');
        }
        const text = await qFileEntry.async('string');
        const parsed = parseAndValidateQuestions(text, 'questions.json (dans ZIP)');
        setParsedQuestions(parsed);
      } else {
        throw new Error('Veuillez sélectionner un fichier au format .json ou .zip.');
      }
    } catch (err) {
      setParsedQuestions([]);
      setParseError(err instanceof Error ? err.message : 'Impossible de lire le fichier.');
    } finally {
      setFileParsing(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  // Manual Question Builders
  const handleAddManualQuestion = () => {
    const prompt = currentManual.prompt.trim();
    if (!prompt) {
      setParseError('Le texte de la question est obligatoire.');
      return;
    }
    const cleanOptions = currentManual.options.map((o) => o.trim()).filter(Boolean);
    if (cleanOptions.length < 2) {
      setParseError('Au moins 2 options de réponse sont nécessaires.');
      return;
    }
    const correct = Math.min(Math.max(0, currentManual.correctIndex), cleanOptions.length - 1);

    const newQ: ZipQuestion = {
      q: prompt,
      options: cleanOptions,
      correct,
      difficulty: currentManual.difficulty,
      explication: currentManual.explanation.trim(),
    };

    const nextList = [...manualQuestions, newQ];
    setManualQuestions(nextList);
    setParsedQuestions(nextList);
    setParseError(null);

    // Reset current form for next question
    setCurrentManual({
      prompt: '',
      options: ['', '', '', ''],
      correctIndex: 0,
      difficulty: currentManual.difficulty,
      explanation: '',
    });
  };

  const handleRemoveManualQuestion = (idx: number) => {
    const nextList = manualQuestions.filter((_, i) => i !== idx);
    setManualQuestions(nextList);
    setParsedQuestions(nextList);
  };

  // Pending manual draft if the user typed a question without clicking "Ajouter cette question à la série"
  const pendingManualQuestion = useMemo<ZipQuestion | null>(() => {
    const prompt = currentManual.prompt.trim();
    const cleanOptions = currentManual.options.map((o) => o.trim()).filter(Boolean);
    if (!prompt || cleanOptions.length < 2) return null;
    const correct = Math.min(Math.max(0, currentManual.correctIndex), cleanOptions.length - 1);
    return {
      q: prompt,
      options: cleanOptions,
      correct,
      difficulty: currentManual.difficulty,
      explication: currentManual.explanation.trim(),
    };
  }, [currentManual]);

  // Effective questions to save
  const effectiveQuestions = useMemo(() => {
    if (mode !== 'manual') return parsedQuestions;
    return pendingManualQuestion ? [...manualQuestions, pendingManualQuestion] : manualQuestions;
  }, [mode, manualQuestions, pendingManualQuestion, parsedQuestions]);

  // Breakdown counts
  const breakdown = useMemo(() => {
    const easy = effectiveQuestions.filter((q) => q.difficulty === 'facile').length;
    const med = effectiveQuestions.filter((q) => q.difficulty === 'moyen').length;
    const hard = effectiveQuestions.filter((q) => q.difficulty === 'difficile').length;
    return { total: effectiveQuestions.length, easy, med, hard };
  }, [effectiveQuestions]);

  // Save to target course (LessonDocument or StoredZipLesson)
  const handleSaveToCourse = async () => {
    if (!targetCourse) {
      setParseError('Veuillez choisir un cours de destination.');
      return;
    }
    if (effectiveQuestions.length === 0) {
      setParseError('Veuillez fournir au moins une question valide.');
      return;
    }

    setSaving(true);
    setParseError(null);

    try {
      const creatorName = (user.displayName || 'Étudiant').trim().slice(0, 120) || 'Étudiant';
      const cleanTitle = (customTitle.trim() || `Exercices — ${targetCourse.title}`).slice(0, 200);

      if (targetCourse.kind === 'lesson') {
        const lesson = targetCourse.lesson;
        // Batch questions into groups of max 30 to comply with firestore.rules
        const BATCH_SIZE = 30;
        const totalBatches = Math.ceil(effectiveQuestions.length / BATCH_SIZE);

        for (let b = 0; b < totalBatches; b++) {
          const slice = effectiveQuestions.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE);
          const qcmQuestions = zipQuestionsToQcmQuestions(slice) as QcmQuestion[];

          // Determine predominant difficulty or default to 'moyen'
          const easyC = slice.filter((q) => q.difficulty === 'facile').length;
          const medC = slice.filter((q) => q.difficulty === 'moyen').length;
          const hardC = slice.filter((q) => q.difficulty === 'difficile').length;
          const diff: QcmDifficulty =
            hardC > medC && hardC > easyC
              ? 'difficile'
              : easyC > medC && easyC > hardC
              ? 'facile'
              : 'moyen';

          const batchTitle =
            totalBatches > 1
              ? `${cleanTitle} (Partie ${b + 1}/${totalBatches})`
              : cleanTitle;

          const qcmId = `qcm_bank_${Date.now()}_${b}_${Math.random().toString(36).slice(2, 6)}`;
          const payload = {
            roomId,
            lessonId: lesson.id,
            lessonTitle: lesson.title.slice(0, 200),
            createdBy: user.uid,
            creatorName,
            title: batchTitle,
            count: qcmQuestions.length,
            format: 'single_choice' as QcmFormat,
            difficulty: diff,
            questions: qcmQuestions,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };

          await commitOfflineSafe(setDoc(doc(db, 'rooms', roomId, 'qcms', qcmId), payload));
        }

        const msg = `${effectiveQuestions.length} question${
          effectiveQuestions.length > 1 ? 's' : ''
        } enregistrée${effectiveQuestions.length > 1 ? 's' : ''} avec succès pour « ${lesson.title} ».`;
        setSaveSuccessMsg(msg);
        onSuccessNotice?.(msg);
        window.setTimeout(() => {
          onClose();
        }, 900);
      } else if (targetCourse.kind === 'zip') {
        const zip = targetCourse.zip;
        const mergedQuestions =
          zipMergeMode === 'append' && zip.questions.length > 0
            ? [...zip.questions, ...effectiveQuestions].slice(0, 300)
            : effectiveQuestions.slice(0, 300);

        const updatedZip: StoredZipLesson = {
          ...zip,
          questions: mergedQuestions,
          updatedAt: Date.now(),
        };

        // Save locally to IndexedDB immediately
        await saveZipLesson(updatedZip);

        // Sync to room if roomId exists
        if (roomId && (!zip.roomId || zip.roomId === roomId)) {
          const synced = await updateZipLessonQuestionsInRoom(
            roomId,
            user,
            updatedZip,
            mergedQuestions
          );
          await saveZipLesson(synced);
          onZipLessonUpdated?.(synced);
        } else {
          onZipLessonUpdated?.(updatedZip);
        }

        const msg = `${effectiveQuestions.length} question${
          effectiveQuestions.length > 1 ? 's' : ''
        } ajoutée${effectiveQuestions.length > 1 ? 's' : ''} à « ${zip.titre} » (Total : ${mergedQuestions.length} questions).`;
        setSaveSuccessMsg(msg);
        onSuccessNotice?.(msg);
        window.setTimeout(() => {
          onClose();
        }, 900);
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Erreur lors de l’enregistrement du QCM.';
      setParseError(msg);
      const lower = msg.toLowerCase();
      if (lower.includes('permission') || lower.includes('insufficient')) {
        handleFirestoreError(err, OperationType.WRITE, `rooms/${roomId}/qcms`);
      }
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="attach-qcm-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-xs animate-fade-in"
    >
      <div className="relative w-full max-w-2xl max-h-[90vh] bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-scale-in">
        {/* Header */}
        <header className="px-5 py-4 border-b border-stone-100 dark:border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200/80 dark:border-rose-900/50 flex items-center justify-center text-rose-700 dark:text-rose-400 shrink-0">
              <ListPlus className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2
                id="attach-qcm-modal-title"
                className="text-base sm:text-lg font-bold text-slate-900 dark:text-slate-100 font-display truncate"
              >
                Ajouter un QCM à un cours existant
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                Idéal pour enrichir les anciens cours avec des séries d’exercices permanents
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Fermer la fenêtre"
            className="w-8 h-8 inline-flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.08] rounded-xl transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {/* Scrollable Content */}
        <div className="p-5 space-y-5 overflow-y-auto min-h-0 flex-1">
          {/* Target Course Selector */}
          <div className="space-y-1.5">
            <label
              htmlFor="target-course-select"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
            >
              1. Choisir le cours de destination
            </label>
            {courseOptions.length > 0 ? (
              <select
                id="target-course-select"
                value={selectedCourseKey}
                onChange={(e) => {
                  setSelectedCourseKey(e.target.value);
                  setCustomTitle('');
                }}
                className="w-full min-h-[44px] px-3.5 py-2 text-xs sm:text-sm font-medium bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
              >
                {courseOptions.map((c) => {
                  const mod = modules.find((m) => m.id === c.moduleId);
                  const modTitle = mod ? splitModuleTitle(mod.name).title : c.subject;
                  return (
                    <option key={c.key} value={c.key}>
                      {modTitle} — {c.title} {c.kind === 'zip' ? `(${c.qcmCount} Q existantes)` : ''}
                    </option>
                  );
                })}
              </select>
            ) : (
              <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-xl text-xs text-amber-800 dark:text-amber-300">
                Aucun cours disponible dans ce salon. Importez d’abord un cours ZIP ou créez une fiche de cours.
              </div>
            )}
          </div>

          {/* Merge option for ZIP lessons */}
          {targetCourse?.kind === 'zip' && targetCourse.zip.questions.length > 0 && (
            <div className="p-3 bg-stone-50 dark:bg-[#0b0e14] border border-stone-200/80 dark:border-white/[0.08] rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
              <span className="font-medium text-slate-700 dark:text-slate-300">
                Ce cours contient déjà{' '}
                <strong className="text-slate-900 dark:text-slate-100 tabular-nums">
                  {targetCourse.zip.questions.length} questions
                </strong>
                .
              </span>
              <div className="inline-flex items-center gap-1 p-0.5 bg-white dark:bg-[#161c2a] rounded-lg border border-stone-200/90 dark:border-white/[0.08]">
                <button
                  type="button"
                  onClick={() => setZipMergeMode('append')}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors ${
                    zipMergeMode === 'append'
                      ? 'bg-rose-700 text-white'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                  }`}
                >
                  Ajouter aux existantes
                </button>
                <button
                  type="button"
                  onClick={() => setZipMergeMode('replace')}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors ${
                    zipMergeMode === 'replace'
                      ? 'bg-rose-700 text-white'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                  }`}
                >
                  Remplacer
                </button>
              </div>
            </div>
          )}

          {/* Input Source Segmented Control */}
          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
              2. Source des questions
            </label>
            <div className="grid grid-cols-3 gap-1.5 p-1 bg-stone-100 dark:bg-[#0b0e14] rounded-xl border border-stone-200/80 dark:border-white/[0.08]">
              <button
                type="button"
                onClick={() => setMode('file')}
                className={`min-h-[38px] inline-flex items-center justify-center gap-1.5 text-xs font-semibold rounded-lg transition-all ${
                  mode === 'file'
                    ? 'bg-white dark:bg-[#1a2232] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                }`}
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Fichier (.json / .zip)</span>
              </button>

              <button
                type="button"
                onClick={() => setMode('paste')}
                className={`min-h-[38px] inline-flex items-center justify-center gap-1.5 text-xs font-semibold rounded-lg transition-all ${
                  mode === 'paste'
                    ? 'bg-white dark:bg-[#1a2232] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                }`}
              >
                <FileCode className="w-3.5 h-3.5" />
                <span>Coller JSON</span>
              </button>

              <button
                type="button"
                onClick={() => setMode('manual')}
                className={`min-h-[38px] inline-flex items-center justify-center gap-1.5 text-xs font-semibold rounded-lg transition-all ${
                  mode === 'manual'
                    ? 'bg-white dark:bg-[#1a2232] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Créer manuellement</span>
              </button>
            </div>
          </div>

          {/* Mode 1: File Upload */}
          {mode === 'file' && (
            <div className="space-y-3">
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.zip,application/json,application/zip"
                className="hidden"
                onChange={handleFileChange}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={fileParsing}
                className="w-full min-h-[120px] p-5 border-2 border-dashed border-stone-300 dark:border-white/[0.15] hover:border-rose-500 dark:hover:border-rose-500 rounded-2xl flex flex-col items-center justify-center gap-2 bg-stone-50/60 dark:bg-white/[0.02] hover:bg-rose-50/40 dark:hover:bg-rose-950/20 transition-all cursor-pointer group"
              >
                {fileParsing ? (
                  <Loader2 className="w-6 h-6 animate-spin text-rose-700 dark:text-rose-400" />
                ) : (
                  <Upload className="w-6 h-6 text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors" />
                )}
                <div className="text-center">
                  <div className="text-xs sm:text-sm font-semibold text-slate-800 dark:text-slate-200">
                    {pickedFile ? pickedFile.name : 'Cliquez pour sélectionner un fichier .json ou .zip'}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    Accepte les fichiers questions.json ou archives ZIP d’exercices
                  </div>
                </div>
              </button>
            </div>
          )}

          {/* Mode 2: Paste JSON */}
          {mode === 'paste' && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Collez un tableau JSON de questions
                </span>
                <button
                  type="button"
                  onClick={() => setShowExample((prev) => !prev)}
                  className="text-[11px] font-semibold text-rose-700 dark:text-rose-400 hover:underline"
                >
                  {showExample ? 'Masquer format' : 'Voir format attendu'}
                </button>
              </div>

              {showExample && (
                <pre className="p-3 bg-stone-100 dark:bg-[#0b0e14] border border-stone-200/90 dark:border-white/[0.08] rounded-xl text-[11px] font-mono text-slate-700 dark:text-slate-300 overflow-x-auto whitespace-pre">
                  {EXAMPLE_JSON_PREVIEW}
                </pre>
              )}

              <textarea
                value={pastedJson}
                onChange={(e) => setPastedJson(e.target.value)}
                placeholder='[ { "q": "Votre question...", "options": ["Choix 1", "Choix 2"], "correct": 0, "difficulty": "facile" } ]'
                rows={6}
                className="w-full p-3 font-mono text-xs bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
              />
            </div>
          )}

          {/* Mode 3: Manual Builder */}
          {mode === 'manual' && (
            <div className="space-y-4 p-4 bg-stone-50 dark:bg-[#0b0e14] border border-stone-200/80 dark:border-white/[0.08] rounded-2xl">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Énoncé de la question
                </label>
                <input
                  type="text"
                  dir="auto"
                  value={currentManual.prompt}
                  onChange={(e) =>
                    setCurrentManual((prev) => ({ ...prev, prompt: e.target.value }))
                  }
                  placeholder="Ex: Quel est le signe clinique caractéristique de... ?"
                  className="w-full min-h-[40px] px-3 text-xs sm:text-sm bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                />
              </div>

              {/* Options */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-700 dark:text-slate-300">
                  <span>Options de réponse (cochez la bonne réponse)</span>
                  {currentManual.options.length < 6 && (
                    <button
                      type="button"
                      onClick={() =>
                        setCurrentManual((prev) => ({
                          ...prev,
                          options: [...prev.options, ''],
                        }))
                      }
                      className="text-rose-700 dark:text-rose-400 hover:underline inline-flex items-center gap-1"
                    >
                      <Plus className="w-3 h-3" />
                      <span>Ajouter option</span>
                    </button>
                  )}
                </div>

                <div className="space-y-2">
                  {currentManual.options.map((opt, oIdx) => {
                    const isCorrect = currentManual.correctIndex === oIdx;
                    return (
                      <div key={oIdx} className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setCurrentManual((prev) => ({ ...prev, correctIndex: oIdx }))
                          }
                          aria-label={`Marquer l'option ${oIdx + 1} comme correcte`}
                          className={`w-6 h-6 rounded-lg border flex items-center justify-center shrink-0 transition-all ${
                            isCorrect
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-white dark:bg-[#121722] border-stone-300 dark:border-white/[0.15] text-transparent hover:border-emerald-500'
                          }`}
                        >
                          <Check className="w-3.5 h-3.5" strokeWidth={2.5} />
                        </button>

                        <input
                          type="text"
                          dir="auto"
                          value={opt}
                          onChange={(e) => {
                            const next = [...currentManual.options];
                            next[oIdx] = e.target.value;
                            setCurrentManual((prev) => ({ ...prev, options: next }));
                          }}
                          placeholder={`Option ${String.fromCharCode(65 + oIdx)}...`}
                          className="flex-1 min-h-[38px] px-3 text-xs bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                        />

                        {currentManual.options.length > 2 && (
                          <button
                            type="button"
                            onClick={() => {
                              const next = currentManual.options.filter((_, i) => i !== oIdx);
                              const nextCorrect =
                                currentManual.correctIndex >= next.length
                                  ? next.length - 1
                                  : currentManual.correctIndex;
                              setCurrentManual((prev) => ({
                                ...prev,
                                options: next,
                                correctIndex: nextCorrect,
                              }));
                            }}
                            aria-label="Supprimer option"
                            className="w-7 h-7 inline-flex items-center justify-center text-slate-400 hover:text-red-600"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Difficulty & Explanation */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div className="space-y-1">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Difficulté
                  </label>
                  <select
                    value={currentManual.difficulty}
                    onChange={(e) =>
                      setCurrentManual((prev) => ({
                        ...prev,
                        difficulty: e.target.value as ZipQuestionDifficulty,
                      }))
                    }
                    className="w-full min-h-[38px] px-3 text-xs bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl"
                  >
                    <option value="facile">Facile</option>
                    <option value="moyen">Moyen</option>
                    <option value="difficile">Difficile / Examen</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Explication pédagogique (optionnel)
                  </label>
                  <input
                    type="text"
                    dir="auto"
                    value={currentManual.explanation}
                    onChange={(e) =>
                      setCurrentManual((prev) => ({ ...prev, explanation: e.target.value }))
                    }
                    placeholder="Justification en FR ou Darija..."
                    className="w-full min-h-[38px] px-3 text-xs bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl"
                  />
                </div>
              </div>

              <button
                type="button"
                onClick={handleAddManualQuestion}
                className="w-full min-h-[38px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 hover:bg-rose-100 dark:hover:bg-rose-950/70 rounded-xl transition-colors cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Ajouter cette question à la série</span>
              </button>

              {/* List of added manual questions */}
              {manualQuestions.length > 0 && (
                <div className="space-y-2 pt-2 border-t border-stone-200/80 dark:border-white/[0.08]">
                  <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 tabular-nums">
                    Questions prêtes ({manualQuestions.length}) :
                  </div>
                  <div className="space-y-1.5 max-h-40 overflow-y-auto">
                    {manualQuestions.map((q, idx) => (
                      <div
                        key={idx}
                        className="p-2.5 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-xl flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0 flex-1 truncate">
                          <span className="font-semibold text-slate-900 dark:text-slate-100 mr-1.5">
                            {idx + 1}.
                          </span>
                          <span className="text-slate-700 dark:text-slate-300">{q.q}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRemoveManualQuestion(idx)}
                          aria-label={`Supprimer question ${idx + 1}`}
                          className="w-6 h-6 inline-flex items-center justify-center text-slate-400 hover:text-red-600 shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Feedback messages */}
          {parseError && (
            <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 text-red-800 dark:text-red-300 text-xs rounded-xl flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{parseError}</span>
            </div>
          )}

          {saveSuccessMsg && (
            <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-300 text-xs rounded-xl flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{saveSuccessMsg}</span>
            </div>
          )}

          {/* Questions summary badge */}
          {breakdown.total > 0 && (
            <div className="p-3.5 bg-rose-50/70 dark:bg-rose-950/30 border border-rose-200/80 dark:border-rose-900/50 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="space-y-0.5">
                <span className="font-bold text-rose-950 dark:text-rose-200 tabular-nums">
                  {breakdown.total} question{breakdown.total > 1 ? 's' : ''} détectée
                  {breakdown.total > 1 ? 's' : ''}
                </span>
                <div className="text-[11px] text-rose-800/80 dark:text-rose-300/80 tabular-nums">
                  Facile {breakdown.easy} · Moyen {breakdown.med} · Difficile {breakdown.hard}
                </div>
              </div>

              {targetCourse?.kind === 'lesson' && breakdown.total > 30 && (
                <span className="text-[11px] font-medium text-amber-800 dark:text-amber-300 bg-amber-100 dark:bg-amber-950/60 px-2.5 py-1 rounded-lg">
                  Sera scindé en {Math.ceil(breakdown.total / 30)} parties (&le; 30 Q/doc)
                </span>
              )}
            </div>
          )}

          {/* Optional Title Customization */}
          {breakdown.total > 0 && targetCourse?.kind === 'lesson' && (
            <div className="space-y-1">
              <label
                htmlFor="qcm-title-input"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                Titre de la série QCM
              </label>
              <input
                id="qcm-title-input"
                type="text"
                dir="auto"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                maxLength={200}
                placeholder="Ex: Exercices sémiologie respiratoire..."
                className="w-full min-h-[40px] px-3.5 text-xs sm:text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
              />
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <footer className="px-5 py-4 border-t border-stone-100 dark:border-white/[0.08] flex items-center justify-between gap-3 shrink-0 bg-stone-50/50 dark:bg-[#0f141f]">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="min-h-[42px] px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-stone-200/70 dark:hover:bg-white/[0.08] rounded-xl transition-colors cursor-pointer"
          >
            Annuler
          </button>

          <button
            type="button"
            onClick={() => void handleSaveToCourse()}
            disabled={saving || breakdown.total === 0 || !targetCourse}
            className="min-h-[42px] inline-flex items-center justify-center gap-2 px-5 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl shadow-xs transition-all cursor-pointer"
          >
            {saving ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Enregistrement en cours...</span>
              </>
            ) : (
              <>
                <Check className="w-4 h-4" />
                <span>
                  Enregistrer {breakdown.total > 0 ? `(${breakdown.total} Q)` : ''}
                </span>
              </>
            )}
          </button>
        </footer>
      </div>
    </div>
  );
};
