import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  GitBranch,
  ListChecks,
  Maximize2,
  RotateCcw,
  Target,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type { ThemeMode } from '../lib/theme';
import type { StoredZipLesson, ZipSchemaItem } from '../types/zipLesson';
import { ZipPdfReader } from './ZipPdfReader';
import { ZipQuizView } from './ZipQuizView';

interface ZipLessonViewerProps {
  lesson: StoredZipLesson;
  initialMode?: 'lesson' | 'schemas' | 'quiz';
  backLabel?: string;
  roomId?: string;
  user?: User | null;
  userId?: string;
  userDisplayName?: string;
  themeMode?: ThemeMode;
  isDark?: boolean;
  onChangeThemeMode?: (next: ThemeMode) => void;
  onBack: () => void;
  onOpenQcm?: () => void;
  onRetryDownloadPdf?: () => void;
  onZipLessonUpdated?: (updated: StoredZipLesson) => void;
}

interface ResolvedSchema extends ZipSchemaItem {
  blobUrl: string;
}

interface ZoomableSvgCanvasProps {
  schema: ResolvedSchema;
  onOpenFullscreen?: () => void;
}

const ZoomableSvgCanvas: React.FC<ZoomableSvgCanvasProps> = ({ schema, onOpenFullscreen }) => {
  const [zoom, setZoom] = useState<number>(1);
  const canvasBoxRef = useRef<HTMLDivElement | null>(null);
  const pinchStartDistRef = useRef<number | null>(null);
  const pinchStartZoomRef = useRef<number>(1);
  const lastTapRef = useRef<number>(0);

  useEffect(() => {
    setZoom(1);
  }, [schema.path]);

  const clampZoom = (val: number) => Math.min(4, Math.max(1, Math.round(val * 100) / 100));

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchStartDistRef.current = Math.hypot(dx, dy);
      pinchStartZoomRef.current = zoom;
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTapRef.current < 280) {
        setZoom((z) => (z > 1.1 ? 1 : 2));
        lastTapRef.current = 0;
      } else {
        lastTapRef.current = now;
      }
    }
  };

  useEffect(() => {
    const el = canvasBoxRef.current;
    if (!el) return;
    const onNativeTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchStartDistRef.current) {
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        const ratio = dist / pinchStartDistRef.current;
        setZoom(clampZoom(pinchStartZoomRef.current * ratio));
      }
    };
    el.addEventListener('touchmove', onNativeTouchMove, { passive: false });
    return () => el.removeEventListener('touchmove', onNativeTouchMove);
  }, []);

  const handleTouchEnd = () => {
    pinchStartDistRef.current = null;
  };

  return (
    <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl overflow-hidden shadow-[0_2px_10px_-4px_rgba(15,23,42,0.06)]">
      {/* Toolbar */}
      <div className="px-4 py-2.5 border-b border-stone-200/80 dark:border-white/[0.08] bg-stone-50/75 dark:bg-[#0e131d] flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate block">
            {schema.name}
          </span>
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            Pincez ou double-touchez pour zoomer
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div className="inline-flex items-center bg-white dark:bg-[#161d2b] border border-stone-200 dark:border-white/[0.1] rounded-xl overflow-hidden">
            <button
              type="button"
              onClick={() => setZoom((z) => clampZoom(z - 0.35))}
              disabled={zoom <= 1}
              aria-label="Dézoomer le schéma"
              className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center px-2 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white disabled:opacity-40 cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              className="min-h-[38px] px-2 text-[11px] font-semibold text-slate-700 dark:text-slate-200 tabular-nums cursor-pointer"
              title="Réinitialiser le zoom"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => clampZoom(z + 0.35))}
              disabled={zoom >= 4}
              aria-label="Zoomer le schéma"
              className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center px-2 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white disabled:opacity-40 cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          {zoom > 1 && (
            <button
              type="button"
              onClick={() => setZoom(1)}
              aria-label="Réinitialiser la taille"
              className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161d2b] border border-stone-200 dark:border-white/[0.1] rounded-xl cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          )}

          {onOpenFullscreen && (
            <button
              type="button"
              onClick={onOpenFullscreen}
              aria-label={`Afficher ${schema.name} en plein écran`}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161d2b] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.08] rounded-xl transition-colors cursor-pointer"
            >
              <Maximize2 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Plein écran</span>
            </button>
          )}
        </div>
      </div>

      {/* Interactive Pan & Pinch-Zoom SVG Container */}
      <div
        ref={canvasBoxRef}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        className="bg-stone-100/75 dark:bg-[#0b0e14] overflow-auto p-2.5 sm:p-5 min-h-[320px] max-h-[75dvh] touch-pan-x touch-pan-y flex items-center justify-center"
      >
        <div
          style={{
            width: `${Math.round(zoom * 100)}%`,
            minWidth: zoom > 1 ? `${Math.round(zoom * 100)}%` : '100%',
            transition: pinchStartDistRef.current ? 'none' : 'width 150ms ease-out',
          }}
          className="bg-white rounded-xl ring-1 ring-stone-200/85 dark:ring-white/15 p-2 sm:p-4 shadow-xs flex items-center justify-center"
        >
          <img
            src={schema.blobUrl}
            alt={schema.name}
            draggable={false}
            className="w-full h-auto max-h-[66dvh] object-contain select-none"
            style={zoom > 1 ? { maxHeight: 'none' } : undefined}
          />
        </div>
      </div>
    </div>
  );
};

export const ZipLessonViewer: React.FC<ZipLessonViewerProps> = ({
  lesson,
  initialMode = 'lesson',
  backLabel = 'Modules',
  roomId = '',
  user = null,
  userId = '',
  userDisplayName = '',
  onBack,
  onOpenQcm,
  onRetryDownloadPdf,
  onZipLessonUpdated,
}) => {
  const [mode, setMode] = useState<'lesson' | 'schemas' | 'quiz'>(initialMode);
  const [activeSchemaIdx, setActiveSchemaIdx] = useState<number>(0);
  const [fullscreenSchema, setFullscreenSchema] = useState<ResolvedSchema | null>(null);
  const [modalZoom, setModalZoom] = useState<number>(1);
  const modalBoxRef = useRef<HTMLDivElement | null>(null);
  const modalPinchStartRef = useRef<number | null>(null);
  const modalPinchZoomRef = useRef<number>(1);

  useEffect(() => {
    setMode(initialMode);
    setActiveSchemaIdx(0);
    setFullscreenSchema(null);
  }, [lesson.id, initialMode]);

  useEffect(() => {
    const el = modalBoxRef.current;
    if (!el || !fullscreenSchema) return;
    const onNativeModalTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && modalPinchStartRef.current) {
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        const next = modalPinchZoomRef.current * (dist / modalPinchStartRef.current);
        setModalZoom(Math.min(4, Math.max(1, Math.round(next * 100) / 100)));
      }
    };
    el.addEventListener('touchmove', onNativeModalTouchMove, { passive: false });
    return () => el.removeEventListener('touchmove', onNativeModalTouchMove);
  }, [fullscreenSchema]);

  const schemaItems: ResolvedSchema[] = useMemo(() => {
    return lesson.schemas.map((s) => {
      const blob = new Blob([s.svgContent], { type: 'image/svg+xml;charset=utf-8' });
      return {
        ...s,
        blobUrl: URL.createObjectURL(blob),
      };
    });
  }, [lesson.schemas]);

  useEffect(() => {
    return () => {
      for (const item of schemaItems) {
        URL.revokeObjectURL(item.blobUrl);
      }
    };
  }, [schemaItems]);

  useEffect(() => {
    if (!fullscreenSchema) return;
    setModalZoom(1);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreenSchema(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreenSchema]);

  const currentSchema = schemaItems[activeSchemaIdx] || schemaItems[0] || null;

  const triggerOpenQcm = () => {
    if (onOpenQcm) {
      onOpenQcm();
    } else {
      setMode('quiz');
    }
  };

  return (
    <div className="space-y-4 animate-settle">
      {/* Clean 1-line Lesson Header matching old lessons */}
      <div className="no-print flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="group min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] active:scale-[0.97] rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all shrink-0 cursor-pointer"
          >
            <ArrowLeft
              className="w-3.5 h-3.5 transition-transform duration-200 group-hover:-translate-x-0.5"
              strokeWidth={1.85}
            />
            <span className="max-w-[125px] sm:max-w-[220px] truncate">
              {backLabel}
            </span>
          </button>

          <h1 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
            {lesson.titre}
          </h1>
        </div>
      </div>

      {/* Unified Mode Switcher matching old lessons: Cahier | Schéma | QCM */}
      <div className="no-print overflow-x-auto no-scrollbar pb-0.5">
        <div
          role="tablist"
          aria-label="Modes d'étude du cours"
          className="inline-flex items-center gap-1 p-1 bg-stone-200/70 dark:bg-white/[0.06] border border-stone-200/85 dark:border-white/[0.08] rounded-xl"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'lesson'}
            onClick={() => setMode('lesson')}
            className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all duration-200 active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer ${
              mode === 'lesson'
                ? 'bg-white dark:bg-[#1a2232] text-slate-950 dark:text-white shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <BookOpen
              className={`w-3.5 h-3.5 ${
                mode === 'lesson' ? 'text-rose-700 dark:text-rose-400 animate-icon-pop' : ''
              }`}
              strokeWidth={mode === 'lesson' ? 2.1 : 1.75}
            />
            <span>Cahier</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={mode === 'schemas'}
            onClick={() => setMode('schemas')}
            className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all duration-200 active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer ${
              mode === 'schemas'
                ? 'bg-white dark:bg-[#1a2232] text-slate-950 dark:text-white shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <GitBranch
              className={`w-3.5 h-3.5 ${
                mode === 'schemas' ? 'text-rose-700 dark:text-rose-400 animate-icon-pop' : ''
              }`}
              strokeWidth={mode === 'schemas' ? 2.1 : 1.75}
            />
            <span>Schéma</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={mode === 'quiz'}
            onClick={triggerOpenQcm}
            className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all duration-200 active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer ${
              mode === 'quiz'
                ? 'bg-white dark:bg-[#1a2232] text-slate-950 dark:text-white shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                : 'text-slate-600 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400'
            }`}
          >
            <ListChecks
              className={`w-3.5 h-3.5 ${
                mode === 'quiz' ? 'text-rose-700 dark:text-rose-400 animate-icon-pop' : ''
              }`}
              strokeWidth={mode === 'quiz' ? 2.1 : 1.75}
            />
            <span>QCM</span>
          </button>
        </div>
      </div>

      {/* Mode 1: Cahier PDF ONLY (schemas never mixed into lesson view) */}
      {mode === 'lesson' && (
        <div className="space-y-4">
          <ZipPdfReader
            pdfData={lesson.pdfData}
            fileName={lesson.lessonFileName}
            isDownloadingPdf={Boolean(lesson.isDownloadingPdf)}
            onRetryDownload={onRetryDownloadPdf}
            onOpenSchemas={schemaItems.length > 0 ? () => setMode('schemas') : undefined}
            onOpenQcm={triggerOpenQcm}
          />

          <div className="no-print max-w-[794px] mx-auto bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
            <div className="flex items-start gap-3 min-w-0">
              <span className="w-9 h-9 rounded-xl bg-rose-700/10 dark:bg-rose-400/15 text-rose-700 dark:text-rose-400 flex items-center justify-center shrink-0">
                <Target className="w-4 h-4" strokeWidth={1.9} />
              </span>
              <div className="space-y-0.5 min-w-0">
                <div className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display">
                  {lesson.questions.length > 0
                    ? 'Cours terminé ? Testez-vous en QCM'
                    : 'Créer des QCM pour ce cours'}
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {lesson.questions.length > 0
                    ? `Accédez aux QCM disponibles (${lesson.questions.length} questions) ou générez-en de nouveaux avec Gemini.`
                    : 'Générez jusqu’à 50 questions (QCS, Vrai / Faux, Cas pratique) directement depuis ce cours.'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={triggerOpenQcm}
              className="min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 active:scale-[0.98] rounded-xl transition-all whitespace-nowrap cursor-pointer shrink-0"
            >
              {lesson.questions.length > 0 ? 'Lancer un QCM' : 'Générer QCM'}
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Mode 2: Dedicated SVG Schemas View (alone, large, with touch zoom) */}
      {mode === 'schemas' && (
        <section aria-label="Schémas SVG de la leçon" className="space-y-4">
          {schemaItems.length === 0 ? (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-10 text-center space-y-3">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 flex items-center justify-center text-rose-700 dark:text-rose-400">
                <GitBranch className="w-5 h-5" />
              </div>
              <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Aucun schéma dans cette leçon
              </p>
              <button
                type="button"
                onClick={() => setMode('lesson')}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 dark:bg-white dark:text-slate-900 rounded-xl cursor-pointer"
              >
                <BookOpen className="w-3.5 h-3.5" />
                <span>Retour au Cahier</span>
              </button>
            </div>
          ) : (
            <>
              {schemaItems.length > 1 && (
                <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
                  {schemaItems.map((s, idx) => {
                    const active = idx === activeSchemaIdx;
                    return (
                      <button
                        key={s.path}
                        type="button"
                        onClick={() => setActiveSchemaIdx(idx)}
                        className={`min-h-[38px] px-3.5 py-1.5 text-xs font-semibold rounded-xl border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          active
                            ? 'bg-rose-700 text-white border-rose-700'
                            : 'bg-white dark:bg-[#121722] text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.06]'
                        }`}
                      >
                        Schéma {idx + 1} · {s.name}
                      </button>
                    );
                  })}
                </div>
              )}

              {currentSchema && (
                <ZoomableSvgCanvas
                  schema={currentSchema}
                  onOpenFullscreen={() => setFullscreenSchema(currentSchema)}
                />
              )}
            </>
          )}
        </section>
      )}

      {/* Mode 3: Direct QCM Studio View when opened standalone without room */}
      {mode === 'quiz' && (
        <ZipQuizView
          zipId={lesson.id}
          zipLesson={lesson}
          user={user}
          roomId={roomId || lesson.roomId || ''}
          userId={userId}
          userDisplayName={userDisplayName}
          lessonTitle={lesson.titre}
          matiere={lesson.matiere}
          questions={lesson.questions}
          onZipLessonUpdated={onZipLessonUpdated}
        />
      )}

      {/* Fullscreen Pinch-Zoom Lightbox for SVG Schemas */}
      {fullscreenSchema && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={fullscreenSchema.name}
          onClick={() => setFullscreenSchema(null)}
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs p-2 sm:p-5 flex items-center justify-center"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-6xl h-[92dvh] bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] rounded-2xl overflow-hidden flex flex-col shadow-2xl"
          >
            <div className="px-4 py-3 border-b border-stone-200 dark:border-white/[0.08] flex items-center justify-between gap-3 bg-stone-50 dark:bg-[#0e131d]">
              <span className="text-xs sm:text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                {fullscreenSchema.name}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <div className="inline-flex items-center bg-white dark:bg-[#161d2b] border border-stone-200 dark:border-white/[0.1] rounded-xl overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setModalZoom((z) => Math.max(1, +(z - 0.5).toFixed(2)))}
                    aria-label="Dézoomer"
                    className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                  >
                    <ZoomOut className="w-4 h-4" />
                  </button>
                  <span className="px-2 text-xs font-semibold text-slate-700 dark:text-slate-200 tabular-nums">
                    {Math.round(modalZoom * 100)}%
                  </span>
                  <button
                    type="button"
                    onClick={() => setModalZoom((z) => Math.min(4, +(z + 0.5).toFixed(2)))}
                    aria-label="Zoomer"
                    className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                  >
                    <ZoomIn className="w-4 h-4" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setFullscreenSchema(null)}
                  aria-label="Fermer l’aperçu"
                  className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-stone-200/70 dark:hover:bg-white/[0.08] rounded-xl cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div
              ref={modalBoxRef}
              onTouchStart={(e) => {
                if (e.touches.length === 2) {
                  const dx = e.touches[0].clientX - e.touches[1].clientX;
                  const dy = e.touches[0].clientY - e.touches[1].clientY;
                  modalPinchStartRef.current = Math.hypot(dx, dy);
                  modalPinchZoomRef.current = modalZoom;
                }
              }}
              onTouchEnd={() => {
                modalPinchStartRef.current = null;
              }}
              className="p-4 sm:p-6 overflow-auto flex-1 flex items-center justify-center bg-white touch-pan-x touch-pan-y"
            >
              <div
                style={{
                  width: `${Math.round(modalZoom * 100)}%`,
                  minWidth: modalZoom > 1 ? `${Math.round(modalZoom * 100)}%` : '100%',
                }}
                className="flex items-center justify-center"
              >
                <img
                  src={fullscreenSchema.blobUrl}
                  alt={fullscreenSchema.name}
                  draggable={false}
                  className="w-full h-auto max-h-[82dvh] object-contain select-none"
                  style={modalZoom > 1 ? { maxHeight: 'none' } : undefined}
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
