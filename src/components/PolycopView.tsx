import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookCopy,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Image as ImageIcon,
  Printer,
  RotateCcw,
  Square,
} from 'lucide-react';
import {
  getDarijaDisplayRuns,
  splitInlineNumberedDarijaLines,
  splitInlineNumberedFrenchBlocks,
} from '../lib/formatCahier';
import { sortLessonsGroupedSmart } from '../lib/lessonSort';
import { resolveZipLessonModuleId } from '../lib/zipLessonImporter';
import type {
  InkColor,
  LessonDocument,
  ModuleItem,
  StudyRoom,
} from '../types/cahier';
import type { StoredZipLesson } from '../types/zipLesson';

interface PolycopViewProps {
  room: StudyRoom;
  modules: ModuleItem[];
  lessons: LessonDocument[];
  zipLessons?: StoredZipLesson[];
  initialModuleId?: string;
  onOpenLesson?: (moduleId: string, lessonId: string) => void;
  onOpenZipLesson?: (moduleId: string, zipId: string) => void;
}

type DensityMode = 'compact' | 'standard';
type PageBreakMode = 'flow' | 'module' | 'lesson';

const INK_CLASS: Record<InkColor, string> = {
  red: 'ink-red',
  green: 'ink-green',
  black: 'ink-black',
  purple: 'ink-purple',
  blue: 'ink-blue',
};

const DARIJA_CLASS: Record<InkColor, string> = {
  red: 'darija-red',
  green: 'darija-green',
  blue: 'darija-blue',
  black: 'darija-black',
  purple: 'darija-purple',
};

function resolveLessonModuleId(lesson: LessonDocument, modules: ModuleItem[]): string {
  if (lesson.moduleId && modules.some((m) => m.id === lesson.moduleId)) {
    return lesson.moduleId;
  }
  const bySubject = modules.find(
    (m) => m.name.trim().toLowerCase() === (lesson.subject || '').trim().toLowerCase()
  );
  return bySubject ? bySubject.id : '__other__';
}

export const PolycopView: React.FC<PolycopViewProps> = ({
  room,
  modules,
  lessons,
  zipLessons = [],
  initialModuleId,
  onOpenLesson,
  onOpenZipLesson,
}) => {
  const sheetRef = useRef<HTMLDivElement | null>(null);

  const [scope, setScope] = useState<string>(initialModuleId || 'all');
  const [moduleOrderIds, setModuleOrderIds] = useState<string[]>([]);
  const [lessonOrderIds, setLessonOrderIds] = useState<string[]>([]);
  const [excludedIds, setExcludedIds] = useState<Set<string>>(new Set());
  const [customTitle, setCustomTitle] = useState<string>('');
  const [titleEdited, setTitleEdited] = useState<boolean>(false);

  const [density, setDensity] = useState<DensityMode>('compact');
  const [pageBreakMode, setPageBreakMode] = useState<PageBreakMode>('flow');
  const [includeDarija, setIncludeDarija] = useState<boolean>(true);
  const [includeFigures, setIncludeFigures] = useState<boolean>(true);
  const [showOrganizer, setShowOrganizer] = useState<boolean>(true);

  const [exportProgress, setExportProgress] = useState<{ current: number; total: number } | null>(
    null
  );
  const [exportError, setExportError] = useState<string | null>(null);

  useEffect(() => {
    if (initialModuleId) {
      setScope(initialModuleId);
      setTitleEdited(false);
    }
  }, [initialModuleId]);

  useEffect(() => {
    setModuleOrderIds((prev) => {
      const baseIds = [...modules].sort((a, b) => a.order - b.order).map((m) => m.id);
      if (lessons.some((l) => resolveLessonModuleId(l, modules) === '__other__')) {
        baseIds.push('__other__');
      }
      if (prev.length === 0) return baseIds;
      const kept = prev.filter((id) => baseIds.includes(id));
      const added = baseIds.filter((id) => !kept.includes(id));
      return [...kept, ...added];
    });
  }, [modules, lessons]);

  useEffect(() => {
    setLessonOrderIds((prev) => {
      const smartIds = sortLessonsGroupedSmart(lessons).map((l) => l.id);
      if (prev.length === 0) return smartIds;
      const kept = prev.filter((id) => smartIds.includes(id));
      const added = smartIds.filter((id) => !kept.includes(id));
      if (added.length === 0) return kept;
      const keptInSmartOrder = smartIds.filter((id) => kept.includes(id));
      const wasInSmartOrder = kept.every((id, idx) => id === keptInSmartOrder[idx]);
      return wasInSmartOrder ? smartIds : [...kept, ...added];
    });
  }, [lessons]);

  const orderedModules = useMemo(() => {
    const map = new Map(modules.map((m) => [m.id, m]));
    return moduleOrderIds
      .map((id) => {
        if (id === '__other__') {
          return { id: '__other__', name: 'Autres cours', order: 9999 };
        }
        const m = map.get(id);
        return m ? { id: m.id, name: m.name, order: m.order } : null;
      })
      .filter((x): x is { id: string; name: string; order: number } => Boolean(x));
  }, [modules, moduleOrderIds]);

  const orderedLessons = useMemo(() => {
    const map = new Map(lessons.map((l) => [l.id, l]));
    return lessonOrderIds
      .map((id) => map.get(id))
      .filter((l): l is LessonDocument => Boolean(l));
  }, [lessons, lessonOrderIds]);

  const scopedParties = useMemo(() => {
    const targetModules =
      scope === 'all' ? orderedModules : orderedModules.filter((m) => m.id === scope);

    return targetModules
      .map((mod) => {
        const modLessons = orderedLessons.filter(
          (l) => resolveLessonModuleId(l, modules) === mod.id
        );
        return {
          module: mod,
          lessons: modLessons,
          includedLessons: modLessons.filter((l) => !excludedIds.has(l.id)),
        };
      })
      .filter((p) => p.lessons.length > 0);
  }, [scope, orderedModules, orderedLessons, modules, excludedIds]);

  const activeParties = useMemo(
    () => scopedParties.filter((p) => p.includedLessons.length > 0),
    [scopedParties]
  );

  const totalScopedCount = scopedParties.reduce((acc, p) => acc + p.lessons.length, 0);
  const totalIncludedCount = activeParties.reduce((acc, p) => acc + p.includedLessons.length, 0);

  const scopedZipGroups = useMemo(() => {
    const modList: { id: string; name: string }[] = [
      ...[...modules].sort((a, b) => a.order - b.order).map((m) => ({ id: m.id, name: m.name })),
      { id: '__other__', name: 'Autres cours' },
    ];
    const targets = scope === 'all' ? modList : modList.filter((m) => m.id === scope);
    return targets
      .map((mod) => ({
        module: mod,
        zips: zipLessons
          .filter((z) => resolveZipLessonModuleId(z, modules) === mod.id)
          .sort((a, b) => (a.importedAt || 0) - (b.importedAt || 0)),
      }))
      .filter((g) => g.zips.length > 0);
  }, [scope, modules, zipLessons]);

  const totalScopedZipsCount = scopedZipGroups.reduce((acc, g) => acc + g.zips.length, 0);

  const handleDownloadSingleZipPdf = (zip: StoredZipLesson) => {
    if (!(zip.pdfData instanceof ArrayBuffer) || zip.pdfData.byteLength === 0) return;
    const bytes = new Uint8Array(zip.pdfData).slice();
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const safeName = (zip.titre || 'lesson')
      .replace(/[^a-zA-Z0-9\u0600-\u06FF_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName || 'lesson'}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const defaultTitle = useMemo(() => {
    if (scope === 'all') {
      return `Polycopié Complet — ${room.name}`;
    }
    const mod = modules.find((m) => m.id === scope);
    return mod ? `Polycopié — ${mod.name}` : `Polycopié — ${room.name}`;
  }, [scope, room.name, modules]);

  const effectiveTitle = (titleEdited ? customTitle : defaultTitle).trim() || defaultTitle;

  const toggleLessonIncluded = (lessonId: string) => {
    setExcludedIds((prev) => {
      const next = new Set(prev);
      if (next.has(lessonId)) next.delete(lessonId);
      else next.add(lessonId);
      return next;
    });
  };

  const handleToggleAllInScope = () => {
    const scopedIds = scopedParties.flatMap((p) => p.lessons.map((l) => l.id));
    const allSelected = scopedIds.every((id) => !excludedIds.has(id));
    setExcludedIds((prev) => {
      const next = new Set(prev);
      for (const id of scopedIds) {
        if (allSelected) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const moveModule = (moduleId: string, dir: -1 | 1) => {
    setModuleOrderIds((prev) => {
      const visibleIds = scopedParties.map((p) => p.module.id);
      const visIdx = visibleIds.indexOf(moduleId);
      const targetVisIdx = visIdx + dir;
      if (visIdx < 0 || targetVisIdx < 0 || targetVisIdx >= visibleIds.length) return prev;
      const otherId = visibleIds[targetVisIdx];
      const next = [...prev];
      const a = next.indexOf(moduleId);
      const b = next.indexOf(otherId);
      if (a >= 0 && b >= 0) {
        [next[a], next[b]] = [next[b], next[a]];
      }
      return next;
    });
  };

  const moveLessonInModule = (moduleId: string, lessonId: string, dir: -1 | 1) => {
    setLessonOrderIds((prev) => {
      const modIds = orderedLessons
        .filter((l) => resolveLessonModuleId(l, modules) === moduleId)
        .map((l) => l.id);
      const idx = modIds.indexOf(lessonId);
      const targetIdx = idx + dir;
      if (idx < 0 || targetIdx < 0 || targetIdx >= modIds.length) return prev;
      const swapId = modIds[targetIdx];
      const next = [...prev];
      const a = next.indexOf(lessonId);
      const b = next.indexOf(swapId);
      if (a >= 0 && b >= 0) {
        [next[a], next[b]] = [next[b], next[a]];
      }
      return next;
    });
  };

  const handleResetOrder = () => {
    setModuleOrderIds(
      [...modules]
        .sort((a, b) => a.order - b.order)
        .map((m) => m.id)
        .concat(
          lessons.some((l) => resolveLessonModuleId(l, modules) === '__other__')
            ? ['__other__']
            : []
        )
    );
    setLessonOrderIds(sortLessonsGroupedSmart(lessons).map((l) => l.id));
    setExcludedIds(new Set());
  };

  const handleDownloadPdf = async () => {
    if (!sheetRef.current || exportProgress || totalIncludedCount === 0) return;
    setExportError(null);

    const sheetEl = sheetRef.current;
    sheetEl.classList.add('polycop-force-light');

    try {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
      await new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r()))
      );

      const blocks = Array.from(
        sheetEl.querySelectorAll<HTMLElement>('[data-polycop-block="true"]')
      );
      if (blocks.length === 0) {
        throw new Error('Aucun contenu à exporter.');
      }

      setExportProgress({ current: 0, total: blocks.length });

      const [{ domToCanvas }, { jsPDF }] = await Promise.all([
        import('modern-screenshot'),
        import('jspdf'),
      ]);

      const pdf = new jsPDF({
        orientation: 'portrait',
        unit: 'mm',
        format: 'a4',
      });

      const pageW = pdf.internal.pageSize.getWidth();
      const pageH = pdf.internal.pageSize.getHeight();
      const marginX = 8;
      const marginTop = 8;
      const marginBottom = 11;
      const contentW = pageW - marginX * 2;
      const contentH = pageH - marginTop - marginBottom;
      const maxY = marginTop + contentH;
      let cursorY = marginTop;

      for (let i = 0; i < blocks.length; i++) {
        const el = blocks[i];
        setExportProgress({ current: i + 1, total: blocks.length });

        if (el.dataset.breakBefore === 'true' && cursorY > marginTop + 2) {
          pdf.addPage();
          cursorY = marginTop;
        }

        const blockScale = Math.min(2, Math.max(1, 14000 / Math.max(1, el.offsetHeight)));
        const blockCanvas = await domToCanvas(el, {
          scale: blockScale,
          backgroundColor: '#ffffff',
        });

        if (blockCanvas.width === 0 || blockCanvas.height === 0) continue;

        const blockMmH = (blockCanvas.height / blockCanvas.width) * contentW;
        const remainingMm = maxY - cursorY;

        if (blockMmH <= remainingMm) {
          const imgData = blockCanvas.toDataURL('image/jpeg', 0.92);
          pdf.addImage(imgData, 'JPEG', marginX, cursorY, contentW, blockMmH, undefined, 'FAST');
          cursorY += blockMmH + 1.2;
        } else if (blockMmH <= contentH) {
          if (cursorY > marginTop + 1) {
            pdf.addPage();
            cursorY = marginTop;
          }
          const imgData = blockCanvas.toDataURL('image/jpeg', 0.92);
          pdf.addImage(imgData, 'JPEG', marginX, cursorY, contentW, blockMmH, undefined, 'FAST');
          cursorY += blockMmH + 1.2;
        } else {
          // Tall block taller than 1 full A4 page: slice cleanly across page boundaries
          const pxPerMm = blockCanvas.width / contentW;
          let srcY = 0;
          if (remainingMm < 24 && cursorY > marginTop + 1) {
            pdf.addPage();
            cursorY = marginTop;
          }

          while (srcY < blockCanvas.height) {
            const availMm = maxY - cursorY;
            const maxSrcH = Math.max(1, Math.floor(availMm * pxPerMm));
            const sliceH = Math.min(maxSrcH, blockCanvas.height - srcY);
            const sliceMmH = sliceH / pxPerMm;

            const sliceCanvas = document.createElement('canvas');
            sliceCanvas.width = blockCanvas.width;
            sliceCanvas.height = sliceH;
            const ctx = sliceCanvas.getContext('2d');
            if (!ctx) break;
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
            ctx.drawImage(
              blockCanvas,
              0,
              srcY,
              blockCanvas.width,
              sliceH,
              0,
              0,
              blockCanvas.width,
              sliceH
            );

            const sliceImg = sliceCanvas.toDataURL('image/jpeg', 0.92);
            pdf.addImage(sliceImg, 'JPEG', marginX, cursorY, contentW, sliceMmH, undefined, 'FAST');

            srcY += sliceH;
            cursorY += sliceMmH;

            if (srcY < blockCanvas.height) {
              pdf.addPage();
              cursorY = marginTop;
            } else {
              cursorY += 1.2;
            }
          }
        }
      }

      // Clean Latin-1 footer across every A4 page
      const totalPages = pdf.getNumberOfPages();
      const latinHeader = effectiveTitle
        .replace(/[^\x20-\xFF]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 68) || 'Mon Cahier - Polycopie';

      for (let p = 1; p <= totalPages; p++) {
        pdf.setPage(p);
        pdf.setDrawColor(226, 232, 240);
        pdf.setLineWidth(0.2);
        pdf.line(marginX, pageH - 8.5, pageW - marginX, pageH - 8.5);
        pdf.setFontSize(8);
        pdf.setTextColor(100, 116, 139);
        pdf.text(latinHeader, marginX, pageH - 4.5);
        pdf.text(`Page ${p} / ${totalPages}`, pageW - marginX, pageH - 4.5, { align: 'right' });
      }

      const safeFile = effectiveTitle
        .replace(/[^a-zA-Z0-9\u0600-\u06FF_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 56);
      pdf.save(`Polycopie_${safeFile || 'Mon_Cahier'}.pdf`);
    } catch (err) {
      setExportError(
        err instanceof Error
          ? err.message
          : 'Impossible de générer le PDF complet. Utilisez Imprimer.'
      );
    } finally {
      sheetEl.classList.remove('polycop-force-light');
      setExportProgress(null);
    }
  };

  let runningLessonNum = 0;

  return (
    <div className="space-y-5 animate-settle">
      {/* Control & Organizer Workspace (Hidden when printing) */}
      <section className="no-print bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 sm:p-6 space-y-5 shadow-xs">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-stone-100 dark:border-white/[0.06]">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 text-xs font-medium text-rose-700 dark:text-rose-400">
              <BookCopy className="w-3.5 h-3.5" />
              <span>Polycopié à imprimer</span>
            </div>
            <h1 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight">
              Rassembler vos cours en PDF
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Regroupez vos cours par module en un seul polycopié compact prêt pour l&apos;imprimerie.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => window.print()}
              disabled={totalIncludedCount === 0 || Boolean(exportProgress)}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] disabled:opacity-50 rounded-xl transition-colors whitespace-nowrap"
            >
              <Printer className="w-3.5 h-3.5" />
              Imprimer
            </button>

            <button
              type="button"
              onClick={handleDownloadPdf}
              disabled={totalIncludedCount === 0 || Boolean(exportProgress)}
              className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-55 rounded-xl transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              {exportProgress
                ? `PDF : bloc ${exportProgress.current}/${exportProgress.total}...`
                : 'Télécharger le PDF'}
            </button>
          </div>
        </div>

        {/* Title, Scope, Density & Page-Break Controls */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
          <div className="md:col-span-5">
            <label
              htmlFor="polycop-title-input"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              Titre du Polycopié
            </label>
            <input
              id="polycop-title-input"
              type="text"
              value={titleEdited ? customTitle : defaultTitle}
              onChange={(e) => {
                setCustomTitle(e.target.value);
                setTitleEdited(true);
              }}
              maxLength={140}
              className="w-full px-3.5 py-2 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
            />
          </div>

          <div className="md:col-span-4">
            <label
              htmlFor="polycop-scope-select"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              Modules inclus (البارتي)
            </label>
            <select
              id="polycop-scope-select"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              className="w-full px-3.5 py-2 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
            >
              <option value="all">
                Tout le programme (par module · {lessons.length + zipLessons.length} cours)
              </option>
              {orderedModules.map((m) => {
                const classicCount = lessons.filter(
                  (l) => resolveLessonModuleId(l, modules) === m.id
                ).length;
                const zipCount = zipLessons.filter(
                  (z) => resolveZipLessonModuleId(z, modules) === m.id
                ).length;
                const count = classicCount + zipCount;
                if (count === 0) return null;
                return (
                  <option key={m.id} value={m.id}>
                    {m.name} ({count} cours)
                  </option>
                );
              })}
            </select>
          </div>

          <div className="md:col-span-3 flex flex-col justify-end">
            <button
              type="button"
              onClick={() => setShowOrganizer((v) => !v)}
              className="min-h-[38px] w-full inline-flex items-center justify-between gap-2 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.12] rounded-xl transition-colors"
            >
              <span>
                Organiser ({totalIncludedCount}/{totalScopedCount} cours)
              </span>
              {showOrganizer ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {/* Layout & Paper-Saving Controls */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-3">
            {/* Density toggle */}
            <div className="inline-flex items-center p-1 bg-stone-100 dark:bg-white/[0.06] rounded-xl text-xs">
              <button
                type="button"
                onClick={() => setDensity('compact')}
                className={`px-3 py-1.5 rounded-lg font-semibold transition-colors whitespace-nowrap ${
                  density === 'compact'
                    ? 'bg-white dark:bg-[#121722] text-rose-700 dark:text-rose-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Éco · <span className="font-arabic">توفير الصفحات</span>
              </button>
              <button
                type="button"
                onClick={() => setDensity('standard')}
                className={`px-3 py-1.5 rounded-lg font-semibold transition-colors whitespace-nowrap ${
                  density === 'standard'
                    ? 'bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Standard
              </button>
            </div>

            {/* Page-break toggle */}
            <div className="inline-flex items-center p-1 bg-stone-100 dark:bg-white/[0.06] rounded-xl text-xs">
              <button
                type="button"
                onClick={() => setPageBreakMode('flow')}
                className={`px-3 py-1.5 rounded-lg font-semibold transition-colors whitespace-nowrap ${
                  pageBreakMode === 'flow'
                    ? 'bg-white dark:bg-[#121722] text-rose-700 dark:text-rose-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Enchaîné (متصل)
              </button>
              <button
                type="button"
                onClick={() => setPageBreakMode('module')}
                className={`px-3 py-1.5 rounded-lg font-semibold transition-colors whitespace-nowrap ${
                  pageBreakMode === 'module'
                    ? 'bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                1 Partie / page
              </button>
              <button
                type="button"
                onClick={() => setPageBreakMode('lesson')}
                className={`px-3 py-1.5 rounded-lg font-semibold transition-colors whitespace-nowrap ${
                  pageBreakMode === 'lesson'
                    ? 'bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                1 Cours / page
              </button>
            </div>
          </div>

          <div className="inline-flex items-center p-1 bg-stone-100 dark:bg-white/[0.06] rounded-xl text-xs">
            <button
              type="button"
              onClick={() => setIncludeDarija(true)}
              className={`px-3 py-1.5 rounded-lg font-semibold transition-colors whitespace-nowrap ${
                includeDarija
                  ? 'bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Français + Darija
            </button>
            <button
              type="button"
              onClick={() => setIncludeDarija(false)}
              className={`px-3 py-1.5 rounded-lg font-semibold transition-colors whitespace-nowrap ${
                !includeDarija
                  ? 'bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Français seul
            </button>
          </div>

          <button
            type="button"
            onClick={() => setIncludeFigures((v) => !v)}
            aria-pressed={includeFigures}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border transition-colors whitespace-nowrap ${
              includeFigures
                ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                : 'bg-stone-100 dark:bg-white/[0.06] text-slate-600 dark:text-slate-400 border-transparent'
            }`}
          >
            <ImageIcon className="w-3.5 h-3.5" />
            <span>{includeFigures ? 'Schémas inclus' : 'Sans schémas'}</span>
          </button>
        </div>

        {/* Collapsible Interactive Organizer */}
        {showOrganizer && scopedParties.length > 0 && (
          <div className="pt-4 border-t border-stone-100 dark:border-white/[0.06] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-700 dark:text-slate-300">
                Ordre et sélection des cours par partie (رتب الدروس والموديلات)
              </span>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={handleToggleAllInScope}
                  className="font-semibold text-rose-700 dark:text-rose-400 hover:underline"
                >
                  {totalIncludedCount === totalScopedCount ? 'Tout décocher' : 'Tout cocher'}
                </button>
                <button
                  type="button"
                  onClick={handleResetOrder}
                  className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                >
                  <RotateCcw className="w-3 h-3" />
                  Réinitialiser
                </button>
              </div>
            </div>

            <div className="space-y-3 max-h-[340px] overflow-y-auto pr-1">
              {scopedParties.map((party, pIdx) => (
                <div
                  key={party.module.id}
                  className="border border-stone-200/80 dark:border-white/[0.08] rounded-xl overflow-hidden bg-stone-50/50 dark:bg-[#0b0e14]/60"
                >
                  <div className="px-3.5 py-2.5 bg-stone-100/80 dark:bg-white/[0.04] flex items-center justify-between gap-2 border-b border-stone-200/70 dark:border-white/[0.06]">
                    <div className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                      Partie {pIdx + 1} : {party.module.name}{' '}
                      <span className="font-normal text-slate-500 dark:text-slate-400 tabular-nums">
                        ({party.includedLessons.length}/{party.lessons.length})
                      </span>
                    </div>
                    {scopedParties.length > 1 && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => moveModule(party.module.id, -1)}
                          disabled={pIdx === 0}
                          title="Monter cette partie"
                          className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-white/[0.08] disabled:opacity-30"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveModule(party.module.id, 1)}
                          disabled={pIdx === scopedParties.length - 1}
                          title="Descendre cette partie"
                          className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-white/[0.08] disabled:opacity-30"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="divide-y divide-stone-200/60 dark:divide-white/[0.05]">
                    {party.lessons.map((lesson, lIdx) => {
                      const included = !excludedIds.has(lesson.id);
                      return (
                        <div
                          key={lesson.id}
                          className="px-3.5 py-2 flex items-center justify-between gap-3 text-xs"
                        >
                          <button
                            type="button"
                            onClick={() => toggleLessonIncluded(lesson.id)}
                            className="flex items-center gap-2.5 min-w-0 flex-1 text-left"
                          >
                            {included ? (
                              <CheckSquare className="w-4 h-4 text-rose-700 dark:text-rose-400 shrink-0" />
                            ) : (
                              <Square className="w-4 h-4 text-slate-400 shrink-0" />
                            )}
                            <span
                              className={`truncate font-medium ${
                                included
                                  ? 'text-slate-900 dark:text-slate-100'
                                  : 'text-slate-400 line-through'
                              }`}
                            >
                              {lesson.title}
                            </span>
                            <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                              {lesson.cahierData.sections.length} sec.
                            </span>
                          </button>

                          <div className="flex items-center gap-1 shrink-0">
                            {onOpenLesson && (
                              <button
                                type="button"
                                onClick={() =>
                                  onOpenLesson(
                                    resolveLessonModuleId(lesson, modules),
                                    lesson.id
                                  )
                                }
                                title="Ouvrir ce cours"
                                className="p-1.5 rounded-lg text-slate-400 hover:text-rose-700 dark:hover:text-rose-400"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => moveLessonInModule(party.module.id, lesson.id, -1)}
                              disabled={lIdx === 0}
                              title="Monter ce cours"
                              className="p-1.5 rounded-lg text-slate-500 hover:bg-white dark:hover:bg-white/[0.08] disabled:opacity-30"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => moveLessonInModule(party.module.id, lesson.id, 1)}
                              disabled={lIdx === party.lessons.length - 1}
                              title="Descendre ce cours"
                              className="p-1.5 rounded-lg text-slate-500 hover:bg-white dark:hover:bg-white/[0.08] disabled:opacity-30"
                            >
                              <ArrowDown className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {exportError && (
          <div className="bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs rounded-xl px-4 py-2.5">
            {exportError}
          </div>
        )}
      </section>

      {/* Imported ZIP PDF Booklets in Scope */}
      {scopedZipGroups.length > 0 && (
        <section className="no-print bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 space-y-4 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display">
                Cahiers PDF prêts à imprimer (.zip)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Ces cours sont déjà mis en page au format PDF Cahier — ouvrez ou téléchargez directement chaque PDF.
              </p>
            </div>
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400 tabular-nums">
              {totalScopedZipsCount} PDF
            </span>
          </div>

          <div className="space-y-3">
            {scopedZipGroups.map((group) => (
              <div
                key={group.module.id}
                className="border border-stone-200/80 dark:border-white/[0.08] rounded-xl overflow-hidden bg-stone-50/50 dark:bg-[#0b0e14]/60"
              >
                <div className="px-3.5 py-2 bg-stone-100/80 dark:bg-white/[0.04] text-xs font-bold text-slate-900 dark:text-slate-100 border-b border-stone-200/70 dark:border-white/[0.06] truncate">
                  {group.module.name} ({group.zips.length})
                </div>
                <div className="divide-y divide-stone-200/60 dark:divide-white/[0.05]">
                  {group.zips.map((zip) => {
                    const hasBytes =
                      zip.pdfData instanceof ArrayBuffer && zip.pdfData.byteLength > 0;
                    return (
                      <div
                        key={zip.storageKey || `${zip.roomId || 'local'}_${zip.id}`}
                        className="px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                            {zip.titre}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
                            {zip.matiere}
                            {zip.schemas.length > 0
                              ? ` · ${zip.schemas.length} schéma${zip.schemas.length > 1 ? 's' : ''}`
                              : ''}
                            {zip.questions.length > 0 ? ` · ${zip.questions.length} QCM` : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {onOpenZipLesson && (
                            <button
                              type="button"
                              onClick={() => onOpenZipLesson(group.module.id, zip.id)}
                              className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.08] rounded-xl transition-colors cursor-pointer"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                              <span>Ouvrir PDF</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={!hasBytes}
                            onClick={() => handleDownloadSingleZipPdf(zip)}
                            className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-45 rounded-xl transition-colors cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Télécharger PDF</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Printable Polycopié Booklet Preview */}
      {totalIncludedCount === 0 && totalScopedZipsCount === 0 ? (
        <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-10 text-center space-y-2">
          <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100 font-display">
            Aucun cours sélectionné dans ce polycopié
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Importez des cours dans vos modules ou cochez au moins un cours ci-dessus pour générer votre PDF imprimable.
          </p>
        </div>
      ) : totalIncludedCount === 0 ? null : (
        <div className="overflow-x-auto pb-6">
          <div
            ref={sheetRef}
            className={`polycop-sheet ${density === 'compact' ? 'polycop-compact' : ''}`}
          >
            {/* Block 0: Polycopié Cover + Legend + Sommaire */}
            <div
              data-polycop-block="true"
              className="px-6 py-5 border-b-2 border-rose-800/80 dark:border-rose-500/40"
            >
              <div className="flex items-start justify-between gap-4 pb-3 border-b border-stone-200 dark:border-white/[0.08] polycop-dark-surface">
                <div className="space-y-1 min-w-0">
                  <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-rose-700 dark:text-rose-400 polycop-rose-accent">
                    Mon Cahier · Polycopié d&apos;étude
                  </div>
                  <h2 className="text-lg sm:text-xl font-bold font-display leading-tight">
                    {effectiveTitle}
                  </h2>
                </div>
                <div className="text-right text-[11px] text-slate-500 polycop-muted tabular-nums shrink-0">
                  <div>{activeParties.length} partie{activeParties.length > 1 ? 's' : ''}</div>
                  <div>{totalIncludedCount} cours inclus</div>
                </div>
              </div>

              <div className="py-2 text-[10px] flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-stone-100 dark:border-white/[0.06] polycop-dark-surface">
                <span className="ink-red">● ROUGE = Titres</span>
                <span className="ink-green">● VERT = Sous-titres</span>
                <span className="ink-blue">● BLEU = Normal</span>
                <span className="ink-black">● NOIR = Important</span>
                <span className="ink-purple">● VIOLET = Termes clés</span>
              </div>

              {/* Compact Sommaire */}
              <div className="pt-3 space-y-2">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 polycop-muted">
                  Sommaire · الفهرس ({totalIncludedCount} cours)
                </div>
                <div
                  className={
                    density === 'compact' && totalIncludedCount >= 4
                      ? 'grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2'
                      : 'space-y-1.5'
                  }
                >
                  {activeParties.map((party, pIdx) => (
                    <div key={party.module.id} className="text-[11px] leading-snug">
                      <div className="font-bold text-rose-800 dark:text-rose-400 polycop-rose-accent">
                        Partie {pIdx + 1} · {party.module.name}
                      </div>
                      <ul className="pl-3 mt-0.5 space-y-0.5">
                        {party.includedLessons.map((l, lIdx) => (
                          <li key={l.id} className="text-slate-700 dark:text-slate-300 polycop-muted truncate">
                            {pIdx + 1}.{lIdx + 1} {l.title}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Parties & Lessons */}
            <div className={density === 'compact' ? 'px-5 py-3 space-y-3' : 'px-7 py-5 space-y-5'}>
              {activeParties.map((party, pIdx) => (
                <div key={party.module.id} className="space-y-2.5">
                  {/* Module Divider Block */}
                  <div
                    data-polycop-block="true"
                    data-break-before={pageBreakMode === 'module' && pIdx > 0 ? 'true' : undefined}
                    className={`${
                      pageBreakMode === 'module' && pIdx > 0 ? 'polycop-break-before' : ''
                    } bg-rose-800 text-white px-4 py-2 rounded-lg flex items-center justify-between gap-3`}
                  >
                    <div className="font-display font-bold text-xs sm:text-sm truncate">
                      PARTIE {pIdx + 1} — {party.module.name}
                    </div>
                    <div className="text-[11px] text-rose-100 tabular-nums shrink-0">
                      {party.includedLessons.length} cours
                    </div>
                  </div>

                  {party.includedLessons.map((lesson) => {
                    const currentLessonNum = ++runningLessonNum;
                    const shouldBreakLesson =
                      pageBreakMode === 'lesson' && currentLessonNum > 1;

                    return (
                      <div key={lesson.id} className="space-y-1.5">
                        {/* Lesson Header Block */}
                        <div
                          data-polycop-block="true"
                          data-break-before={shouldBreakLesson ? 'true' : undefined}
                          className={`${
                            shouldBreakLesson ? 'polycop-break-before' : ''
                          } border-b border-stone-300 dark:border-white/[0.14] pt-2 pb-1.5 flex items-baseline justify-between gap-3 polycop-dark-surface`}
                        >
                          <h3 className="font-display font-bold text-sm sm:text-[15px] text-slate-900 dark:text-slate-100 polycop-dark-surface">
                            Cours {currentLessonNum} : {lesson.title}
                          </h3>
                          <span className="text-[10px] text-slate-500 polycop-muted tabular-nums shrink-0">
                            {lesson.cahierData.sections.length} sections
                          </span>
                        </div>

                        {/* Section Blocks */}
                        {lesson.cahierData.sections.map((section, sIdx) => {
                          const sectionNumber =
                            section.kind === 'section'
                              ? lesson.cahierData.sections
                                  .slice(0, sIdx + 1)
                                  .filter((s) => s.kind === 'section').length
                              : null;
                          const icon =
                            section.emoji ||
                            (section.kind === 'introduction'
                              ? '💡'
                              : section.kind === 'conclusion'
                              ? '✅'
                              : '📌');

                          const frenchBlocksToRender = splitInlineNumberedFrenchBlocks(
                            section.frenchBlocks || []
                          );

                          const darijaLinesToRender = includeDarija
                            ? splitInlineNumberedDarijaLines(
                                section.darijaLines && section.darijaLines.length > 0
                                  ? section.darijaLines
                                  : (section.darijaParagraphs || []).map((p) => ({
                                      text: p,
                                      color: p.startsWith('مثال')
                                        ? ('purple' as const)
                                        : ('blue' as const),
                                    }))
                              )
                            : [];

                          return (
                            <div
                              key={section.id || sIdx}
                              data-polycop-block="true"
                              className={`border-b border-stone-100 dark:border-white/[0.06] polycop-dark-surface ${
                                density === 'compact' ? 'pb-1.5 pt-0.5' : 'pb-2.5 pt-1'
                              }`}
                            >
                              <p className="polycop-line-fr ink-red">
                                {icon}{' '}
                                {section.kind === 'introduction'
                                  ? section.frenchTitle || 'Introduction'
                                  : section.kind === 'conclusion'
                                  ? section.frenchTitle || 'Conclusion'
                                  : `${sectionNumber}. ${section.frenchTitle}`}
                              </p>

                              {frenchBlocksToRender.map((block, bIdx) => (
                                <p key={bIdx} className="polycop-line-fr">
                                  {block.runs.map((run, rIdx) => (
                                    <span key={rIdx} className={INK_CLASS[run.color] || 'ink-blue'}>
                                      {run.text}
                                    </span>
                                  ))}
                                </p>
                              ))}

                              {(() => {
                                const figs = includeFigures ? section.figures || [] : [];
                                const hasFigs = figs.length > 0;
                                const hasDr =
                                  includeDarija &&
                                  (Boolean(section.darijaTitle) || darijaLinesToRender.length > 0);

                                if (hasFigs && hasDr) {
                                  return (
                                    <div className={`flow-root ${density === 'compact' ? 'mt-0.5' : 'mt-1'}`}>
                                      <aside
                                        className={`polycop-figure-aside float-left mr-2.5 sm:mr-3 mb-0.5 space-y-1 ${
                                          density === 'compact'
                                            ? 'w-[30%] min-w-[92px] max-w-[185px]'
                                            : 'w-[34%] min-w-[104px] max-w-[215px]'
                                        }`}
                                      >
                                        {figs.map((fig) => (
                                          <figure
                                            key={fig.id}
                                            className="bg-white border border-stone-200 rounded-md overflow-hidden break-inside-avoid"
                                          >
                                            <img
                                              src={fig.dataUrl}
                                              alt={fig.caption || section.frenchTitle}
                                              className={`w-full object-contain mx-auto bg-white p-0.5 ${
                                                density === 'compact'
                                                  ? figs.length >= 2
                                                    ? 'max-h-[72px]'
                                                    : 'max-h-[104px]'
                                                  : figs.length >= 2
                                                    ? 'max-h-[96px]'
                                                    : 'max-h-[138px]'
                                              }`}
                                            />
                                            {fig.caption && (
                                              <figcaption className="px-1.5 py-0.5 bg-stone-50 border-t border-stone-100 text-[8.5px] leading-tight text-slate-600 truncate text-left">
                                                {fig.caption}
                                              </figcaption>
                                            )}
                                          </figure>
                                        ))}
                                      </aside>

                                      {section.darijaTitle && (
                                        <p className="polycop-line-dr darija-red">
                                          🔹 {section.darijaTitle}
                                        </p>
                                      )}
                                      {darijaLinesToRender.map((line, lIdx) => (
                                        <p key={lIdx} className="polycop-line-dr">
                                          {getDarijaDisplayRuns(line).map((run, rIdx) => (
                                            <span
                                              key={rIdx}
                                              className={DARIJA_CLASS[run.color] || 'darija-blue'}
                                            >
                                              {run.text}
                                            </span>
                                          ))}
                                        </p>
                                      ))}
                                    </div>
                                  );
                                }

                                return (
                                  <>
                                    {hasFigs && (
                                      <div
                                        className={`grid gap-2 ${
                                          density === 'compact' ? 'my-1' : 'my-1.5'
                                        } ${
                                          figs.length === 1
                                            ? 'grid-cols-1 max-w-[260px]'
                                            : 'grid-cols-2 max-w-[460px]'
                                        }`}
                                      >
                                        {figs.map((fig) => (
                                          <figure
                                            key={fig.id}
                                            className="bg-white border border-stone-200 rounded-md overflow-hidden break-inside-avoid"
                                          >
                                            <img
                                              src={fig.dataUrl}
                                              alt={fig.caption || section.frenchTitle}
                                              className={`w-full object-contain mx-auto bg-white p-0.5 ${
                                                density === 'compact'
                                                  ? 'max-h-[108px]'
                                                  : 'max-h-[145px]'
                                              }`}
                                            />
                                            {fig.caption && (
                                              <figcaption className="px-1.5 py-0.5 bg-stone-50 border-t border-stone-100 text-[8.5px] leading-tight text-slate-600 truncate">
                                                {fig.caption}
                                              </figcaption>
                                            )}
                                          </figure>
                                        ))}
                                      </div>
                                    )}

                                    {hasDr && (
                                      <div className={density === 'compact' ? 'mt-0.5' : 'mt-1'}>
                                        {section.darijaTitle && (
                                          <p className="polycop-line-dr darija-red">
                                            🔹 {section.darijaTitle}
                                          </p>
                                        )}
                                        {darijaLinesToRender.map((line, lIdx) => (
                                          <p key={lIdx} className="polycop-line-dr">
                                            {getDarijaDisplayRuns(line).map((run, rIdx) => (
                                              <span
                                                key={rIdx}
                                                className={DARIJA_CLASS[run.color] || 'darija-blue'}
                                              >
                                                {run.text}
                                              </span>
                                            ))}
                                          </p>
                                        ))}
                                      </div>
                                    )}
                                  </>
                                );
                              })()}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
