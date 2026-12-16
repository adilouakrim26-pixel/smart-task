import { execFile } from 'child_process';
import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

export const MAX_EMBEDDED_FIGURES_PER_LESSON = 12;
export const MAX_EMBEDDED_FIGURES_PER_SECTION = 2;
/** Total base64 data-URL budget per lesson to stay safely under Firestore's 1 MiB document cap */
export const MAX_TOTAL_EMBEDDED_FIGURE_CHARS = 480_000;
const SINGLE_FIGURE_TARGET_BYTES = 40_000;
const SINGLE_FIGURE_HARD_CAP_BYTES = 76_000;

const ALLOWED_INPUT_FORMATS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
  'image/avif': 'avif',
};

function detectImageMagicFormat(buf: Buffer): { fmt: string; mime: string } | null {
  if (buf.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { fmt: 'png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { fmt: 'jpeg', mime: 'image/jpeg' };
  }
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { fmt: 'gif', mime: 'image/gif' };
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { fmt: 'webp', mime: 'image/webp' };
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { fmt: 'bmp', mime: 'image/bmp' };
  }
  // TIFF: II* / MM*
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return { fmt: 'tiff', mime: 'image/tiff' };
  }
  return null;
}

let cachedGsFontmapDir: string | null = null;

function firstExistingFont(candidates: string[]): string | null {
  for (const p of candidates) {
    try {
      if (fsSync.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Builds (once per process) a Ghostscript Fontmap mapping standard PDF Base-14 & URW-35
 * font names to real installed TrueType fonts. Many minimal Linux containers ship dangling
 * URW Type1 symlinks in /usr/share/ghostscript/.../Resource/Font which otherwise cause `gs`
 * to crash with `/invalidfont in /findfont` on any PDF referencing Helvetica/Times/Arial.
 */
async function ensureGhostscriptFontmapDir(): Promise<string | null> {
  if (cachedGsFontmapDir) {
    try {
      await fs.access(path.join(cachedGsFontmapDir, 'Fontmap.GS'));
      return cachedGsFontmapDir;
    } catch {
      cachedGsFontmapDir = null;
    }
  }

  const lib = '/usr/share/fonts/truetype/liberation';
  const dj = '/usr/share/fonts/truetype/dejavu';

  const sans = firstExistingFont([
    `${lib}/LiberationSans-Regular.ttf`,
    `${dj}/DejaVuSans.ttf`,
  ]);
  if (!sans) return null;

  const sansB = firstExistingFont([`${lib}/LiberationSans-Bold.ttf`, `${dj}/DejaVuSans-Bold.ttf`]) || sans;
  const sansI = firstExistingFont([`${lib}/LiberationSans-Italic.ttf`]) || sans;
  const sansBI = firstExistingFont([`${lib}/LiberationSans-BoldItalic.ttf`]) || sansB;
  const sansN = firstExistingFont([`${lib}/LiberationSansNarrow-Regular.ttf`]) || sans;
  const sansNB = firstExistingFont([`${lib}/LiberationSansNarrow-Bold.ttf`]) || sansB;
  const sansNI = firstExistingFont([`${lib}/LiberationSansNarrow-Italic.ttf`]) || sansI;
  const sansNBI = firstExistingFont([`${lib}/LiberationSansNarrow-BoldItalic.ttf`]) || sansBI;

  const serif = firstExistingFont([`${lib}/LiberationSerif-Regular.ttf`, `${dj}/DejaVuSerif.ttf`]) || sans;
  const serifB = firstExistingFont([`${lib}/LiberationSerif-Bold.ttf`, `${dj}/DejaVuSerif-Bold.ttf`]) || serif;
  const serifI = firstExistingFont([`${lib}/LiberationSerif-Italic.ttf`]) || serif;
  const serifBI = firstExistingFont([`${lib}/LiberationSerif-BoldItalic.ttf`]) || serifB;

  const mono = firstExistingFont([`${lib}/LiberationMono-Regular.ttf`, `${dj}/DejaVuSansMono.ttf`]) || sans;
  const monoB = firstExistingFont([`${lib}/LiberationMono-Bold.ttf`, `${dj}/DejaVuSansMono-Bold.ttf`]) || mono;
  const monoI = firstExistingFont([`${lib}/LiberationMono-Italic.ttf`]) || mono;
  const monoBI = firstExistingFont([`${lib}/LiberationMono-BoldItalic.ttf`]) || monoB;

  const sym = firstExistingFont([`${dj}/DejaVuSans.ttf`]) || sans;

  const entries: Array<[string, string]> = [
    ['Helvetica', sans],
    ['Helvetica-Bold', sansB],
    ['Helvetica-Oblique', sansI],
    ['Helvetica-BoldOblique', sansBI],
    ['Helvetica-Narrow', sansN],
    ['Helvetica-Narrow-Bold', sansNB],
    ['Helvetica-Narrow-Oblique', sansNI],
    ['Helvetica-Narrow-BoldOblique', sansNBI],
    ['NimbusSans-Regular', sans],
    ['NimbusSans-Bold', sansB],
    ['NimbusSans-Italic', sansI],
    ['NimbusSans-BoldItalic', sansBI],
    ['NimbusSansNarrow-Regular', sansN],
    ['NimbusSansNarrow-Bold', sansNB],
    ['NimbusSansNarrow-Oblique', sansNI],
    ['NimbusSansNarrow-BoldOblique', sansNBI],
    ['NimbusSanL-Regu', sans],
    ['NimbusSanL-Bold', sansB],
    ['NimbusSanL-ReguItal', sansI],
    ['NimbusSanL-BoldItal', sansBI],
    ['Arial', sans],
    ['Arial-Bold', sansB],
    ['Arial-Italic', sansI],
    ['Arial-BoldItalic', sansBI],
    ['ArialMT', sans],
    ['Arial-BoldMT', sansB],
    ['Arial-ItalicMT', sansI],
    ['Arial-BoldItalicMT', sansBI],
    ['Calibri', sans],
    ['Calibri-Bold', sansB],
    ['Calibri-Italic', sansI],
    ['Calibri-BoldItalic', sansBI],
    ['Verdana', sans],
    ['Verdana-Bold', sansB],
    ['Tahoma', sans],
    ['Tahoma-Bold', sansB],
    ['Times-Roman', serif],
    ['Times-Bold', serifB],
    ['Times-Italic', serifI],
    ['Times-BoldItalic', serifBI],
    ['TimesNewRoman', serif],
    ['TimesNewRomanPSMT', serif],
    ['TimesNewRomanPS-BoldMT', serifB],
    ['TimesNewRomanPS-ItalicMT', serifI],
    ['TimesNewRomanPS-BoldItalicMT', serifBI],
    ['NimbusRoman-Regular', serif],
    ['NimbusRoman-Bold', serifB],
    ['NimbusRoman-Italic', serifI],
    ['NimbusRoman-BoldItalic', serifBI],
    ['Cambria', serif],
    ['Cambria-Bold', serifB],
    ['Georgia', serif],
    ['Georgia-Bold', serifB],
    ['Courier', mono],
    ['Courier-Bold', monoB],
    ['Courier-Oblique', monoI],
    ['Courier-BoldOblique', monoBI],
    ['CourierNew', mono],
    ['CourierNewPSMT', mono],
    ['NimbusMonoPS-Regular', mono],
    ['NimbusMonoPS-Bold', monoB],
    ['NimbusMonoPS-Italic', monoI],
    ['NimbusMonoPS-BoldItalic', monoBI],
    ['Symbol', sym],
    ['SymbolMT', sym],
    ['StandardSymbolsPS', sym],
    ['ZapfDingbats', sym],
    ['D050000L', sym],
    ['URWGothic-Book', sans],
    ['URWGothic-BookOblique', sansI],
    ['URWGothic-Demi', sansB],
    ['URWGothic-DemiOblique', sansBI],
    ['URWBookman-Light', serif],
    ['URWBookman-LightItalic', serifI],
    ['URWBookman-Demi', serifB],
    ['URWBookman-DemiItalic', serifBI],
    ['C059-Roman', serif],
    ['C059-Bold', serifB],
    ['C059-Italic', serifI],
    ['C059-BdIta', serifBI],
    ['P052-Roman', serif],
    ['P052-Bold', serifB],
    ['P052-Italic', serifI],
    ['P052-BoldItalic', serifBI],
    ['Z003-MediumItalic', serifI],
    ['DejaVuSans', sym],
    ['LiberationSans', sans],
    ['DefaultFont', sans],
  ];

  const dir = path.join(os.tmpdir(), 'moncahier-gs-fontmap');
  try {
    await fs.mkdir(dir, { recursive: true });
    const fontmapGs = entries.map(([name, file]) => `/${name} (${file}) ;`).join('\n') + '\n';
    await fs.writeFile(path.join(dir, 'Fontmap.GS'), fontmapGs, 'utf8');
    await fs.writeFile(path.join(dir, 'Fontmap'), '(Fontmap.GS) .runlibfile\n', 'utf8');
    cachedGsFontmapDir = dir;
    return dir;
  } catch {
    return null;
  }
}

async function buildGsFontArgs(): Promise<string[]> {
  const fmDir = await ensureGhostscriptFontmapDir();
  if (!fmDir) return [];
  return [
    `-I${fmDir}`,
    '--permit-file-read=/usr/share/fonts/',
    `--permit-file-read=${fmDir}/`,
    '-sDEFAULTFONT=Helvetica',
    '-sSUBSTFONT=Helvetica',
  ];
}

function runExecFileBuffer(
  cmd: string,
  args: string[],
  input?: Buffer,
  timeoutMs = 8000,
  maxBuffer = 14 * 1024 * 1024
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { encoding: 'buffer', timeout: timeoutMs, maxBuffer },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr ? Buffer.from(stderr).toString('utf8').trim().slice(0, 220) : '';
          const wrapped = detail ? new Error(`${err.message} | ${detail}`) : err;
          reject(wrapped);
          return;
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      }
    );
    child.on('error', reject);
    if (input && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits early on malformed image
      });
      child.stdin.end(input);
    }
  });
}

function getImageStats(
  buf: Buffer,
  formatHint?: string
): Promise<{ width: number; height: number; stdDev: number } | null> {
  const inputSpec = formatHint ? `${formatHint}:-[0]` : '-[0]';
  return runExecFileBuffer(
    'identify',
    ['-format', '%w %h %[fx:standard_deviation]', inputSpec],
    buf,
    5000,
    1024 * 64
  )
    .then((out) => {
      const parts = out.toString('utf8').trim().split(/\s+/);
      const width = Number(parts[0]);
      const height = Number(parts[1]);
      const stdDev = Number(parts[2] ?? '1');
      if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
        return { width, height, stdDev: Number.isFinite(stdDev) ? stdDev : 1 };
      }
      return null;
    })
    .catch(() => null);
}

/**
 * Returns the accurate page count of a PDF (including compressed PDF 1.5+ object streams)
 * using Ghostscript, falling back to regex matching if Ghostscript is unavailable.
 */
export async function getPdfPageCount(pdfBuffer: Buffer): Promise<number> {
  const regexFallback = (): number => {
    const pdfStr = pdfBuffer.toString('latin1');
    const countMatches = pdfStr.match(/\/Type\s*\/Page\b/g);
    return Math.max(1, countMatches ? countMatches.length : 1);
  };

  if (pdfBuffer.byteLength === 0) return 1;
  const tmpPath = path.join(os.tmpdir(), `moncahier-cnt-${crypto.randomUUID()}.pdf`);
  try {
    await fs.writeFile(tmpPath, pdfBuffer);
    const fontArgs = await buildGsFontArgs();
    const out = await runExecFileBuffer(
      'gs',
      [
        '-dSAFER',
        '-dBATCH',
        '-dNOPAUSE',
        '-dQUIET',
        '-dNODISPLAY',
        ...fontArgs,
        `--permit-file-read=${tmpPath}`,
        '-c',
        `(${tmpPath.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')}) (r) file runpdfbegin pdfpagecount = quit`,
      ],
      undefined,
      8000,
      256 * 1024
    );
    const parsed = Number.parseInt(out.toString('utf8').trim().split(/\s+/).pop() || '', 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 2000) {
      return parsed;
    }
    return regexFallback();
  } catch {
    return regexFallback();
  } finally {
    await fs.unlink(tmpPath).catch(() => {});
  }
}

/**
 * Compresses an extracted PPTX/PDF/web diagram into a crisp white-backed JPEG data URL
 * suitable for embedding directly inside Mon Cahier & Polycopié without exceeding
 * Firestore's 1 MiB document size limit. Uses magic-byte auto-detection so MIME mismatches
 * never break compression.
 */
export async function compressFigureToDataUrl(
  rawBuffer: Buffer,
  mimeType: string
): Promise<string | null> {
  if (!rawBuffer || rawBuffer.byteLength < 150) return null;

  const magic = detectImageMagicFormat(rawBuffer);
  const declaredFmt = ALLOWED_INPUT_FORMATS[(mimeType || '').toLowerCase().trim()];
  const effectiveFmt = magic?.fmt || declaredFmt;
  if (!effectiveFmt) return null;

  const stats =
    (await getImageStats(rawBuffer, magic?.fmt)) || (await getImageStats(rawBuffer));
  if (stats) {
    const minSide = Math.min(stats.width, stats.height);
    const maxSide = Math.max(stats.width, stats.height);
    const aspect = maxSide / Math.max(1, minSide);
    // Reject tiny bullet icons (< 56px), ultra-thin decorative divider bars, and completely blank fills
    if (minSide < 56 || aspect > 6.5 || stats.stdDev < 0.0025) {
      return null;
    }
  }

  const attempts: Array<{ maxDim: number; quality: number }> = [
    { maxDim: 680, quality: 72 },
    { maxDim: 540, quality: 58 },
    { maxDim: 440, quality: 48 },
    { maxDim: 380, quality: 42 },
    { maxDim: 320, quality: 38 },
    { maxDim: 280, quality: 34 },
  ];

  // Auto-detect via `-[0]` first (immune to wrong HTTP content-type / file extension),
  // or explicit magic format when detected cleanly.
  const inputSpec = magic ? `${magic.fmt}:-[0]` : '-[0]';

  let best: Buffer | null = null;
  for (const { maxDim, quality } of attempts) {
    try {
      const out = await runExecFileBuffer(
        'convert',
        [
          inputSpec,
          '-auto-orient',
          '-background',
          'white',
          '-alpha',
          'remove',
          '-alpha',
          'off',
          '-strip',
          '-resize',
          `${maxDim}x${maxDim}>`,
          '-sampling-factor',
          '4:2:0',
          '-interlace',
          'Plane',
          '-quality',
          String(quality),
          'jpeg:-',
        ],
        rawBuffer,
        8000,
        8 * 1024 * 1024
      );
      if (out.byteLength > 260) {
        best = out;
        if (out.byteLength <= SINGLE_FIGURE_TARGET_BYTES) {
          break;
        }
      }
    } catch (err) {
      console.warn(
        '[figureExtractor convert failed]',
        err instanceof Error ? err.message.slice(0, 160) : String(err)
      );
      break;
    }
  }

  if (best && best.byteLength <= SINGLE_FIGURE_HARD_CAP_BYTES) {
    return `data:image/jpeg;base64,${best.toString('base64')}`;
  }

  // Last-resort safe pass-through if original bitmap is already compact JPEG/PNG/WebP
  if (
    magic &&
    (magic.mime === 'image/jpeg' || magic.mime === 'image/png' || magic.mime === 'image/webp') &&
    rawBuffer.byteLength <= SINGLE_FIGURE_HARD_CAP_BYTES
  ) {
    return `data:${magic.mime};base64,${rawBuffer.toString('base64')}`;
  }

  return null;
}

export interface PdfFigureCropRequest {
  pageNumber: number;
  /** Normalized bounding box [ymin, xmin, ymax, xmax] in 0..1000 (also tolerates 0..1 floats) */
  box2d: [number, number, number, number];
}

function normalizeBoxTo1000(raw: number[]): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((n) => Number(n));
  if (!nums.every((n) => Number.isFinite(n))) return null;

  let [y1, x1, y2, x2] = nums;
  const maxVal = Math.max(Math.abs(y1), Math.abs(x1), Math.abs(y2), Math.abs(x2));
  // Auto-scale accidental [0..1] float bounding boxes to [0..1000]
  if (maxVal > 0 && maxVal <= 1.01) {
    y1 *= 1000;
    x1 *= 1000;
    y2 *= 1000;
    x2 *= 1000;
  }

  const rawYmin = Math.min(y1, y2);
  const rawYmax = Math.max(y1, y2);
  const rawXmin = Math.min(x1, x2);
  const rawXmax = Math.max(x1, x2);

  const ymin = Math.max(0, Math.min(985, rawYmin));
  const xmin = Math.max(0, Math.min(985, rawXmin));
  const ymax = Math.max(ymin, Math.min(1000, rawYmax));
  const xmax = Math.max(xmin, Math.min(1000, rawXmax));

  return [ymin, xmin, ymax, xmax];
}

async function renderPdfPageToPng(
  tmpPdfPath: string,
  pageNum: number,
  fontArgs: string[]
): Promise<{ png: Buffer; width: number; height: number } | null> {
  const dpiAttempts = [
    { dpi: 135, timeoutMs: 20000 },
    { dpi: 96, timeoutMs: 22000 },
  ];

  for (const { dpi, timeoutMs } of dpiAttempts) {
    const tmpPagePng = path.join(os.tmpdir(), `moncahier-p-${crypto.randomUUID()}.png`);
    try {
      await runExecFileBuffer(
        'gs',
        [
          '-dSAFER',
          '-dBATCH',
          '-dNOPAUSE',
          '-dQUIET',
          ...fontArgs,
          '-sDEVICE=png16m',
          `-r${dpi}`,
          `-dFirstPage=${pageNum}`,
          `-dLastPage=${pageNum}`,
          `-sOutputFile=${tmpPagePng}`,
          tmpPdfPath,
        ],
        undefined,
        timeoutMs,
        2 * 1024 * 1024
      );
      const png = await fs.readFile(tmpPagePng);
      const dims = await getImageStats(png, 'png');
      if (dims && png.byteLength > 500) {
        return { png, ...dims };
      }
    } catch (err) {
      if (dpi === dpiAttempts[dpiAttempts.length - 1].dpi) {
        console.warn(
          `[figureExtractor gs page ${pageNum} failed]`,
          err instanceof Error ? err.message.slice(0, 180) : String(err)
        );
      }
    } finally {
      await fs.unlink(tmpPagePng).catch(() => {});
    }
  }
  return null;
}

/**
 * Renders only the requested PDF pages via Ghostscript (-dSAFER + real TrueType Fontmap)
 * and crops normalized [ymin, xmin, ymax, xmax] (0..1000) diagram boxes into compact JPEG
 * data URLs. Cleans up its temporary PDF file in `finally`.
 */
export async function extractCroppedPdfFigures(
  pdfBuffer: Buffer,
  requests: PdfFigureCropRequest[],
  maxPageNumber: number
): Promise<Array<string | null>> {
  const results: Array<string | null> = requests.map(() => null);
  if (requests.length === 0 || pdfBuffer.byteLength === 0) return results;

  const tmpPath = path.join(os.tmpdir(), `moncahier-pdf-${crypto.randomUUID()}.pdf`);
  const pageCache = new Map<number, { png: Buffer; width: number; height: number } | null>();
  const fontArgs = await buildGsFontArgs();

  try {
    await fs.writeFile(tmpPath, pdfBuffer);

    for (let i = 0; i < requests.length; i++) {
      const req = requests[i];
      const pageNum = Math.floor(Number(req.pageNumber));
      // Compressed PDF 1.5+ object streams may under-report regex page count; let gs -dSAFER enforce real bounds up to 250
      const safeUpperPage = Math.max(250, maxPageNumber + 2);
      if (!Number.isFinite(pageNum) || pageNum < 1 || pageNum > safeUpperPage) {
        continue;
      }

      const normBox = normalizeBoxTo1000(req.box2d);
      if (!normBox) continue;
      const [ymin, xmin, ymax, xmax] = normBox;

      // Skip tiny/invalid boxes
      const hNorm = ymax - ymin;
      const wNorm = xmax - xmin;
      if (hNorm < 65 || wNorm < 85) continue;

      let rendered = pageCache.get(pageNum);
      if (rendered === undefined) {
        rendered = await renderPdfPageToPng(tmpPath, pageNum, fontArgs);
        pageCache.set(pageNum, rendered);
      }

      if (!rendered) continue;

      // Add a tiny 1.5% breathing margin around labels/arrows
      const padY = Math.round(rendered.height * 0.015);
      const padX = Math.round(rendered.width * 0.015);
      const cropX = Math.max(0, Math.round((xmin / 1000) * rendered.width) - padX);
      const cropY = Math.max(0, Math.round((ymin / 1000) * rendered.height) - padY);
      const cropRight = Math.min(rendered.width, Math.round((xmax / 1000) * rendered.width) + padX);
      const cropBottom = Math.min(rendered.height, Math.round((ymax / 1000) * rendered.height) + padY);
      const cropW = cropRight - cropX;
      const cropH = cropBottom - cropY;
      if (cropW < 75 || cropH < 65) continue;

      try {
        const croppedPng = await runExecFileBuffer(
          'convert',
          ['png:-', '-crop', `${cropW}x${cropH}+${cropX}+${cropY}`, '+repage', 'png:-'],
          rendered.png,
          8000,
          14 * 1024 * 1024
        );
        results[i] = await compressFigureToDataUrl(croppedPng, 'image/png');
      } catch (err) {
        console.warn(
          `[figureExtractor crop page ${pageNum} failed]`,
          err instanceof Error ? err.message.slice(0, 160) : String(err)
        );
        results[i] = null;
      }
    }
  } finally {
    await fs.unlink(tmpPath).catch(() => {});
  }

  return results;
}

import { createRequire } from 'module';
const nodeRequire = createRequire(import.meta.url);

/**
 * Extracts per-page UTF-8 text from a PDF buffer.
 * Uses pure-JS Mozilla pdf.js engine (via pdf-parse) first for speed and font immunity,
 * falling back to Ghostscript txtwrite with a real temporary file.
 */
export async function extractPdfText(
  pdfBuffer: Buffer
): Promise<{ pages: string[]; totalPages: number; fullText: string }> {
  if (!pdfBuffer || pdfBuffer.byteLength === 0) {
    return { pages: [], totalPages: 0, fullText: '' };
  }

  // 1. Fast, reliable pure-JS extraction via pdf-parse
  let parserInstance: { getText: () => Promise<any>; destroy?: () => Promise<void> } | null = null;
  try {
    const { PDFParse } = nodeRequire('pdf-parse');
    if (typeof PDFParse === 'function') {
      parserInstance = new PDFParse({ data: new Uint8Array(pdfBuffer) });
      const res = await parserInstance!.getText();
      const rawPages: Array<{ text?: string; num?: number }> = Array.isArray(res?.pages)
        ? res.pages
        : [];
      const pages = rawPages.map((p) =>
        String(p?.text || '')
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
      );
      const rawText = String(res?.text || '').trim();
      const joinedPages = pages.filter(Boolean).join('\n\n').trim();
      const fullText = joinedPages.length >= 60 ? joinedPages : rawText;
      const totalPages = Math.max(1, Number(res?.total) || pages.length || 1);
      if (fullText.length >= 60 || pages.some((p) => p.length >= 30)) {
        return { pages, totalPages, fullText };
      }
    }
  } catch (err) {
    console.warn(
      '[figureExtractor] pdf-parse extraction skipped/failed:',
      err instanceof Error ? err.message : String(err)
    );
  } finally {
    if (parserInstance && typeof parserInstance.destroy === 'function') {
      await parserInstance.destroy().catch(() => {});
    }
  }

  // 2. Ghostscript txtwrite to a temporary file
  const tmpPdf = path.join(os.tmpdir(), `moncahier-txt-in-${crypto.randomUUID()}.pdf`);
  const tmpOut = path.join(os.tmpdir(), `moncahier-txt-out-${crypto.randomUUID()}.txt`);
  const fontArgs = await buildGsFontArgs();
  try {
    await fs.writeFile(tmpPdf, pdfBuffer);
    await runExecFileBuffer(
      'gs',
      [
        '-dSAFER',
        '-dNOPAUSE',
        '-dBATCH',
        '-dQUIET',
        ...fontArgs,
        '-sDEVICE=txtwrite',
        `-sOutputFile=${tmpOut}`,
        tmpPdf,
      ],
      undefined,
      18000,
      16 * 1024 * 1024
    );
    if (fsSync.existsSync(tmpOut)) {
      const raw = await fs.readFile(tmpOut, 'utf8');
      const pages = raw
        .split('\f')
        .map((p) => p.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim());
      while (pages.length > 0 && !pages[pages.length - 1]) pages.pop();
      return { pages, totalPages: Math.max(1, pages.length), fullText: raw.trim() };
    }
  } catch (err) {
    console.warn(
      '[figureExtractor] gs txtwrite attempt failed:',
      err instanceof Error ? err.message.slice(0, 180) : String(err)
    );
  } finally {
    await fs.unlink(tmpPdf).catch(() => {});
    await fs.unlink(tmpOut).catch(() => {});
  }

  return { pages: [], totalPages: 0, fullText: '' };
}

/**
 * Backwards-compatibility wrapper for extractPdfText.
 */
export async function extractPdfTextWithGhostscript(
  pdfBuffer: Buffer
): Promise<{ pages: string[]; totalPages: number }> {
  const res = await extractPdfText(pdfBuffer);
  return { pages: res.pages, totalPages: res.totalPages };
}

/**
 * Renders a range of PDF pages (1-indexed, inclusive) to compact JPEG data URLs
 * for scanned/image-only PDF vision fallback when text extraction yields < 120 chars.
 */
export async function renderPdfPageBatchToJpegDataUrls(
  pdfBuffer: Buffer,
  startPage: number,
  endPage: number
): Promise<Array<{ pageNumber: number; dataUrl: string }>> {
  const results: Array<{ pageNumber: number; dataUrl: string }> = [];
  if (!pdfBuffer || pdfBuffer.byteLength === 0 || endPage < startPage) {
    return results;
  }

  const tmpPath = path.join(os.tmpdir(), `moncahier-vis-${crypto.randomUUID()}.pdf`);
  const fontArgs = await buildGsFontArgs();
  try {
    await fs.writeFile(tmpPath, pdfBuffer);
    for (let pageNum = startPage; pageNum <= endPage; pageNum++) {
      const rendered = await renderPdfPageToPng(tmpPath, pageNum, fontArgs);
      if (!rendered) continue;
      try {
        const jpegBuf = await runExecFileBuffer(
          'convert',
          [
            'png:-',
            '-background',
            'white',
            '-alpha',
            'remove',
            '-alpha',
            'off',
            '-strip',
            '-resize',
            '1100x1100>',
            '-sampling-factor',
            '4:2:0',
            '-quality',
            '74',
            'jpeg:-',
          ],
          rendered.png,
          9000,
          14 * 1024 * 1024
        );
        if (jpegBuf.byteLength > 300) {
          results.push({
            pageNumber: pageNum,
            dataUrl: `data:image/jpeg;base64,${jpegBuf.toString('base64')}`,
          });
        }
      } catch (err) {
        console.warn(
          `[figureExtractor page ${pageNum} jpeg failed]`,
          err instanceof Error ? err.message.slice(0, 160) : String(err)
        );
      }
    }
  } finally {
    await fs.unlink(tmpPath).catch(() => {});
  }

  return results;
}
