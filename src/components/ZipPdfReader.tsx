import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Download,
  GitBranch,
  Loader2,
  Printer,
  RotateCcw,
  Type,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface ZipPdfReaderProps {
  pdfData: ArrayBuffer;
  fileName?: string;
  isDownloadingPdf?: boolean;
  onRetryDownload?: () => void;
  onOpenSchemas?: () => void;
  onOpenQcm?: () => void;
}

interface PdfPageCanvasProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  baseWidth: number;
  zoomScale: number;
  defaultAspectRatio: number;
  forceRenderAll: boolean;
  isFirst: boolean;
  registerPageRef: (pageNum: number, el: HTMLDivElement | null) => void;
  onVisibilityScore: (pageNum: number, ratio: number) => void;
  onPageRendered: (pageNum: number) => void;
}

const MIN_ZOOM = 0.75;
const MAX_ZOOM = 2.75;
const MAX_CANVAS_SIDE = 3600;
const MAX_CANVAS_PIXELS = 10_000_000;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
}

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = React.memo(({
  pdfDoc,
  pageNumber,
  baseWidth,
  zoomScale,
  defaultAspectRatio,
  forceRenderAll,
  isFirst,
  registerPageRef,
  onVisibilityScore,
  onPageRendered,
}) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const [shouldRender, setShouldRender] = useState<boolean>(pageNumber <= 3);
  const [rendering, setRendering] = useState<boolean>(true);
  const [hasRenderedOnce, setHasRenderedOnce] = useState<boolean>(false);
  const [pageSize, setPageSize] = useState<{ width: number; height: number } | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);

  useEffect(() => {
    setShouldRender(pageNumber <= 3 || forceRenderAll);
  }, [pageNumber, forceRenderAll, pdfDoc]);

  useEffect(() => {
    const el = wrapperRef.current;
    registerPageRef(pageNumber, el);
    return () => registerPageRef(pageNumber, null);
  }, [pageNumber, registerPageRef]);

  // Lazy trigger + active viewport page tracking
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setShouldRender(true);
      return;
    }

    const lazyObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setShouldRender(true);
          }
        }
      },
      { rootMargin: '900px 0px' }
    );
    lazyObserver.observe(el);

    const visibilityObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          onVisibilityScore(pageNumber, entry.isIntersecting ? entry.intersectionRatio : 0);
        }
      },
      { threshold: [0.1, 0.5, 0.85] }
    );
    visibilityObserver.observe(el);

    return () => {
      lazyObserver.disconnect();
      visibilityObserver.disconnect();
    };
  }, [pageNumber, onVisibilityScore]);

  useEffect(() => {
    if (!shouldRender) return;
    let cancelled = false;
    let activeRenderTask: pdfjsLib.RenderTask | null = null;
    let activeTextLayer: pdfjsLib.TextLayer | null = null;

    const renderPage = async () => {
      setRendering(true);
      setPageError(null);
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const fitScale = baseWidth / Math.max(1, baseViewport.width);
        const effectiveScale = Math.max(0.35, fitScale * zoomScale);
        const viewport = page.getViewport({ scale: effectiveScale });

        const displayWidth = Math.max(1, Math.round(viewport.width));
        const displayHeight = Math.max(1, Math.round(viewport.height));
        setPageSize({ width: displayWidth, height: displayHeight });

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;

        // Sharp Retina backing store, safely bounded below mobile GPU canvas limits
        const desiredDpr = Math.min(window.devicePixelRatio || 1, 2.5);
        const sideCapDpr = Math.min(
          desiredDpr,
          MAX_CANVAS_SIDE / Math.max(1, displayWidth),
          MAX_CANVAS_SIDE / Math.max(1, displayHeight)
        );
        const areaCapDpr = Math.sqrt(
          MAX_CANVAS_PIXELS / Math.max(1, displayWidth * displayHeight)
        );
        const safeDpr = Math.max(1, Math.min(sideCapDpr, areaCapDpr));

        canvas.width = Math.max(1, Math.floor(displayWidth * safeDpr));
        canvas.height = Math.max(1, Math.floor(displayHeight * safeDpr));
        canvas.style.width = `${displayWidth}px`;
        canvas.style.height = `${displayHeight}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, displayWidth, displayHeight);

        activeRenderTask = page.render({
          canvasContext: ctx,
          viewport,
          canvas,
        });
        await activeRenderTask.promise;
        if (cancelled) return;

        setRendering(false);
        setHasRenderedOnce(true);
        onPageRendered(pageNumber);

        // Render selectable text layer over canvas so text can be selected/copied cleanly
        const textContainer = textLayerRef.current;
        if (textContainer) {
          textContainer.innerHTML = '';
          textContainer.style.setProperty('--total-scale-factor', String(viewport.scale));
          try {
            const textContent = await page.getTextContent();
            if (cancelled) return;
            activeTextLayer = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: textContainer,
              viewport,
            });
            await activeTextLayer.render();
          } catch {
            // Keep canvas visible even if text extraction fails on scanned pages
          }
        }
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : '';
        if (!msg.toLowerCase().includes('cancel')) {
          setPageError('Impossible d’afficher cette page PDF.');
          setRendering(false);
        }
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      try {
        activeRenderTask?.cancel();
      } catch {
        // Ignore cancellation cleanup
      }
      try {
        activeTextLayer?.cancel();
      } catch {
        // Ignore text layer cleanup
      }
    };
  }, [pdfDoc, pageNumber, baseWidth, zoomScale, shouldRender, onPageRendered]);

  const fallbackWidth = Math.round(baseWidth * zoomScale);
  const fallbackHeight = Math.max(240, Math.round(fallbackWidth * defaultAspectRatio));
  const boxWidth = pageSize ? pageSize.width : fallbackWidth;
  const boxHeight = pageSize ? pageSize.height : fallbackHeight;

  if (pageError) {
    return (
      <div
        ref={wrapperRef}
        className="p-6 text-center text-xs text-red-700 bg-red-50"
      >
        {pageError}
      </div>
    );
  }

  return (
    <div
      ref={wrapperRef}
      style={{ width: `${boxWidth}px`, height: `${boxHeight}px` }}
      className={`relative shrink-0 bg-white scroll-mt-18 ${
        isFirst ? '' : 'border-t border-stone-200/70'
      }`}
    >
      {(!shouldRender || (rendering && !hasRenderedOnce)) && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-white/90 z-10">
          <Loader2 className="w-5 h-5 animate-spin text-rose-700" />
          <span className="text-[11px] text-slate-400 tabular-nums">
            Page {pageNumber}
          </span>
        </div>
      )}
      {rendering && hasRenderedOnce && (
        <div className="no-print pointer-events-none absolute top-2.5 right-2.5 z-10 inline-flex items-center gap-1 rounded-full bg-white/90 border border-stone-200 px-2 py-0.5 text-[10px] font-medium text-slate-500 shadow-xs">
          <Loader2 className="w-3 h-3 animate-spin text-rose-700" />
          <span>HD</span>
        </div>
      )}
      <canvas ref={canvasRef} className="block bg-white shrink-0" />
      <div ref={textLayerRef} className="pdf-text-layer" />
    </div>
  );
});
PdfPageCanvas.displayName = 'PdfPageCanvas';

export const ZipPdfReader: React.FC<ZipPdfReaderProps> = ({
  pdfData,
  fileName = 'lesson.pdf',
  isDownloadingPdf = false,
  onRetryDownload,
  onOpenSchemas,
  onOpenQcm,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const scrollBoxRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const visibilityScoresRef = useRef<Record<number, number>>({});
  const renderedSetRef = useRef<Set<number>>(new Set());

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState<number>(0);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [defaultAspectRatio, setDefaultAspectRatio] = useState<number>(1.414);
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [pinchRatio, setPinchRatio] = useState<number>(1);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(280, Math.min(794, window.innerWidth - 28)) : 794
  );
  const [forceRenderAll, setForceRenderAll] = useState<boolean>(false);
  const [pendingPrint, setPendingPrint] = useState<boolean>(false);

  const zoomScaleRef = useRef(zoomScale);
  zoomScaleRef.current = zoomScale;
  const pinchRatioRef = useRef(pinchRatio);
  pinchRatioRef.current = pinchRatio;
  const pinchStartDistRef = useRef<number | null>(null);
  const pinchStartZoomRef = useRef<number>(1);
  const pinchRafRef = useRef<number | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

  const hasPdfBytes = pdfData instanceof ArrayBuffer && pdfData.byteLength > 0;

  const registerPageRef = useCallback((pageNum: number, el: HTMLDivElement | null) => {
    pageRefs.current[pageNum] = el;
  }, []);

  const handleVisibilityScore = useCallback((pageNum: number, ratio: number) => {
    visibilityScoresRef.current[pageNum] = ratio;
    let bestPage = 1;
    let bestRatio = -1;
    for (const [k, v] of Object.entries(visibilityScoresRef.current)) {
      if (v > bestRatio) {
        bestRatio = v;
        bestPage = Number(k);
      }
    }
    if (bestRatio > 0) {
      setCurrentPage((prev) => (prev === bestPage ? prev : bestPage));
    }
  }, []);

  const handlePageRendered = useCallback(
    (pageNum: number) => {
      renderedSetRef.current.add(pageNum);
      if (pendingPrint && numPages > 0 && renderedSetRef.current.size >= numPages) {
        setPendingPrint(false);
        window.setTimeout(() => window.print(), 80);
      }
    },
    [pendingPrint, numPages]
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateWidth = () => {
      const next = Math.floor(el.clientWidth);
      if (next > 120) setContainerWidth(next);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Native two-finger pinch-to-zoom & double-tap zoom inside PDF viewport
  useEffect(() => {
    const el = scrollBoxRef.current;
    if (!el) return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDistRef.current = Math.max(10, Math.hypot(dx, dy));
        pinchStartZoomRef.current = zoomScaleRef.current;
        pinchRatioRef.current = 1;
        lastTapRef.current = null;
      } else if (e.touches.length === 1) {
        const now = Date.now();
        const x = e.touches[0].clientX;
        const y = e.touches[0].clientY;
        const prev = lastTapRef.current;
        if (
          prev &&
          now - prev.time < 280 &&
          Math.hypot(x - prev.x, y - prev.y) < 36
        ) {
          lastTapRef.current = null;
          setZoomScale((z) => (z > 1.15 ? 1 : 1.75));
        } else {
          lastTapRef.current = { time: now, x, y };
        }
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 2 || !pinchStartDistRef.current) return;
      e.preventDefault();
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const rawRatio = dist / pinchStartDistRef.current;
      const clampedTarget = clampZoom(pinchStartZoomRef.current * rawRatio);
      const effectiveRatio = clampedTarget / Math.max(0.1, pinchStartZoomRef.current);
      pinchRatioRef.current = effectiveRatio;

      if (pinchRafRef.current === null) {
        pinchRafRef.current = window.requestAnimationFrame(() => {
          pinchRafRef.current = null;
          setPinchRatio(pinchRatioRef.current);
        });
      }
    };

    const finishPinch = () => {
      if (!pinchStartDistRef.current) return;
      const finalZoom = clampZoom(pinchStartZoomRef.current * pinchRatioRef.current);
      pinchStartDistRef.current = null;
      pinchRatioRef.current = 1;
      if (pinchRafRef.current !== null) {
        window.cancelAnimationFrame(pinchRafRef.current);
        pinchRafRef.current = null;
      }
      setPinchRatio(1);
      setZoomScale(finalZoom);
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', finishPinch, { passive: true });
    el.addEventListener('touchcancel', finishPinch, { passive: true });

    return () => {
      if (pinchRafRef.current !== null) {
        window.cancelAnimationFrame(pinchRafRef.current);
        pinchRafRef.current = null;
      }
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', finishPinch);
      el.removeEventListener('touchcancel', finishPinch);
    };
  }, [pdfDoc]);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    visibilityScoresRef.current = {};
    renderedSetRef.current.clear();
    setCurrentPage(1);
    setForceRenderAll(false);
    setPendingPrint(false);

    const loadPdf = async () => {
      if (!(pdfData instanceof ArrayBuffer) || pdfData.byteLength === 0) {
        setPdfDoc(null);
        setNumPages(0);
        if (isDownloadingPdf) {
          setLoading(true);
          setError(null);
        } else {
          setLoading(false);
          setError('Le document PDF est en attente de téléchargement depuis le salon.');
        }
        return;
      }

      setLoading(true);
      setError(null);
      try {
        // Normalize and clone bytes so PDF.js worker transfer never detaches IndexedDB ArrayBuffer
        const rawBytes = new Uint8Array(pdfData);
        const copy = rawBytes.slice();
        loadingTask = pdfjsLib.getDocument({ data: copy });
        const doc = await loadingTask.promise;
        if (cancelled) {
          void loadingTask.destroy();
          return;
        }
        try {
          const firstPage = await doc.getPage(1);
          const vp = firstPage.getViewport({ scale: 1 });
          if (vp.width > 0 && vp.height > 0 && !cancelled) {
            setDefaultAspectRatio(vp.height / vp.width);
          }
        } catch {
          // Keep A4 default ratio
        }
        if (cancelled) {
          void loadingTask.destroy();
          return;
        }
        setPdfDoc(doc);
        setNumPages(doc.numPages);
      } catch {
        if (!cancelled) {
          setError('Impossible de charger ce document PDF.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadPdf();

    return () => {
      cancelled = true;
      if (loadingTask) {
        void loadingTask.destroy();
      }
      setPdfDoc(null);
    };
  }, [pdfData, isDownloadingPdf, retryTick]);

  // Trigger print once all pages finish rendering
  useEffect(() => {
    if (!pendingPrint || numPages === 0) return;
    if (renderedSetRef.current.size >= numPages) {
      setPendingPrint(false);
      window.setTimeout(() => window.print(), 80);
    }
  }, [pendingPrint, numPages]);

  const handlePrintPdf = () => {
    if (!pdfDoc || loading || error) return;
    if (renderedSetRef.current.size >= numPages) {
      window.print();
      return;
    }
    setForceRenderAll(true);
    setPendingPrint(true);
  };

  const handleJumpToPage = (targetPage: number) => {
    const clamped = Math.max(1, Math.min(numPages, targetPage));
    setCurrentPage(clamped);
    pageRefs.current[clamped]?.scrollIntoView({
      behavior: 'smooth',
      block: 'start',
    });
  };

  const handleDownloadPdf = () => {
    if (!hasPdfBytes) return;
    const bytes =
      pdfData instanceof ArrayBuffer
        ? new Uint8Array(pdfData).slice()
        : new Uint8Array(pdfData as ArrayBufferLike).slice();
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName.endsWith('.pdf') ? fileName : `${fileName}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const baseWidth = Math.max(280, Math.min(794, containerWidth));
  const sheetPixelWidth = Math.round(baseWidth * zoomScale);
  const displayZoomPct = Math.round(zoomScale * pinchRatio * 100);
  const largeView = zoomScale > 1.15;
  const actionsDisabled = loading || Boolean(error) || !hasPdfBytes;

  return (
    <div className="w-full max-w-full min-w-0 space-y-4">
      {/* Classic Mon Cahier Top Toolbar */}
      <div className="no-print bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-3.5 sm:p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs min-w-0">
          <span className="inline-flex items-center gap-1.5 text-red-600 dark:text-red-400 font-semibold">
            <span className="w-2 h-2 rounded-full bg-red-600 dark:bg-red-400" aria-hidden="true" />
            Titres
          </span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1.5 text-green-700 dark:text-green-400 font-semibold">
            <span className="w-2 h-2 rounded-full bg-green-600 dark:bg-green-400" aria-hidden="true" />
            Sous-titres
          </span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1.5 text-blue-700 dark:text-blue-400">
            <span className="w-2 h-2 rounded-full bg-blue-600 dark:bg-blue-400" aria-hidden="true" />
            Normal
          </span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1.5 text-slate-900 dark:text-slate-100 font-semibold">
            <span className="w-2 h-2 rounded-full bg-slate-900 dark:bg-slate-200" aria-hidden="true" />
            Important
          </span>
          <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1.5 text-purple-700 dark:text-purple-400 font-semibold">
            <span className="w-2 h-2 rounded-full bg-purple-600 dark:bg-purple-400" aria-hidden="true" />
            Termes clés
          </span>
          {numPages > 0 && (
            <>
              <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 font-semibold tabular-nums">
                <span>
                  Page {currentPage}/{numPages}
                </span>
                {numPages > 1 && (
                  <span className="inline-flex items-center gap-0.5 ml-0.5">
                    <button
                      type="button"
                      onClick={() => handleJumpToPage(currentPage - 1)}
                      disabled={currentPage <= 1}
                      aria-label="Page précédente"
                      className="min-w-[28px] min-h-[28px] inline-flex items-center justify-center rounded-lg hover:bg-stone-100 dark:hover:bg-white/[0.08] disabled:opacity-30 cursor-pointer"
                    >
                      <ChevronUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleJumpToPage(currentPage + 1)}
                      disabled={currentPage >= numPages}
                      aria-label="Page suivante"
                      className="min-w-[28px] min-h-[28px] inline-flex items-center justify-center rounded-lg hover:bg-stone-100 dark:hover:bg-white/[0.08] disabled:opacity-30 cursor-pointer"
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                  </span>
                )}
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 max-w-full shrink-0">
          {/* Vector Zoom Controls (- / 100% / +) */}
          <div className="inline-flex items-center bg-stone-50 dark:bg-[#0e131d] border border-stone-200 dark:border-white/[0.1] rounded-xl overflow-hidden shrink-0">
            <button
              type="button"
              onClick={() => setZoomScale((z) => clampZoom(z - 0.25))}
              disabled={actionsDisabled || zoomScale <= MIN_ZOOM}
              aria-label="Dézoomer le cours"
              title="Dézoomer"
              className="min-h-[38px] min-w-[36px] inline-flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-stone-100 dark:hover:bg-white/[0.06] disabled:opacity-35 cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoomScale(1)}
              disabled={actionsDisabled}
              title="Réinitialiser à 100%"
              className="min-h-[38px] px-2 text-xs font-semibold text-slate-700 dark:text-slate-200 tabular-nums hover:bg-stone-100 dark:hover:bg-white/[0.06] cursor-pointer"
            >
              {displayZoomPct}%
            </button>
            <button
              type="button"
              onClick={() => setZoomScale((z) => clampZoom(z + 0.25))}
              disabled={actionsDisabled || zoomScale >= MAX_ZOOM}
              aria-label="Zoomer le cours"
              title="Zoomer (net HD)"
              className="min-h-[38px] min-w-[36px] inline-flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-stone-100 dark:hover:bg-white/[0.06] disabled:opacity-35 cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setZoomScale((z) => (z > 1.15 ? 1 : 1.35))}
            aria-pressed={largeView}
            title="Agrandir le texte de lecture"
            className={`min-h-[40px] inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              largeView
                ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-300 border-rose-300 dark:border-rose-700'
                : 'text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05]'
            }`}
          >
            <Type className="w-3.5 h-3.5" />
            <span>{largeView ? 'A+' : 'A'}</span>
          </button>

          <button
            type="button"
            disabled={actionsDisabled || pendingPrint}
            onClick={handlePrintPdf}
            className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] disabled:opacity-45 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {pendingPrint ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Printer className="w-3.5 h-3.5" />
            )}
            <span>{pendingPrint ? 'Préparation...' : 'Imprimer'}</span>
          </button>

          {onOpenSchemas && (
            <button
              type="button"
              onClick={onOpenSchemas}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.12] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <GitBranch className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
              <span>Schéma</span>
            </button>
          )}

          {onOpenQcm && (
            <button
              type="button"
              onClick={onOpenQcm}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.12] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <CheckSquare className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
              <span>QCM</span>
            </button>
          )}

          <button
            type="button"
            disabled={actionsDisabled}
            onClick={handleDownloadPdf}
            className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-45 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>PDF</span>
          </button>
        </div>
      </div>

      {/* Continuous Notebook Paper Sheet (sharp vector re-render at any zoom + horizontal pan) */}
      <div
        ref={containerRef}
        className="w-full max-w-full"
        data-no-pull-refresh={zoomScale > 1.02 ? 'true' : undefined}
      >
        <div
          ref={scrollBoxRef}
          className="w-full max-w-full overflow-x-auto pb-4 touch-pan-x touch-pan-y"
        >
          <div
            style={{
              width: `${sheetPixelWidth}px`,
              transform: pinchRatio !== 1 ? `scale(${pinchRatio})` : undefined,
              transformOrigin: 'top left',
            }}
            className="mx-auto bg-white border border-[#e5e2dc] dark:border-white/[0.08] rounded-[14px] overflow-hidden shadow-[0_2px_0_0_#f1efe9,0_3px_0_0_#dfdcd4,0_24px_48px_-20px_rgba(24,24,27,0.16),0_4px_12px_-4px_rgba(24,24,27,0.06)] dark:shadow-[0_24px_52px_-20px_rgba(0,0,0,0.78)]"
          >
            {loading ? (
              <div className="py-20 flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
                <Loader2 className="w-5 h-5 animate-spin text-rose-700" />
                <span>
                  {isDownloadingPdf
                    ? 'Téléchargement du cahier PDF depuis le salon...'
                    : 'Chargement du cahier...'}
                </span>
              </div>
            ) : error ? (
              <div className="py-14 px-4 text-center space-y-3">
                <p className="text-sm text-red-700">{error}</p>
                <button
                  type="button"
                  onClick={() => {
                    if (!(pdfData instanceof ArrayBuffer) || pdfData.byteLength === 0) {
                      onRetryDownload?.();
                    } else {
                      setRetryTick((t) => t + 1);
                    }
                  }}
                  className="min-h-[38px] inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Réessayer</span>
                </button>
              </div>
            ) : pdfDoc ? (
              <div className="flex flex-col items-start">
                {Array.from({ length: numPages }, (_, idx) => (
                  <PdfPageCanvas
                    key={idx + 1}
                    pdfDoc={pdfDoc}
                    pageNumber={idx + 1}
                    baseWidth={baseWidth}
                    zoomScale={zoomScale}
                    defaultAspectRatio={defaultAspectRatio}
                    forceRenderAll={forceRenderAll}
                    isFirst={idx === 0}
                    registerPageRef={registerPageRef}
                    onVisibilityScore={handleVisibilityScore}
                    onPageRendered={handlePageRendered}
                  />
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
