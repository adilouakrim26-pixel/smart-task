import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Download,
  GitBranch,
  Languages,
  ListTree,
  Star,
} from 'lucide-react';
import type { LessonDocument, MindMapBranch, MindMapColor, MindMapData } from '../types/cahier';

interface MindMapViewProps {
  lesson: LessonDocument;
  onSaveMindMap?: (mindMap: MindMapData) => Promise<void>;
  onBackToCahier: () => void;
  onOpenQcm?: () => void;
}

interface ColorTokens {
  stroke: string;
  cardBorder: string;
  headerBg: string;
  titleText: string;
  badgeText: string;
  dot: string;
  nodeHighlight: string;
}

const BRANCH_COLORS: Record<MindMapColor, ColorTokens> = {
  rose: {
    stroke: '#be123c',
    cardBorder: 'border-rose-200 dark:border-rose-900/60',
    headerBg: 'bg-rose-50/75 dark:bg-rose-950/30',
    titleText: 'text-rose-900 dark:text-rose-200',
    badgeText: 'text-rose-700 dark:text-rose-400',
    dot: 'bg-rose-600 dark:bg-rose-400',
    nodeHighlight: 'bg-rose-50/60 dark:bg-rose-950/25 border-rose-200/90 dark:border-rose-900/50',
  },
  blue: {
    stroke: '#1d4ed8',
    cardBorder: 'border-blue-200 dark:border-blue-900/60',
    headerBg: 'bg-blue-50/75 dark:bg-blue-950/30',
    titleText: 'text-blue-900 dark:text-blue-200',
    badgeText: 'text-blue-700 dark:text-blue-400',
    dot: 'bg-blue-600 dark:bg-blue-400',
    nodeHighlight: 'bg-blue-50/60 dark:bg-blue-950/25 border-blue-200/90 dark:border-blue-900/50',
  },
  emerald: {
    stroke: '#047857',
    cardBorder: 'border-emerald-200 dark:border-emerald-900/60',
    headerBg: 'bg-emerald-50/75 dark:bg-emerald-950/30',
    titleText: 'text-emerald-900 dark:text-emerald-200',
    badgeText: 'text-emerald-700 dark:text-emerald-400',
    dot: 'bg-emerald-600 dark:bg-emerald-400',
    nodeHighlight: 'bg-emerald-50/60 dark:bg-emerald-950/25 border-emerald-200/90 dark:border-emerald-900/50',
  },
  purple: {
    stroke: '#7e22ce',
    cardBorder: 'border-purple-200 dark:border-purple-900/60',
    headerBg: 'bg-purple-50/75 dark:bg-purple-950/30',
    titleText: 'text-purple-900 dark:text-purple-200',
    badgeText: 'text-purple-700 dark:text-purple-400',
    dot: 'bg-purple-600 dark:bg-purple-400',
    nodeHighlight: 'bg-purple-50/60 dark:bg-purple-950/25 border-purple-200/90 dark:border-purple-900/50',
  },
  amber: {
    stroke: '#b45309',
    cardBorder: 'border-amber-200 dark:border-amber-900/60',
    headerBg: 'bg-amber-50/75 dark:bg-amber-950/30',
    titleText: 'text-amber-900 dark:text-amber-200',
    badgeText: 'text-amber-700 dark:text-amber-400',
    dot: 'bg-amber-600 dark:bg-amber-400',
    nodeHighlight: 'bg-amber-50/60 dark:bg-amber-950/25 border-amber-200/90 dark:border-amber-900/50',
  },
  teal: {
    stroke: '#0f766e',
    cardBorder: 'border-teal-200 dark:border-teal-900/60',
    headerBg: 'bg-teal-50/75 dark:bg-teal-950/30',
    titleText: 'text-teal-900 dark:text-teal-200',
    badgeText: 'text-teal-700 dark:text-teal-400',
    dot: 'bg-teal-600 dark:bg-teal-400',
    nodeHighlight: 'bg-teal-50/60 dark:bg-teal-950/25 border-teal-200/90 dark:border-teal-900/50',
  },
  red: {
    stroke: '#dc2626',
    cardBorder: 'border-red-200 dark:border-red-900/60',
    headerBg: 'bg-red-50/75 dark:bg-red-950/30',
    titleText: 'text-red-900 dark:text-red-200',
    badgeText: 'text-red-700 dark:text-red-400',
    dot: 'bg-red-600 dark:bg-red-400',
    nodeHighlight: 'bg-red-50/60 dark:bg-red-950/25 border-red-200/90 dark:border-red-900/50',
  },
  green: {
    stroke: '#15803d',
    cardBorder: 'border-green-200 dark:border-green-900/60',
    headerBg: 'bg-green-50/75 dark:bg-green-950/30',
    titleText: 'text-green-900 dark:text-green-200',
    badgeText: 'text-green-700 dark:text-green-400',
    dot: 'bg-green-600 dark:bg-green-400',
    nodeHighlight: 'bg-green-50/60 dark:bg-green-950/25 border-green-200/90 dark:border-green-900/50',
  },
};

interface ConnectorLine {
  id: string;
  d: string;
  stroke: string;
}

export const MindMapView: React.FC<MindMapViewProps> = ({
  lesson,
  onBackToCahier,
  onOpenQcm,
}) => {
  const mindMap = lesson.cahierData.mindMap;

  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showDarija, setShowDarija] = useState(true);
  const [onlyKeyPoints, setOnlyKeyPoints] = useState(false);
  const [layoutMode, setLayoutMode] = useState<'radial' | 'tree'>(() =>
    typeof window !== 'undefined' && window.innerWidth >= 768 ? 'radial' : 'tree'
  );
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});

  const exportRef = useRef<HTMLDivElement | null>(null);
  const radialCanvasRef = useRef<HTMLDivElement | null>(null);
  const centerNodeRef = useRef<HTMLDivElement | null>(null);
  const branchRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [connectors, setConnectors] = useState<ConnectorLine[]>([]);

  // Reset collapse state when switching lessons
  useEffect(() => {
    setCollapsedIds({});
    setError(null);
  }, [lesson.id]);

  const branches = useMemo(() => mindMap?.branches ?? [], [mindMap?.branches]);

  const totalNodes = useMemo(
    () => branches.reduce((acc, b) => acc + b.children.length, 0),
    [branches]
  );

  const keyPointCount = useMemo(
    () =>
      branches.reduce(
        (acc, b) => acc + b.children.filter((c) => Boolean(c.isKeyPoint)).length,
        0
      ),
    [branches]
  );

  const { leftBranches, rightBranches } = useMemo(() => {
    const mid = Math.ceil(branches.length / 2);
    return {
      leftBranches: branches.slice(0, mid),
      rightBranches: branches.slice(mid),
    };
  }, [branches]);

  const computeConnectors = useCallback(() => {
    if (!mindMap || layoutMode !== 'radial' || !radialCanvasRef.current || !centerNodeRef.current) {
      setConnectors((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const canvasRect = radialCanvasRef.current.getBoundingClientRect();
    const centerRect = centerNodeRef.current.getBoundingClientRect();
    if (canvasRect.width === 0 || centerRect.width === 0) return;

    const centerLeftX = centerRect.left - canvasRect.left;
    const centerRightX = centerRect.right - canvasRect.left;
    const centerMidY = centerRect.top - canvasRect.top + centerRect.height / 2;

    const nextLines: ConnectorLine[] = [];

    const addCurve = (branch: MindMapBranch, side: 'left' | 'right') => {
      const el = branchRefs.current[branch.id];
      if (!el) return;
      const bRect = el.getBoundingClientRect();
      const targetY = bRect.top - canvasRect.top + Math.min(28, bRect.height / 2);

      const startX = side === 'left' ? centerLeftX : centerRightX;
      const endX = side === 'left' ? bRect.right - canvasRect.left : bRect.left - canvasRect.left;
      const dx = (endX - startX) * 0.52;

      const d = `M ${startX.toFixed(1)} ${centerMidY.toFixed(1)} C ${(startX + dx).toFixed(1)} ${centerMidY.toFixed(1)}, ${(endX - dx).toFixed(1)} ${targetY.toFixed(1)}, ${endX.toFixed(1)} ${targetY.toFixed(1)}`;
      nextLines.push({
        id: branch.id,
        d,
        stroke: (BRANCH_COLORS[branch.color] || BRANCH_COLORS.blue).stroke,
      });
    };

    leftBranches.forEach((b) => addCurve(b, 'left'));
    rightBranches.forEach((b) => addCurve(b, 'right'));

    setConnectors((prev) => {
      if (
        prev.length === nextLines.length &&
        prev.every(
          (item, idx) =>
            item.id === nextLines[idx].id &&
            item.d === nextLines[idx].d &&
            item.stroke === nextLines[idx].stroke
        )
      ) {
        return prev;
      }
      return nextLines;
    });
  }, [mindMap, layoutMode, leftBranches, rightBranches]);

  useLayoutEffect(() => {
    computeConnectors();
    const raf = requestAnimationFrame(computeConnectors);
    return () => cancelAnimationFrame(raf);
  }, [computeConnectors, collapsedIds, showDarija, onlyKeyPoints]);

  useEffect(() => {
    if (!mindMap || layoutMode !== 'radial' || !radialCanvasRef.current) return;
    const observer = new ResizeObserver(() => {
      computeConnectors();
    });
    observer.observe(radialCanvasRef.current);
    window.addEventListener('resize', computeConnectors);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', computeConnectors);
    };
  }, [computeConnectors, mindMap, layoutMode]);

  const handleDownloadImage = async () => {
    if (!exportRef.current || exporting || !mindMap) return;
    setExporting(true);
    setError(null);

    try {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
      const isDark = document.documentElement.classList.contains('dark');
      const maxDim = Math.max(1, exportRef.current.offsetWidth, exportRef.current.offsetHeight);
      const safeScale = Math.min(2, Math.max(0.85, 12000 / maxDim));
      const { domToCanvas } = await import('modern-screenshot');
      const canvas = await domToCanvas(exportRef.current, {
        scale: safeScale,
        backgroundColor: isDark ? '#0f141e' : '#ffffff',
      });
      const dataUrl = canvas.toDataURL('image/png', 1.0);
      const link = document.createElement('a');
      const safeTitle = (lesson.cahierData.lessonTitle || 'Schema')
        .replace(/[^a-zA-Z0-9\u0600-\u06FF_-]+/g, '_')
        .slice(0, 48);
      link.download = `Schema_${safeTitle}.png`;
      link.href = dataUrl;
      link.click();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Impossible de télécharger l’image du schéma.'
      );
    } finally {
      setExporting(false);
    }
  };

  const toggleBranch = (branchId: string) => {
    setCollapsedIds((prev) => ({ ...prev, [branchId]: !prev[branchId] }));
  };

  const anyCollapsed = branches.some((b) => collapsedIds[b.id]);
  const handleToggleAll = () => {
    if (anyCollapsed) {
      setCollapsedIds({});
    } else {
      const next: Record<string, boolean> = {};
      branches.forEach((b) => {
        next[b.id] = true;
      });
      setCollapsedIds(next);
    }
  };

  const renderBranchCard = (
    branch: MindMapBranch,
    side?: 'left' | 'right',
    registerRef = false
  ) => {
    const palette = BRANCH_COLORS[branch.color] || BRANCH_COLORS.blue;
    const isCollapsed = Boolean(collapsedIds[branch.id]);
    const visibleChildren = onlyKeyPoints
      ? branch.children.filter((c) => c.isKeyPoint)
      : branch.children;

    if (onlyKeyPoints && visibleChildren.length === 0) {
      return null;
    }

    return (
      <div
        key={branch.id}
        ref={
          registerRef
            ? (el) => {
                branchRefs.current[branch.id] = el;
              }
            : undefined
        }
        className={`relative rounded-2xl border ${palette.cardBorder} bg-white dark:bg-[#121722] shadow-sm transition-all`}
      >
        {side && (
          <span
            aria-hidden="true"
            className={`hidden md:block absolute top-6 w-2.5 h-2.5 rounded-full ring-2 ring-white dark:ring-[#121722] ${palette.dot} ${
              side === 'left' ? '-right-1.5' : '-left-1.5'
            }`}
          />
        )}

        <button
          type="button"
          onClick={() => toggleBranch(branch.id)}
          className={`w-full text-left px-3.5 py-2.5 rounded-t-2xl ${
            isCollapsed ? 'rounded-b-2xl' : 'border-b border-stone-100 dark:border-white/[0.06]'
          } ${palette.headerBg} flex items-start justify-between gap-2.5 transition-colors`}
        >
          <div className="min-w-0 space-y-0.5">
            <div className={`text-sm font-bold leading-snug ${palette.titleText} flex items-center gap-1.5`}>
              <span className="shrink-0">{branch.emoji}</span>
              <span>{branch.title}</span>
            </div>
            {showDarija && branch.darija && (
              <div
                dir="rtl"
                className="font-arabic text-xs font-semibold text-slate-700 dark:text-slate-300 leading-relaxed"
              >
                {branch.darija}
              </div>
            )}
          </div>
          <span className="shrink-0 mt-0.5 text-slate-400 dark:text-slate-500">
            {isCollapsed ? (
              <ChevronRight className="w-4 h-4" />
            ) : (
              <ChevronDown className="w-4 h-4" />
            )}
          </span>
        </button>

        {!isCollapsed && (
          <div className="p-3 space-y-2">
            {branch.summary && (
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed pb-1 border-b border-stone-100 dark:border-white/[0.05]">
                {branch.summary}
              </p>
            )}

            <ul className="space-y-1.5">
              {visibleChildren.map((child) => (
                <li
                  key={child.id}
                  className={`rounded-xl px-2.5 py-2 border text-xs transition-colors ${
                    child.isKeyPoint
                      ? palette.nodeHighlight
                      : 'bg-stone-50/60 dark:bg-white/[0.02] border-stone-100 dark:border-white/[0.06]'
                  }`}
                >
                  <div className="flex items-start gap-1.5">
                    {child.isKeyPoint ? (
                      <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-400 shrink-0 mt-0.5" />
                    ) : (
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full shrink-0 mt-1.5 ${palette.dot}`}
                      />
                    )}
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div
                        className={`leading-snug ${
                          child.isKeyPoint
                            ? 'font-semibold text-slate-900 dark:text-slate-100'
                            : 'font-medium text-slate-800 dark:text-slate-200'
                        }`}
                      >
                        {child.label}
                      </div>

                      {child.detail && (
                        <div className={`text-[11px] font-medium ${palette.badgeText} leading-snug`}>
                          {child.detail}
                        </div>
                      )}

                      {showDarija && child.darija && (
                        <div
                          dir="rtl"
                          className="font-arabic text-[12px] text-slate-600 dark:text-slate-300 leading-relaxed"
                        >
                          {child.darija}
                        </div>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  };

  if (!mindMap) {
    return (
      <div className="animate-settle bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 sm:p-10 text-center space-y-5">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 flex items-center justify-center text-rose-700 dark:text-rose-400">
          <GitBranch className="w-6 h-6" />
        </div>

        <div className="space-y-2 max-w-lg mx-auto">
          <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100 font-display text-balance">
            Aucun schéma enregistré pour ce cours
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
            Les schémas SVG des leçons importées au format ZIP s&apos;affichent directement dans
            l&apos;onglet Schémas de la leçon.
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={onBackToCahier}
            className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] rounded-xl transition-colors"
          >
            <BookOpen className="w-4 h-4" />
            <span>Retour au Cahier</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 animate-settle">
      {/* Mind Map Control Strip */}
      <div className="no-print bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-3.5 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
          <span className="font-semibold text-slate-900 dark:text-slate-100">
            {branches.length} branches
          </span>
          <span aria-hidden="true">·</span>
          <span>{totalNodes} notions</span>
          {keyPointCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-amber-700 dark:text-amber-400 font-medium">
                ★ {keyPointCount} clés d&apos;examen
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center p-0.5 bg-stone-100 dark:bg-white/[0.07] rounded-xl">
            <button
              type="button"
              onClick={() => setLayoutMode('radial')}
              className={`min-h-[34px] inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                layoutMode === 'radial'
                  ? 'bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <GitBranch className="w-3.5 h-3.5" />
              Radial
            </button>
            <button
              type="button"
              onClick={() => setLayoutMode('tree')}
              className={`min-h-[34px] inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                layoutMode === 'tree'
                  ? 'bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <ListTree className="w-3.5 h-3.5" />
              Arbre
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowDarija((v) => !v)}
            aria-pressed={showDarija}
            className={`min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap shrink-0 ${
              showDarija
                ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-800 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                : 'text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05]'
            }`}
          >
            <Languages className="w-3.5 h-3.5" />
            🇲🇦 Darija
          </button>

          {keyPointCount > 0 && (
            <button
              type="button"
              onClick={() => setOnlyKeyPoints((v) => !v)}
              aria-pressed={onlyKeyPoints}
              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap shrink-0 ${
                onlyKeyPoints
                  ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                  : 'text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05]'
              }`}
            >
              <Star className="w-3.5 h-3.5" />
              Clés
            </button>
          )}

          <button
            type="button"
            onClick={handleToggleAll}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] rounded-xl transition-colors whitespace-nowrap shrink-0"
          >
            {anyCollapsed ? (
              <>
                <ChevronsUpDown className="w-3.5 h-3.5" />
                Tout ouvrir
              </>
            ) : (
              <>
                <ChevronsDownUp className="w-3.5 h-3.5" />
                Réduire
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleDownloadImage}
            disabled={exporting}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-60 rounded-xl transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            {exporting ? 'Export...' : 'Image PNG'}
          </button>
        </div>
      </div>

      {error && (
        <div className="no-print bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-800 dark:text-red-200 text-xs rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          <span dir="auto" className="font-arabic leading-relaxed flex-1 min-w-[180px]">
            {error}
          </span>
        </div>
      )}

      {/* Mind Map Stage */}
      <div
        ref={exportRef}
        className="bg-white dark:bg-[#0f141e] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-6 shadow-sm overflow-x-auto"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 pb-4 mb-5 border-b border-stone-100 dark:border-white/[0.06]">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            {lesson.cahierData.subject} · Carte mentale bilingue
          </div>
          <div className="text-xs text-slate-400 dark:text-slate-500">
            ★ = Point clé d&apos;examen
          </div>
        </div>

        {layoutMode === 'radial' ? (
          <div
            ref={radialCanvasRef}
            className="relative min-w-[820px] py-2"
          >
            {/* Dynamic SVG Curved Connectors */}
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 w-full h-full overflow-visible"
            >
              {connectors.map((line) => (
                <path
                  key={line.id}
                  d={line.d}
                  fill="none"
                  stroke={line.stroke}
                  strokeWidth="2.25"
                  strokeOpacity="0.45"
                  strokeLinecap="round"
                />
              ))}
            </svg>

            <div className="relative z-10 grid grid-cols-[1fr_230px_1fr] items-center gap-10">
              {/* Left Branches */}
              <div className="space-y-4">
                {leftBranches.map((branch) => renderBranchCard(branch, 'left', true))}
              </div>

              {/* Central Topic Node */}
              <div className="flex items-center justify-center">
                <div
                  ref={centerNodeRef}
                  className="w-full rounded-2xl bg-rose-700 text-white p-5 text-center shadow-md border-2 border-rose-500/40 space-y-2"
                >
                  <div className="flex justify-center text-rose-100" aria-hidden="true">
                    <GitBranch className="w-5 h-5" />
                  </div>
                  <h2 className="text-base font-bold leading-snug font-display text-balance">
                    {mindMap.centerLabel}
                  </h2>
                  {showDarija && mindMap.centerDarija && (
                    <p
                      dir="rtl"
                      className="font-arabic text-sm text-rose-100 leading-relaxed pt-1 border-t border-white/20"
                    >
                      {mindMap.centerDarija}
                    </p>
                  )}
                </div>
              </div>

              {/* Right Branches */}
              <div className="space-y-4">
                {rightBranches.map((branch) => renderBranchCard(branch, 'right', true))}
              </div>
            </div>
          </div>
        ) : (
          /* Vertical Connected Tree (Mobile-first & Compact) */
          <div className="space-y-5">
            <div className="max-w-md mx-auto rounded-2xl bg-rose-700 text-white p-4 sm:p-5 text-center shadow-sm space-y-1.5">
              <div className="flex justify-center text-rose-100" aria-hidden="true">
                <GitBranch className="w-5 h-5" />
              </div>
              <h2 className="text-base sm:text-lg font-bold leading-snug font-display text-balance">
                {mindMap.centerLabel}
              </h2>
              {showDarija && mindMap.centerDarija && (
                <p
                  dir="rtl"
                  className="font-arabic text-sm text-rose-100 leading-relaxed pt-1 border-t border-white/20"
                >
                  {mindMap.centerDarija}
                </p>
              )}
            </div>

            <div className="relative pl-5 sm:pl-7 space-y-4">
              <div
                aria-hidden="true"
                className="absolute left-2 sm:left-3 top-0 bottom-4 w-0.5 bg-stone-200 dark:bg-white/[0.12] rounded-full"
              />
              {branches.map((branch) => {
                const card = renderBranchCard(branch, undefined, false);
                if (!card) return null;
                const palette = BRANCH_COLORS[branch.color] || BRANCH_COLORS.blue;
                return (
                  <div key={branch.id} className="relative">
                    <span
                      aria-hidden="true"
                      className="absolute -left-3 sm:-left-4 top-6 w-3 sm:w-4 h-0.5 bg-stone-200 dark:bg-white/[0.12]"
                    />
                    <span
                      aria-hidden="true"
                      className={`absolute -left-[15px] sm:-left-[19px] top-[20px] w-2.5 h-2.5 rounded-full ring-2 ring-white dark:ring-[#0f141e] ${palette.dot}`}
                    />
                    {card}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Action Handoff */}
      <div className="no-print bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBackToCahier}
          className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] rounded-xl transition-colors"
        >
          <BookOpen className="w-4 h-4" />
          Revenir au Cahier bilingue
        </button>

        {onOpenQcm && (
          <button
            type="button"
            onClick={onOpenQcm}
            className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors"
          >
            <CheckSquare className="w-4 h-4" />
            Tester mes connaissances en QCM
          </button>
        )}
      </div>
    </div>
  );
};
