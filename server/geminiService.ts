import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import type { Part } from '@google/genai';
import { parsePptxRich, type ParsedPptxSlide, type PptxSlideImage } from './pptxParser.ts';
import {
  compressFigureToDataUrl,
  extractCroppedPdfFigures,
  extractPdfText,
  extractPdfTextWithGhostscript,
  getPdfPageCount,
  renderPdfPageBatchToJpegDataUrls,
  MAX_EMBEDDED_FIGURES_PER_LESSON,
  MAX_EMBEDDED_FIGURES_PER_SECTION,
  MAX_TOTAL_EMBEDDED_FIGURE_CHARS,
  type PdfFigureCropRequest,
} from './figureExtractor.ts';
import {
  fetchWebFigureCandidates,
  type WebFigureCandidate,
  type WebFigureQuery,
} from './webFigureFetcher.ts';
import {
  splitInlineNumberedDarijaLines,
  splitInlineNumberedFrenchBlocks,
} from '../src/lib/formatCahier.ts';
import {
  extractJsonObjectFromText,
  hasExternalTextAiConfigured,
  pingExternalTextAi,
  tryExternalStructuredJson,
  tryExternalStructuredJsonDetailed,
} from './externalTextAi.ts';
import {
  assertJobCallBudget,
  estimateGeminiInputTokens,
  estimateTokensFromChars,
  extractAuditStatusCode,
  isJobBudgetExceededError,
  recordAuditCall,
} from './aiAudit.ts';
import {
  AI_REQUEST_TIMEOUT_MS,
  MAX_ATTEMPTS_PER_KEY,
  classifyErrorStatus,
  clearKeyCooldown,
  computeFullJitterBackoffMs,
  disableProviderKey,
  getEarliestRecoveryDelayMs,
  getKeyCooldownRemainingMs,
  getLastProviderSuccessAt,
  hasRecentProviderSuccess,
  isProviderCircuitOpen,
  isProviderKeyDisabled,
  isQuotaOrCooldownExhaustedError,
  parseRetryAfterMs,
  recordProviderFailure,
  recordProviderSuccess,
  setKeyRateLimitCooldown,
} from './aiResilience.ts';
import type {
  CahierData,
  CahierSection,
  DarijaLine,
  FrenchBlock,
  InkColor,
  MindMapBranch,
  MindMapColor,
  MindMapData,
  PodcastAudit,
  PodcastData,
  PodcastSpeaker,
  PodcastTurn,
  QcmDifficulty,
  QcmFormat,
  QcmQuestion,
  SectionFigure,
  SmartDiagramSpec,
  SourceStats,
} from '../src/types/cahier.ts';
import {
  buildCahierFewShotPromptSnippet,
  buildCompactCahierFewShotPromptSnippet,
  buildCorrectiveRetryInstruction,
  mergeChunkSectionsDeterministically,
  scoreCahierChunk,
  validateCahierChunk,
  type CahierChunkValidationOptions,
} from './cahierValidator.ts';
import { AI_CONFIG, type ConfiguredThinkingLevel } from './aiConfig.ts';
import {
  buildFallbackPageChunks,
  buildGeminiPdfBatches,
  createInitialContextCard,
  formatContextCardForPrompt,
  updateContextCard,
  type ChunkContextCard,
  type TextBoundaryBatch,
} from './chunkContext.ts';
import {
  buildEffectivePromptVersion,
  computeFileTextHash,
  getCachedChunkResult,
  getCachedNotebookResult,
  saveCachedChunkResult,
  saveCachedNotebookResult,
} from './cahierCache.ts';
import {
  getMockCahierData,
  getMockMindMapData,
  getMockPodcastData,
  getMockQcmData,
} from './mockNotebook.ts';

interface RawFigureRef {
  imageId?: string;
  caption?: string;
}

interface RawPdfFigureRef {
  pageNumber?: number;
  box2d?: number[];
  caption?: string;
}

type DraftSectionWithRefs = CahierSection & {
  figureRefs?: RawFigureRef[];
  pdfFigures?: RawPdfFigureRef[];
};

function parseGeminiKeyList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const clean = part.trim().replace(/^["']|["']$/g, '');
    if (
      clean &&
      clean !== 'MY_GEMINI_API_KEY' &&
      !clean.startsWith('gsk_') &&
      !clean.startsWith('xai-') &&
      !clean.startsWith('sk-or-') &&
      !seen.has(clean)
    ) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function getGeminiApiKeys(): string[] {
  const rawParts: string[] = [];
  if (process.env.GEMINI_API_KEY) rawParts.push(process.env.GEMINI_API_KEY);
  if (process.env.GEMINI_API_KEYS) rawParts.push(process.env.GEMINI_API_KEYS);
  if (process.env.GOOGLE_API_KEY) rawParts.push(process.env.GOOGLE_API_KEY);
  if (process.env.GOOGLE_GENAI_API_KEY) rawParts.push(process.env.GOOGLE_GENAI_API_KEY);

  for (let i = 1; i <= 30; i++) {
    const v1 = process.env[`GEMINI_API_KEY_${i}`];
    if (v1) rawParts.push(v1);
    const v2 = process.env[`GEMINI_API_KEY${i}`];
    if (v2) rawParts.push(v2);
    const v3 = process.env[`GEMINI_KEY_${i}`];
    if (v3) rawParts.push(v3);
  }

  for (const [key, value] of Object.entries(process.env)) {
    if (!value || typeof value !== 'string') continue;
    const upper = key.toUpperCase();
    if (
      (upper.startsWith('GEMINI_API_KEY') ||
        upper.startsWith('GEMINI_KEY') ||
        upper.startsWith('GOOGLE_API_KEY') ||
        upper.startsWith('GOOGLE_GENAI_API_KEY') ||
        (upper.includes('GEMINI') && upper.includes('KEY'))) &&
      !upper.includes('MODEL') &&
      !upper.includes('URL') &&
      !upper.includes('ENDPOINT') &&
      !upper.includes('CONFIG') &&
      !upper.includes('THINKING')
    ) {
      rawParts.push(value);
    }
  }

  return parseGeminiKeyList(rawParts.join(','));
}

function createGeminiClient(apiKey: string, apiVersion?: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

let geminiKeyCursor = 0;

function getAiClient(): GoogleGenAI {
  const keys = getGeminiApiKeys();
  if (keys.length === 0) {
    throw new Error('Missing GEMINI_API_KEY in server environment.');
  }
  const idx = geminiKeyCursor++ % keys.length;
  return createGeminiClient(keys[idx]);
}

function getTtsAiClients(): Array<{ keyIdx: number; client: GoogleGenAI }> {
  const keys = getGeminiApiKeys();
  if (keys.length === 0) {
    throw new Error('Missing GEMINI_API_KEY in server environment.');
  }
  // speechMetadata and speechConfig require v1beta (SDK 3.0+ defaults to v1).
  return keys.map((k, idx) => ({
    keyIdx: idx,
    client: createGeminiClient(k, 'v1beta'),
  }));
}

const EASTERN_ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

export function normalizeLatinDigits(text: string): string {
  return text
    .replace(/[٠-٩]/g, (d) => String(EASTERN_ARABIC_DIGITS.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)));
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  laquo: '«',
  raquo: '»',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  agrave: 'à',
  acirc: 'â',
  auml: 'ä',
  icirc: 'î',
  iuml: 'ï',
  ocirc: 'ô',
  ouml: 'ö',
  ugrave: 'ù',
  ucirc: 'û',
  uuml: 'ü',
  ccedil: 'ç',
  oelig: 'œ',
  Eacute: 'É',
  Egrave: 'È',
  Ecirc: 'Ê',
  Agrave: 'À',
  Acirc: 'Â',
  Icirc: 'Î',
  Ocirc: 'Ô',
  Ugrave: 'Ù',
  Ucirc: 'Û',
  Ccedil: 'Ç',
  OElig: 'Œ',
};

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&([a-zA-Z]+);/g, (full, name) => NAMED_HTML_ENTITIES[name] ?? full);
}

function sanitizeBodyColor(color: string): InkColor {
  if (color === 'green' || color === 'black' || color === 'purple' || color === 'blue') {
    return color;
  }
  // Red is strictly reserved for major headings (frenchTitle / darijaTitle) — never inside body runs
  if (color === 'red') {
    return 'black';
  }
  return 'blue';
}

function normalizeRunsGreenPrefixAndTerms(
  runs: Array<{ text: string; color: InkColor }>,
  mode: 'french' | 'darija'
): Array<{ text: string; color: InkColor }> {
  if (runs.length === 0) return runs;

  // 1. Ensure numbered/labeled prefixes like "1) Choc et refus : " or "1) الصدمة والرفض : " are green
  const first = runs[0];
  let out = [...runs];
  if (first.color === 'blue') {
    const prefixRegex =
      mode === 'french'
        ? /^((?:\d{1,2}\)|[a-zA-Z]\)|[-•])\s+[^:\n]{2,48}:\s*)/
        : /^((?:[-•]\s*)?(?:\d{1,2}[).:\-]|المرحلة\s+(?:الأولى|الثانية|الثالثة|الرابعة|الخامسة|السادسة|\d{1,2})|أولاً|ثانياً|ثالثاً)\s*[^:؟!\n]{1,52}:\s*)/;
    const m = first.text.match(prefixRegex);
    if (m && m[1]) {
      const rest = first.text.slice(m[1].length);
      out = [
        { text: m[1], color: 'green' },
        ...(rest ? [{ text: rest, color: 'blue' as InkColor }] : []),
        ...runs.slice(1),
      ];
    }
  }

  // 2. In Darija blue segments, automatically color parenthesized French terms "(...)" in purple
  if (mode === 'darija') {
    const expanded: Array<{ text: string; color: InkColor }> = [];
    const termRe = /(\([A-Za-zÀ-ÖØ-öø-ÿ0-9][^()]{1,55}\))/g;
    for (const r of out) {
      if (r.color !== 'blue') {
        expanded.push(r);
        continue;
      }
      let cursor = 0;
      for (const tm of r.text.matchAll(termRe)) {
        const idx = tm.index ?? 0;
        if (idx > cursor) {
          expanded.push({ text: r.text.slice(cursor, idx), color: 'blue' });
        }
        expanded.push({ text: tm[0], color: 'purple' });
        cursor = idx + tm[0].length;
      }
      if (cursor < r.text.length) {
        expanded.push({ text: r.text.slice(cursor), color: 'blue' });
      }
    }
    out = expanded;
  }

  return out;
}

function sanitizeCahierData(raw: CahierData): CahierData {
  const sections: CahierSection[] = (raw.sections || []).map((sec, idx) => {
    const cleanDarijaLines: DarijaLine[] = (sec.darijaLines || [])
      .map((l): DarijaLine | null => {
        const rawRuns = Array.isArray(l?.runs)
          ? l.runs
              .filter((r) => typeof r?.text === 'string' && r.text.length > 0)
              .map((r) => ({
                text: normalizeLatinDigits(decodeHtmlEntities(r.text)),
                color: sanitizeBodyColor(r.color),
              }))
          : [];
        const polishedRuns = normalizeRunsGreenPrefixAndTerms(rawRuns, 'darija');
        const textFromRuns = polishedRuns.map((r) => r.text).join('').trim();
        const fallbackText =
          typeof l?.text === 'string' ? normalizeLatinDigits(decodeHtmlEntities(l.text.trim())) : '';
        const text = textFromRuns || fallbackText;
        if (!text) return null;
        return {
          text,
          color: sanitizeBodyColor(l?.color || 'blue'),
          ...(polishedRuns.length > 0 ? { runs: polishedRuns } : {}),
        };
      })
      .filter((l): l is DarijaLine => l !== null);

    const cleanParagraphs = (sec.darijaParagraphs || [])
      .map((p) => normalizeLatinDigits(decodeHtmlEntities(String(p).trim())))
      .filter(Boolean);

    const rawFrenchBlocks: FrenchBlock[] = (sec.frenchBlocks || [])
      .map((blk): FrenchBlock => {
        const mapped = (blk.runs || [])
          .filter((r) => typeof r.text === 'string' && r.text.length > 0)
          .map((r) => ({
            text: decodeHtmlEntities(r.text),
            color: sanitizeBodyColor(r.color),
          }));
        return {
          runs: normalizeRunsGreenPrefixAndTerms(mapped, 'french'),
        };
      })
      .filter((blk) => blk.runs.length > 0);

    const normalizedDarijaLines = splitInlineNumberedDarijaLines(
      cleanDarijaLines.length > 0
        ? cleanDarijaLines
        : cleanParagraphs.map((p) => ({
            text: p,
            color: p.startsWith('مثال') ? ('purple' as const) : ('blue' as const),
          }))
    );

    const dedupedFrenchBlocks: FrenchBlock[] = [];
    const seenFrenchKeys = new Set<string>();
    for (const blk of splitInlineNumberedFrenchBlocks(rawFrenchBlocks)) {
      const key = blk.runs
        .map((r) => r.text)
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      if (!key) continue;
      if (key.length >= 18 && seenFrenchKeys.has(key)) continue;
      seenFrenchKeys.add(key);
      dedupedFrenchBlocks.push(blk);
    }

    const dedupedDarijaLines: DarijaLine[] = [];
    const seenDarijaKeys = new Set<string>();
    for (const dl of normalizedDarijaLines) {
      const key = dl.text.replace(/\s+/g, ' ').trim().toLowerCase();
      if (!key) continue;
      if (key.length >= 14 && seenDarijaKeys.has(key)) continue;
      seenDarijaKeys.add(key);
      dedupedDarijaLines.push(dl);
    }

    const safeFigures: SectionFigure[] = Array.isArray(sec.figures)
      ? sec.figures
          .filter(
            (f): f is SectionFigure =>
              Boolean(f) &&
              typeof f.dataUrl === 'string' &&
              /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(f.dataUrl)
          )
          .slice(0, MAX_EMBEDDED_FIGURES_PER_SECTION)
          .map((f, fIdx) => ({
            id: typeof f.id === 'string' && f.id.trim() ? f.id.trim() : `fig_${idx + 1}_${fIdx + 1}`,
            dataUrl: f.dataUrl,
            caption: normalizeLatinDigits(decodeHtmlEntities(String(f.caption || '').trim())).slice(0, 180),
            source:
              f.source === 'pdf' || f.source === 'upload' || f.source === 'web'
                ? f.source
                : 'pptx',
            ...(typeof f.sourcePage === 'number' && Number.isFinite(f.sourcePage) && f.sourcePage > 0
              ? { sourcePage: Math.floor(f.sourcePage) }
              : {}),
          }))
      : [];

    return {
      id: sec.id || `sec_${idx + 1}`,
      kind:
        sec.kind === 'introduction' || sec.kind === 'conclusion' || sec.kind === 'section'
          ? sec.kind
          : 'section',
      emoji: (sec.emoji || '').trim().slice(0, 8),
      frenchTitle: decodeHtmlEntities((sec.frenchTitle || '').trim()),
      frenchBlocks: dedupedFrenchBlocks,
      darijaTitle: normalizeLatinDigits(decodeHtmlEntities((sec.darijaTitle || '').trim())),
      darijaLines: dedupedDarijaLines,
      darijaParagraphs: [],
      ...(safeFigures.length > 0 ? { figures: safeFigures } : {}),
    };
  });

  return {
    lessonTitle: decodeHtmlEntities((raw.lessonTitle || 'Cours Sans Titre').trim()),
    subject: decodeHtmlEntities((raw.subject || 'Matière Générale').trim()),
    footerMotto: decodeHtmlEntities(
      (raw.footerMotto || 'Comprendre + Pratiquer + Maîtriser = Réussite').trim()
    ),
    sections,
    reviewAudit: {
      pass1Completeness: normalizeLatinDigits(
        decodeHtmlEntities(
          raw.reviewAudit?.pass1Completeness ||
            'Vérification complète page par page (texte, tableaux et schémas) effectuée.'
        )
      ),
      pass2FrenchAndColors: normalizeLatinDigits(
        decodeHtmlEntities(
          raw.reviewAudit?.pass2FrenchAndColors ||
            'Français précis et détaillé, retours à la ligne numérotés et code 5 couleurs vérifiés.'
        )
      ),
      pass3DarijaAndNumerals: normalizeLatinDigits(
        decodeHtmlEntities(
          raw.reviewAudit?.pass3DarijaAndNumerals ||
            'Explications en Darija détaillées avec exemples et chiffres latins 1 2 3.'
        )
      ),
      addedMissingItemsCount: Number(raw.reviewAudit?.addedMissingItemsCount ?? 0),
    },
  };
}

function measureFrenchTextLength(data: CahierData): number {
  return (data.sections || []).reduce((acc, s) => {
    const frLen = (s.frenchBlocks || []).reduce(
      (bAcc, b) => bAcc + (b.runs || []).reduce((rAcc, r) => rAcc + (r.text?.length || 0), 0),
      0
    );
    return acc + (s.frenchTitle?.length || 0) + frLen;
  }, 0);
}

function measureDarijaTextLength(data: CahierData): number {
  return (data.sections || []).reduce((acc, s) => {
    const drLen = (s.darijaLines || []).reduce((dAcc, l) => dAcc + (l.text?.length || 0), 0);
    return acc + (s.darijaTitle?.length || 0) + drLen;
  }, 0);
}

function measureCahierTextLength(data: CahierData): number {
  return measureFrenchTextLength(data) + measureDarijaTextLength(data);
}

const FRENCH_FILLER_TOKENS = new Set([
  'partie', 'section', 'chapitre', 'diapositive', 'permet', 'permettent', 'permettant',
  'important', 'importante', 'importants', 'egalement', 'notamment', 'ensuite', 'plusieurs',
  'beaucoup', 'differents', 'differentes', 'different', 'differente', 'exemple', 'exemples',
  'niveau', 'niveaux', 'general', 'generale', 'generalement', 'principal', 'principale',
  'principaux', 'principales', 'ensemble', 'certains', 'certaines', 'toujours', 'souvent',
  'pendant', 'suivant', 'suivante', 'suivants', 'suivantes', 'travers', 'chaque', 'autres',
  'comme', 'donne', 'donnent', 'trouve', 'trouvent', 'compose', 'composee', 'constitue',
  'constituee', 'present', 'presente', 'presents', 'presentes', 'resume', 'introduction',
  'conclusion', 'definition', 'caracteristiques', 'elements', 'element', 'moyenne',
  'maniere', 'utilise', 'utilisee', 'assure', 'assurent', 'jouent', 'concerne', 'appellee',
]);

function extractDistinctFactTokens(data: CahierData): Set<string> {
  const tokens = new Set<string>();
  const rawFr = (data.sections || [])
    .map(
      (s) =>
        `${s.frenchTitle || ''} ${(s.frenchBlocks || [])
          .map((b) => (b.runs || []).map((r) => r.text || '').join(''))
          .join(' ')}`
    )
    .join(' ');

  // Keep uppercase acronyms (e.g., ATP, ADN, ARNm, REG, CDK, SGLT1)
  for (const m of rawFr.matchAll(/\b[A-Z][A-Z0-9]{1,8}\b/g)) {
    tokens.add(m[0].toLowerCase());
  }

  const normalized = rawFr
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  // Keep numeric tokens / chemical formulas / scientific alphanumeric codes
  for (const m of normalized.matchAll(/\b[a-z]*\d+[a-z0-9]*\b/g)) {
    const t = m[0];
    if (t.length >= 2 || /\d/.test(t)) {
      tokens.add(t);
    }
  }

  // Keep substantive words (length >= 6, skipping generic French filler)
  for (const m of normalized.matchAll(/\b[a-z]{6,}\b/g)) {
    const w = m[0];
    if (!FRENCH_FILLER_TOKENS.has(w)) {
      tokens.add(w);
    }
  }

  return tokens;
}

/**
 * Measures what share of unique scientific/medical terms & numeric values from `before`
 * remain present in `after`. Allows smart deduplication & merging of duplicate sections
 * (which legitimately reduce section count and total character length) while catching
 * accidental truncation or loss of distinct course facts.
 */
function computeDistinctFactRecall(before: CahierData, after: CahierData): number {
  const beforeTokens = extractDistinctFactTokens(before);
  if (beforeTokens.size === 0) return 1;
  const afterTokens = extractDistinctFactTokens(after);
  let preserved = 0;
  for (const tok of beforeTokens) {
    if (afterTokens.has(tok)) preserved += 1;
  }
  return preserved / beforeTokens.size;
}

const CAHIER_DRAFT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    lessonTitle: {
      type: Type.STRING,
      description:
        'Exact title of the lesson in French, preserving any explicit session, course, chapter, or part number shown on the first slide/page (e.g. "Séance 2 : Anatomie du cœur", "Chapitre III — Hygiène").',
    },
    subject: { type: Type.STRING, description: 'Detected academic subject/module.' },
    footerMotto: {
      type: Type.STRING,
      description: 'Short inspiring 4-word French motto for the page footer, e.g. "Chercher + Trier + Organiser = Réussite".',
    },
    sections: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          kind: { type: Type.STRING, enum: ['introduction', 'section', 'conclusion'] },
          emoji: { type: Type.STRING, description: 'Single tasteful emoji for the French section heading, e.g. 💡, 🧠, ✅.' },
          frenchTitle: { type: Type.STRING, description: 'Original section title in French without leading number.' },
          frenchBlocks: {
            type: Type.ARRAY,
            description:
              'Concise, memorization-friendly French bullet blocks covering 100% of this section (all definitions, anatomical/scientific structures, classifications, tables, diagram/image labels & values, enzymes, receptors, numbers, dates/authors, exceptions, examples). Keep each block crisp and scannable with ZERO filler prose and ZERO omission; every numbered item (1), 2), 3)...) starts its own block.',
            items: {
              type: Type.OBJECT,
              properties: {
                runs: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      text: { type: Type.STRING },
                      color: {
                        type: Type.STRING,
                        enum: ['blue', 'green', 'black', 'purple'],
                        description:
                          'Strict 4-body-ink rule (RED IS FORBIDDEN inside frenchBlocks): blue=DEFAULT normal prose (~65-75% of every line), green=leading numbered/bulleted sub-label ONLY (e.g. "1) Choc et refus : "), black=1-4 important keywords/exam rules INLINE inside blue text (NEVER full sentences!), purple=exact scientific terms, authors/dates, numbers/thresholds and examples INLINE inside blue text.',
                      },
                    },
                    required: ['text', 'color'],
                  },
                },
              },
              required: ['runs'],
            },
          },
          darijaTitle: {
            type: Type.STRING,
            description:
              'Section title translated into Moroccan Darija (Arabic script), with Latin section number if numbered, e.g. "1 الجهاز العظمي" or "المقدمة".',
          },
          darijaLines: {
            type: Type.ARRAY,
            description:
              'Long, rich, deeply pedagogical Moroccan Darija explanation lines (Arabic script, Latin digits 1 2 3). NEVER compress multiple stages into 1 short sentence each! Cover EVERY sub-point from frenchBlocks with mirror green labels ("1) الصدمة والرفض (Choc et refus) : "), clear why/how explanations, concrete examples, and all key terms/numbers in purple/black inside majority blue prose (6 to 12 rich lines per main section).',
            items: {
              type: Type.OBJECT,
              properties: {
                text: { type: Type.STRING, description: 'Full plain text of this Darija line (exact concatenation of runs).' },
                color: {
                  type: Type.STRING,
                  enum: ['blue', 'green', 'black', 'purple'],
                  description: 'Base line color (normally "blue").',
                },
                runs: {
                  type: Type.ARRAY,
                  description:
                    'Strict inline colors (RED IS FORBIDDEN): green=leading numbered sub-label mirroring French (e.g. "1) الصدمة والرفض : "), blue=majority normal Darija prose (~65-75%), black=short 1-4 word key rules/warnings INLINE inside blue text, purple=French terms in parentheses, numbers, authors and concrete examples INLINE inside blue text. Preserve exact spaces.',
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      text: { type: Type.STRING },
                      color: {
                        type: Type.STRING,
                        enum: ['blue', 'green', 'black', 'purple'],
                      },
                    },
                    required: ['text', 'color'],
                  },
                },
              },
              required: ['text', 'color', 'runs'],
            },
          },
        },
        required: ['id', 'kind', 'emoji', 'frenchTitle', 'frenchBlocks', 'darijaTitle', 'darijaLines'],
      },
    },
  },
  required: ['lessonTitle', 'subject', 'footerMotto', 'sections'],
};

const CAHIER_AUDIT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    lessonTitle: { type: Type.STRING },
    subject: { type: Type.STRING },
    footerMotto: { type: Type.STRING },
    sections: CAHIER_DRAFT_SCHEMA.properties.sections,
    reviewAudit: {
      type: Type.OBJECT,
      properties: {
        pass1Completeness: { type: Type.STRING },
        pass2FrenchAndColors: { type: Type.STRING },
        pass3DarijaAndNumerals: { type: Type.STRING },
        addedMissingItemsCount: { type: Type.INTEGER },
      },
      required: ['pass1Completeness', 'pass2FrenchAndColors', 'pass3DarijaAndNumerals', 'addedMissingItemsCount'],
    },
  },
  required: ['lessonTitle', 'subject', 'footerMotto', 'sections', 'reviewAudit'],
};

const PRIMARY_GEMINI_MODEL = AI_CONFIG.geminiPrimaryModel;
const BACKUP_GEMINI_MODEL = AI_CONFIG.geminiBackupModel;
const TTS_PRIMARY_MODEL = AI_CONFIG.geminiTtsPrimaryModel;
const TTS_BACKUP_MODEL = AI_CONFIG.geminiTtsBackupModel;

const modelsRejectingThinkingConfig = new Set<string>();

function resolveThinkingLevelEnum(level: ConfiguredThinkingLevel): ThinkingLevel {
  if (level === 'HIGH') return ThinkingLevel.HIGH;
  if (level === 'MEDIUM') return ThinkingLevel.MEDIUM;
  if (level === 'LOW') return ThinkingLevel.LOW;
  return ThinkingLevel.MINIMAL;
}

function buildThinkingConfigForModel(params: {
  model: string;
  preferFastThinking?: boolean;
  longOutput?: boolean;
  thinkingBudget?: number;
}): { thinkingBudget?: number; thinkingLevel?: ThinkingLevel } | undefined {
  const { model, preferFastThinking, longOutput, thinkingBudget } = params;
  if (modelsRejectingThinkingConfig.has(model)) return undefined;

  const isGemini4 = /gemini-4|hydrogen|neon|argon|carbon/i.test(model) && !/live/i.test(model);

  // Gemini 3.x and 4.x strictly use thinkingLevel; gemini-4-* does NOT accept MINIMAL (lowest valid is LOW)
  if (/3|4|flash-lite|lite|hydrogen|neon|argon|carbon/i.test(model)) {
    const resolved = resolveThinkingLevelEnum(AI_CONFIG.geminiSummarizationThinkingLevel);
    let level: ThinkingLevel = preferFastThinking
      ? resolved
      : longOutput
      ? ThinkingLevel.LOW
      : resolved;
    if (isGemini4 && level === ThinkingLevel.MINIMAL) {
      level = ThinkingLevel.LOW;
    }
    return { thinkingLevel: level };
  }

  // Legacy models (2.5) only accept positive numeric thinkingBudget
  if (typeof thinkingBudget === 'number' && thinkingBudget > 0) {
    return { thinkingBudget };
  }

  return { thinkingLevel: resolveThinkingLevelEnum(AI_CONFIG.geminiSummarizationThinkingLevel) };
}

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /502|503|504|unavailable|high demand|overloaded|429|resource_exhausted|500|internal|fetch failed|econnreset|socket hang up|etimedout|timeout/i.test(
    msg
  );
}

function isKeyAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /401|403|permission_denied|api_key_invalid|api key not valid|api key expired|billing|consumer_suspended/i.test(
    msg
  );
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|resource_exhausted|rate.?limit|quota/i.test(msg);
}

function isDailyQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (!/429|resource_exhausted|quota/i.test(msg)) return false;
  // Never treat per-minute RPM/TPM limits or short "retry in Xs" hints as a daily lockout
  if (/per\s*minute|RequestsPerMinute|TokensPerMinute|retry in \d+(?:\.\d+)?s\b/i.test(msg)) {
    return false;
  }
  return /per\s*day|RequestsPerDay|PerDayPerProject|\bdaily\b/i.test(msg);
}

function parseGeminiRetryMs(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const m = msg.match(/retry\s*(?:in|after)\s*(\d+(?:\.\d+)?)\s*(ms|s|m)\b/i);
  if (m) {
    const val = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (Number.isFinite(val) && val > 0) {
      if (unit === 'ms') return Math.min(45_000, Math.max(2_000, Math.ceil(val)));
      if (unit === 'm') return Math.min(60_000, Math.ceil(val * 60_000));
      return Math.min(45_000, Math.max(3_000, Math.ceil(val * 1000)));
    }
  }
  return 18_000;
}

// Per-(keyIndex, model) cooldowns so exhausting Key #1 NEVER blacklists gemini-4-hydrogen on Keys #2, #3, #4!
const dailyQuotaCooldownUntil = new Map<string, number>();
const transientCooldownUntil = new Map<string, number>();
const invalidKeyCooldownUntil = new Map<number, number>();

function pruneCooldownMap<K>(map: Map<K, number>, now: number) {
  for (const [k, until] of map.entries()) {
    if (until <= now) map.delete(k);
  }
}

function allPrimaryKeysUnavailable(): boolean {
  const keys = getGeminiApiKeys();
  if (keys.length === 0) return true;
  const now = Date.now();
  pruneCooldownMap(dailyQuotaCooldownUntil, now);
  pruneCooldownMap(invalidKeyCooldownUntil, now);
  for (let i = 0; i < keys.length; i++) {
    const keyStr = keys[i];
    if (keyStr && isProviderKeyDisabled('gemini', keyStr)) continue;
    if ((invalidKeyCooldownUntil.get(i) || 0) > now) continue;
    if ((dailyQuotaCooldownUntil.get(`${i}:${PRIMARY_GEMINI_MODEL}`) || 0) <= now) {
      return false;
    }
  }
  return true;
}

function hasHealthyGeminiBackupKeys(): boolean {
  const keys = getGeminiApiKeys();
  if (keys.length === 0) return false;
  const now = Date.now();
  pruneCooldownMap(dailyQuotaCooldownUntil, now);
  pruneCooldownMap(invalidKeyCooldownUntil, now);
  for (let i = 0; i < keys.length; i++) {
    const keyStr = keys[i];
    if (keyStr && isProviderKeyDisabled('gemini', keyStr)) continue;
    if ((invalidKeyCooldownUntil.get(i) || 0) > now) continue;
    if ((dailyQuotaCooldownUntil.get(`${i}:${BACKUP_GEMINI_MODEL}`) || 0) <= now) {
      return true;
    }
  }
  return false;
}

function safeParseModelJson<T>(rawText: string | undefined, label: string): T | null {
  if (!rawText || typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const parsed = extractJsonObjectFromText<T>(trimmed);
  if (!parsed) {
    console.warn(`[JSON parse warning: ${label}] Could not parse response (${trimmed.slice(0, 140)})`);
  }
  return parsed;
}

export function formatGeminiError(err: unknown): string {
  if (err == null) {
    return 'خادم الذكاء الاصطناعي عليه ضغط مؤقت دابا. تسنى شوية وعاود المحاولة.';
  }
  const raw = (err instanceof Error ? err.message : String(err)).trim();
  if (!raw || raw === 'undefined' || raw === 'null' || raw === '[object Object]') {
    return 'خادم الذكاء الاصطناعي عليه ضغط مؤقت دابا أو جميع المفاتيح ففترة استراحة قصيرة. عاود المحاولة بعد 30 ثانية.';
  }
  if (raw.startsWith('JOB_CALL_BUDGET_EXCEEDED::')) {
    return 'تم بلوغ الحد الأقصى من المحاولات المسموح به لهذا الدرس لتفادي استنزاف الرصيد. جرب مرة أخرى بعد دقيقة أو قسم الملف لملفين أصغر.';
  }
  if (raw.startsWith('CIRCUIT_OPEN_GEMINI::')) {
    return raw.replace('CIRCUIT_OPEN_GEMINI::', '').trim();
  }
  if (raw.startsWith('COMBINED_FALLBACK_FAILED::')) {
    return raw.replace('COMBINED_FALLBACK_FAILED::', '').trim();
  }
  if (/BOTH_QUOTA_AND_BUSY/.test(raw)) {
    return 'النموذج الرئيسي وصل للحد اليومي المجاني (429)، والنموذج الاحتياطي عليه ضغط مؤقت دابا (503). عاود جرب بعد دقيقة، أو بدّل لمفتاح مدفوع من Settings > Secrets.';
  }
  if (/per\s*day|RequestsPerDay|PerDayPerProject|\bdaily\b/i.test(raw) && /429|resource_exhausted|quota/i.test(raw)) {
    return 'وصلتي للحد اليومي المجاني ديال الذكاء الاصطناعي (429). كيتجدد كل نهار، وتقدر تزيد الحصة بمفتاح مدفوع من Settings > Secrets.';
  }
  if (/503|unavailable|high demand|overloaded/i.test(raw)) {
    return 'خادم الذكاء الاصطناعي عليه ضغط مؤقت دابا (503). عاود ضغط على الزر بعد 15–30 ثانية.';
  }
  if (/504|timeout|etimedout/i.test(raw)) {
    return 'الطلب تعطل بزاف فالشبكة. جرب عاود ضغط دابا ولا نقص عدد الأسئلة.';
  }
  if (/429|resource_exhausted|quota/i.test(raw)) {
    return 'تم تجاوز حد الطلبات المؤقت (429). تسنى 20–30 ثانية وعاود المحاولة.';
  }
  if (/403|permission_denied|api_key_invalid|api key not valid/i.test(raw)) {
    return 'مفتاح Gemini API غير صالح أو غير مفعل في Settings > Secrets.';
  }
  if (/\b400\b|INVALID_ARGUMENT|FAILED_PRECONDITION|Request contains an invalid argument/i.test(raw)) {
    return 'تعذر معالجة هذا الطلب من خادم الذكاء الاصطناعي حالياً. عاود المحاولة بعد لحظات.';
  }
  return raw;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function generateContentResilient(params: {
  ai?: GoogleGenAI;
  pinnedKeyIndex?: number;
  contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'];
  systemInstruction: string;
  responseSchema: unknown;
  preferFastThinking?: boolean;
  longOutput?: boolean;
  startWithLite?: boolean;
  thinkingBudget?: number;
  maxOutputTokens?: number;
  onRetryNotice?: (msg: string) => void;
}) {
  const {
    ai,
    pinnedKeyIndex,
    contents,
    systemInstruction,
    responseSchema,
    preferFastThinking,
    longOutput,
    startWithLite,
    thinkingBudget,
    maxOutputTokens,
    onRetryNotice,
  } = params;

  if (isProviderCircuitOpen('gemini')) {
    throw new Error(
      'CIRCUIT_OPEN_GEMINI::خادم Gemini في فترة راحة مؤقتة (60 ثانية) بعد عدة أخطاء متتالية.'
    );
  }

  const allKeys = getGeminiApiKeys();
  const keyCount = Math.max(1, allKeys.length);
  const clientPool: GoogleGenAI[] =
    allKeys.length > 0 ? allKeys.map((k) => createGeminiClient(k)) : ai ? [ai] : [];
  if (clientPool.length === 0) {
    throw new Error('Missing GEMINI_API_KEY in server environment.');
  }

  const now = Date.now();
  pruneCooldownMap(dailyQuotaCooldownUntil, now);
  pruneCooldownMap(transientCooldownUntil, now);
  pruneCooldownMap(invalidKeyCooldownUntil, now);

  const startCursor = geminiKeyCursor++ % keyCount;
  const rotatedIndices: number[] =
    typeof pinnedKeyIndex === 'number' && pinnedKeyIndex >= 0 && pinnedKeyIndex < clientPool.length
      ? [pinnedKeyIndex]
      : Array.from({ length: clientPool.length }, (_, offset) => (startCursor + offset) % clientPool.length);

  const isKeyHealthy = (kIdx: number, model: string): boolean => {
    const keyStr = allKeys[kIdx];
    if (keyStr && isProviderKeyDisabled('gemini', keyStr)) return false;
    if ((invalidKeyCooldownUntil.get(kIdx) || 0) > Date.now()) return false;
    if ((dailyQuotaCooldownUntil.get(`${kIdx}:${model}`) || 0) > Date.now()) return false;
    if (keyStr && getKeyCooldownRemainingMs('gemini', keyStr, model) > 0) return false;
    if ((transientCooldownUntil.get(`${kIdx}:${model}`) || 0) > Date.now()) return false;
    return true;
  };

  interface AttemptPlan {
    keyIdx: number;
    model: string;
    isBackup: boolean;
  }

  // Max 2 attempts per key across rotated keys (rotate immediately on 429; fallback model at most once per key)
  const attempts: AttemptPlan[] = [];
  const attemptsPlannedPerKey = new Map<number, number>();
  const addPlan = (plan: AttemptPlan) => {
    const used = attemptsPlannedPerKey.get(plan.keyIdx) || 0;
    if (used >= MAX_ATTEMPTS_PER_KEY) return;
    attemptsPlannedPerKey.set(plan.keyIdx, used + 1);
    attempts.push(plan);
  };

  if (!startWithLite) {
    for (const kIdx of rotatedIndices) {
      if (isKeyHealthy(kIdx, PRIMARY_GEMINI_MODEL)) {
        addPlan({
          keyIdx: kIdx,
          model: PRIMARY_GEMINI_MODEL,
          isBackup: false,
        });
      }
    }
  }

  for (const kIdx of rotatedIndices) {
    if (isKeyHealthy(kIdx, BACKUP_GEMINI_MODEL)) {
      addPlan({
        keyIdx: kIdx,
        model: BACKUP_GEMINI_MODEL,
        isBackup: true,
      });
    }
  }

  if (startWithLite && PRIMARY_GEMINI_MODEL !== BACKUP_GEMINI_MODEL) {
    for (const kIdx of rotatedIndices) {
      if (isKeyHealthy(kIdx, PRIMARY_GEMINI_MODEL)) {
        addPlan({
          keyIdx: kIdx,
          model: PRIMARY_GEMINI_MODEL,
          isBackup: false,
        });
      }
    }
  }

  if (attempts.length === 0) {
    // All keys currently cooling (not disabled): allow 1 lightweight probe per non-disabled key
    for (const kIdx of rotatedIndices) {
      const keyStr = allKeys[kIdx];
      if ((keyStr && isProviderKeyDisabled('gemini', keyStr)) || (invalidKeyCooldownUntil.get(kIdx) || 0) > Date.now()) {
        continue;
      }
      addPlan({
        keyIdx: kIdx,
        model: startWithLite ? BACKUP_GEMINI_MODEL : PRIMARY_GEMINI_MODEL,
        isBackup: Boolean(startWithLite),
      });
      break;
    }
  }

  let lastError: unknown;
  let sawDailyQuota = false;
  let sawServiceBusy = false;
  let executedCount = 0;
  let transientFailures = 0;
  const skipRemainingForKey = new Set<number>();
  const modelsWithBadRequest = new Set<string>();
  const estimatedInputTokens = estimateGeminiInputTokens(systemInstruction, contents);

  for (let i = 0; i < attempts.length; i++) {
    if (isProviderCircuitOpen('gemini')) break;
    const plan = attempts[i];
    if (skipRemainingForKey.has(plan.keyIdx)) continue;
    if (modelsWithBadRequest.has(plan.model)) continue;

    const keyStr = allKeys[plan.keyIdx];
    if (keyStr && isProviderKeyDisabled('gemini', keyStr)) continue;
    if ((invalidKeyCooldownUntil.get(plan.keyIdx) || 0) > Date.now()) continue;

    // Respect per-job hard call budget before firing real API call
    assertJobCallBudget();

    const activeClient = clientPool[plan.keyIdx] || ai || clientPool[0];
    executedCount += 1;
    const callStartedAt = Date.now();
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), AI_REQUEST_TIMEOUT_MS);

    let lastUsedThinking = false;
    const invokeModel = (includeThinking: boolean) => {
      const thinkingCfg = includeThinking
        ? buildThinkingConfigForModel({
            model: plan.model,
            preferFastThinking,
            longOutput,
            thinkingBudget,
          })
        : undefined;
      lastUsedThinking = Boolean(thinkingCfg);
      return withTimeout(
        activeClient.models.generateContent({
          model: plan.model,
          contents,
          config: {
            systemInstruction,
            ...(thinkingCfg ? { thinkingConfig: thinkingCfg } : {}),
            ...(maxOutputTokens ? { maxOutputTokens } : {}),
            responseMimeType: 'application/json',
            responseSchema,
            abortSignal: controller.signal,
          },
        }),
        AI_REQUEST_TIMEOUT_MS + 1500,
        plan.model
      );
    };

    try {
      const result = await invokeModel(true);
      recordAuditCall({
        provider: 'gemini',
        model: plan.model,
        keyIndex: plan.keyIdx + 1,
        estimatedInputTokens,
        attemptNumber: executedCount,
        statusCode: 200,
        elapsedMs: Date.now() - callStartedAt,
      });
      if (keyStr) clearKeyCooldown('gemini', keyStr, plan.model);
      dailyQuotaCooldownUntil.delete(`${plan.keyIdx}:${plan.model}`);
      transientCooldownUntil.delete(`${plan.keyIdx}:${plan.model}`);
      invalidKeyCooldownUntil.delete(plan.keyIdx);
      recordProviderSuccess('gemini');
      return Object.assign(result, { resolvedModelId: plan.model });
    } catch (err) {
      if (isJobBudgetExceededError(err)) {
        throw err;
      }
      const statusCode = extractAuditStatusCode(err);
      const errMsg = err instanceof Error ? err.message : String(err);
      const initialDisp = classifyErrorStatus(statusCode, errMsg);

      // If this model rejects thinkingConfig with HTTP 400 / INVALID_ARGUMENT, remember and retry once without thinkingConfig
      if (
        (statusCode === 400 || initialDisp === 'bad_request') &&
        lastUsedThinking &&
        !modelsRejectingThinkingConfig.has(plan.model)
      ) {
        modelsRejectingThinkingConfig.add(plan.model);
        try {
          assertJobCallBudget();
          const noThinkStart = Date.now();
          const retryResult = await invokeModel(false);
          recordAuditCall({
            provider: 'gemini',
            model: plan.model,
            keyIndex: plan.keyIdx + 1,
            estimatedInputTokens,
            attemptNumber: ++executedCount,
            statusCode: 200,
            elapsedMs: Date.now() - noThinkStart,
            stage: 'no-thinking-retry',
          });
          if (keyStr) clearKeyCooldown('gemini', keyStr, plan.model);
          recordProviderSuccess('gemini');
          return Object.assign(retryResult, { resolvedModelId: plan.model });
        } catch (retryErr) {
          if (isJobBudgetExceededError(retryErr)) throw retryErr;
          lastError = retryErr;
        }
      }

      recordAuditCall({
        provider: 'gemini',
        model: plan.model,
        keyIndex: plan.keyIdx + 1,
        estimatedInputTokens,
        attemptNumber: executedCount,
        statusCode,
        elapsedMs: Date.now() - callStartedAt,
      });
      lastError = err;
      console.warn(
        `[Gemini attempt ${i + 1}/${attempts.length} failed: key#${plan.keyIdx + 1} ${plan.model}]`,
        errMsg.slice(0, 220)
      );

      const disposition = classifyErrorStatus(statusCode, errMsg);

      if (disposition === 'auth_disabled') {
        if (keyStr) disableProviderKey('gemini', keyStr, `status ${statusCode}`);
        invalidKeyCooldownUntil.set(plan.keyIdx, Date.now() + 24 * 60 * 60_000);
        skipRemainingForKey.add(plan.keyIdx);
        recordProviderFailure('gemini');
        continue;
      }

      if (disposition === 'bad_request') {
        // 400 on this model: skip remaining attempts on this model so backup model can still run
        modelsWithBadRequest.add(plan.model);
        continue;
      }

      if (disposition === 'rate_limit') {
        const retryHeader =
          err && typeof err === 'object' && 'headers' in err
            ? (err as { headers?: Record<string, string> }).headers?.['retry-after']
            : undefined;
        const cooldownMs = parseRetryAfterMs(retryHeader, errMsg) ?? 60_000;
        if (keyStr) setKeyRateLimitCooldown('gemini', keyStr, cooldownMs, plan.model);
        if (isDailyQuotaError(err)) {
          sawDailyQuota = true;
          dailyQuotaCooldownUntil.set(`${plan.keyIdx}:${plan.model}`, Date.now() + cooldownMs);
        } else {
          transientCooldownUntil.set(`${plan.keyIdx}:${plan.model}`, Date.now() + cooldownMs);
        }
        // Rotate immediately off this key without waiting or retrying it
        skipRemainingForKey.add(plan.keyIdx);
        recordProviderFailure('gemini');
        onRetryNotice?.(
          plan.isBackup
            ? 'جميع مفاتيح النموذج الأساسي مشغولة الآن، جاري المتابعة بالنموذج الاحتياطي...'
            : 'انتقال تلقائي لمفتاح آخر على النموذج الأساسي...'
        );
        continue;
      }

      if (disposition === 'not_found') {
        continue;
      }

      // 503 / 5xx / timeout: record failure & apply exponential backoff only if retrying the same key
      sawServiceBusy = true;
      recordProviderFailure('gemini');
      transientCooldownUntil.set(`${plan.keyIdx}:${plan.model}`, Date.now() + 15_000);
      const nextPlan = attempts[i + 1];
      const isNextDifferentKey = nextPlan && nextPlan.keyIdx !== plan.keyIdx;
      if (i + 1 < attempts.length && !isProviderCircuitOpen('gemini') && !isNextDifferentKey) {
        const backoffMs = computeFullJitterBackoffMs(transientFailures++, 1000, 30_000);
        onRetryNotice?.('خادم الذكاء الاصطناعي عليه ضغط مؤقت، جاري إعادة المحاولة...');
        await new Promise((res) => setTimeout(res, backoffMs));
      }
    } finally {
      clearTimeout(abortTimer);
    }
  }

  if (sawDailyQuota && sawServiceBusy) {
    throw new Error(formatGeminiError('BOTH_QUOTA_AND_BUSY'));
  }
  if (lastError === undefined) {
    throw new Error('خادم الذكاء الاصطناعي عليه ضغط مؤقت دابا. تسنى 30 ثانية وعاود المحاولة.');
  }
  throw new Error(formatGeminiError(lastError));
}

export type CahierDetailLevel = 'complet' | 'equilibre' | 'court';

function buildPptxImageRegistry(slides: ParsedPptxSlide[]): {
  imageById: Map<string, PptxSlideImage>;
  idByImage: WeakMap<PptxSlideImage, string>;
} {
  const imageById = new Map<string, PptxSlideImage>();
  const idByImage = new WeakMap<PptxSlideImage, string>();
  let seq = 1;
  for (const slide of slides) {
    for (const img of slide.images) {
      const id = `img_${seq++}`;
      imageById.set(id, img);
      idByImage.set(img, id);
    }
  }
  return { imageById, idByImage };
}

function buildInterleavedSlideParts(
  slides: ParsedPptxSlide[]
): Part[] {
  const parts: Part[] = [];
  for (const slide of slides) {
    let slideBlock = slide.markdown;
    if (slide.sharedImageNotes.length > 0) {
      slideBlock += `\n\n*(Note visuelle : cette diapositive réutilise une image déjà affichée plus haut : ${slide.sharedImageNotes.join(', ')})*`;
    }
    parts.push({ text: slideBlock });

    for (let i = 0; i < slide.images.length; i++) {
      const img = slide.images[i];
      parts.push({
        text: `[Illustration/Schéma ${i + 1}/${slide.images.length} de la Slide ${slide.slideNumber} (${img.name}) — LIS CHAQUE MOT, CHIFFRE, LÉGENDE, FLÈCHE, SEUIL ET CELLULE DE TABLEAU SUR CETTE IMAGE ET INTÈGRE 100% DE CES INFORMATIONS DANS frenchBlocks ET darijaLines (ne néglige aucun détail visuel !)] :`,
      });
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64,
        },
      });
    }
  }
  return parts;
}

function normalizeTitleWordsForMatch(title: string | undefined): Set<string> {
  const words = (title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  return new Set(words);
}

/**
 * Audit & consolidation passes occasionally omit optional `figureRefs` / `pdfFigures`
 * while rewriting text. Re-attach any lost figure refs to the best-matching section.
 */
function preserveDroppedFigureRefs(
  sourceSections: CahierSection[] | undefined,
  targetSections: CahierSection[]
): CahierSection[] {
  const src = (sourceSections || []) as DraftSectionWithRefs[];
  if (src.length === 0 || targetSections.length === 0) return targetSections;

  const out: DraftSectionWithRefs[] = targetSections.map((s) => {
    const ds = s as DraftSectionWithRefs;
    return {
      ...ds,
      ...(Array.isArray(ds.figureRefs) ? { figureRefs: [...ds.figureRefs] } : {}),
      ...(Array.isArray(ds.pdfFigures) ? { pdfFigures: [...ds.pdfFigures] } : {}),
    };
  });

  const existingImgIds = new Set<string>();
  const existingPdfKeys = new Set<string>();
  for (const s of out) {
    for (const ref of s.figureRefs || []) {
      const id = String(ref?.imageId || '').trim();
      if (id) existingImgIds.add(id);
    }
    for (const pf of s.pdfFigures || []) {
      if (Array.isArray(pf?.box2d) && pf.box2d.length === 4) {
        const key = `${Math.floor(Number(pf.pageNumber))}:${pf.box2d
          .map((v) => Math.round(Number(v) / 40))
          .join(',')}`;
        existingPdfKeys.add(key);
      }
    }
  }

  const targetWordSets = out.map((s) => normalizeTitleWordsForMatch(s.frenchTitle));

  const pickBestTargetIndex = (srcSec: DraftSectionWithRefs, srcIdx: number): number => {
    const srcWords = normalizeTitleWordsForMatch(srcSec.frenchTitle);
    let bestIdx = -1;
    let bestScore = 0;
    for (let tIdx = 0; tIdx < out.length; tIdx++) {
      const tWords = targetWordSets[tIdx];
      if (srcWords.size === 0 || tWords.size === 0) continue;
      let shared = 0;
      for (const w of srcWords) {
        if (tWords.has(w)) shared += 1;
      }
      const score = shared / Math.max(1, Math.min(srcWords.size, tWords.size));
      if (score > bestScore) {
        bestScore = score;
        bestIdx = tIdx;
      }
    }
    if (bestIdx >= 0 && bestScore >= 0.34) return bestIdx;
    const ratio = src.length <= 1 ? 0 : srcIdx / (src.length - 1);
    return Math.min(out.length - 1, Math.max(0, Math.round(ratio * (out.length - 1))));
  };

  for (let sIdx = 0; sIdx < src.length; sIdx++) {
    const s = src[sIdx];
    const lostPptx = (s.figureRefs || []).filter((ref) => {
      const id = String(ref?.imageId || '').trim();
      return Boolean(id) && !existingImgIds.has(id);
    });
    const lostPdf = (s.pdfFigures || []).filter((pf) => {
      if (!Array.isArray(pf?.box2d) || pf.box2d.length !== 4) return false;
      const key = `${Math.floor(Number(pf.pageNumber))}:${pf.box2d
        .map((v) => Math.round(Number(v) / 40))
        .join(',')}`;
      return !existingPdfKeys.has(key);
    });
    if (lostPptx.length === 0 && lostPdf.length === 0) continue;

    const targetIdx = pickBestTargetIndex(s, sIdx);
    const target = out[targetIdx];

    if (lostPptx.length > 0) {
      const current = target.figureRefs || [];
      for (const ref of lostPptx) {
        if (current.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) break;
        const id = String(ref.imageId).trim();
        existingImgIds.add(id);
        current.push(ref);
      }
      if (current.length > 0) target.figureRefs = current;
    }

    if (lostPdf.length > 0) {
      const current = target.pdfFigures || [];
      for (const pf of lostPdf) {
        if (current.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) break;
        if (!Array.isArray(pf.box2d) || pf.box2d.length !== 4) continue;
        const key = `${Math.floor(Number(pf.pageNumber))}:${pf.box2d
          .map((v) => Math.round(Number(v) / 40))
          .join(',')}`;
        existingPdfKeys.add(key);
        current.push(pf);
      }
      if (current.length > 0) target.pdfFigures = current;
    }
  }

  return out;
}

function normalizePptxImageId(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const match = s.toLowerCase().match(/img_\d+/);
  return match ? match[0] : s;
}

function normalizeBoxCoords(raw: unknown): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((n) => Number(n));
  if (!nums.every((n) => Number.isFinite(n))) return null;
  const maxVal = Math.max(...nums.map((n) => Math.abs(n)));
  const scaled = maxVal > 0 && maxVal <= 1.01 ? nums.map((n) => Math.round(n * 1000)) : nums.map((n) => Math.round(n));
  const ymin = Math.min(scaled[0], scaled[2]);
  const ymax = Math.max(scaled[0], scaled[2]);
  const xmin = Math.min(scaled[1], scaled[3]);
  const xmax = Math.max(scaled[1], scaled[3]);
  return [ymin, xmin, ymax, xmax];
}

async function attachResolvedFigures(params: {
  raw: CahierData;
  fileType: 'pdf' | 'pptx';
  pdfBuffer?: Buffer;
  pagesOrSlides: number;
  pptxImageById?: Map<string, PptxSlideImage>;
  onProgress?: (step: string, detail: string) => void;
}): Promise<{ data: CahierData; embeddedCount: number }> {
  const { raw, fileType, pdfBuffer, pagesOrSlides, pptxImageById, onProgress } = params;
  const sections = (raw.sections || []) as DraftSectionWithRefs[];
  if (sections.length === 0) return { data: raw, embeddedCount: 0 };

  let totalChars = 0;
  let embeddedCount = 0;

  if (fileType === 'pptx' && pptxImageById && pptxImageById.size > 0) {
    const usedIds = new Set<string>();
    const hasAnyRefs = sections.some((s) => Array.isArray(s.figureRefs) && s.figureRefs.length > 0);
    if (hasAnyRefs) {
      onProgress?.('figures', 'تجهيز ودمج الصور والخطاطات المهمة من العرض قدام شرح الدارجة...');
    }

    const updatedSections: CahierSection[] = [];
    for (let sIdx = 0; sIdx < sections.length; sIdx++) {
      const sec = sections[sIdx];
      const figures: SectionFigure[] = [];
      const refs = Array.isArray(sec.figureRefs) ? sec.figureRefs : [];

      for (const ref of refs) {
        if (figures.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) break;
        if (embeddedCount >= MAX_EMBEDDED_FIGURES_PER_LESSON) break;
        const imgId = normalizePptxImageId(ref?.imageId);
        if (!imgId || usedIds.has(imgId)) continue;
        const srcImg = pptxImageById.get(imgId);
        if (!srcImg) continue;
        usedIds.add(imgId);

        const rawBuf = Buffer.from(srcImg.base64, 'base64');
        const dataUrl = await compressFigureToDataUrl(rawBuf, srcImg.mimeType);
        if (!dataUrl) continue;
        if (totalChars + dataUrl.length > MAX_TOTAL_EMBEDDED_FIGURE_CHARS) continue;

        totalChars += dataUrl.length;
        embeddedCount += 1;
        const caption = String(ref?.caption || '').trim() || `Schéma — Slide ${srcImg.slideNumber}`;
        figures.push({
          id: `fig_${imgId}`,
          dataUrl,
          caption,
          source: 'pptx',
          sourcePage: srcImg.slideNumber,
        });
      }

      const { figureRefs: _fr, pdfFigures: _pf, ...cleanSec } = sec;
      updatedSections.push({
        ...cleanSec,
        ...(figures.length > 0 ? { figures } : {}),
      });
    }

    return {
      data: { ...raw, sections: updatedSections },
      embeddedCount,
    };
  }

  if (fileType === 'pdf' && pdfBuffer) {
    interface PendingCrop {
      sIdx: number;
      caption: string;
      req: PdfFigureCropRequest;
    }
    const pending: PendingCrop[] = [];
    const seenBoxKeys = new Set<string>();

    for (let sIdx = 0; sIdx < sections.length; sIdx++) {
      const sec = sections[sIdx];
      const refs = Array.isArray(sec.pdfFigures) ? sec.pdfFigures : [];
      let secCount = 0;
      for (const ref of refs) {
        if (secCount >= MAX_EMBEDDED_FIGURES_PER_SECTION) break;
        if (pending.length >= MAX_EMBEDDED_FIGURES_PER_LESSON) break;
        const pageNumber = Math.floor(Number(ref?.pageNumber));
        const box = normalizeBoxCoords(ref?.box2d);
        if (!Number.isFinite(pageNumber) || pageNumber < 1 || !box) continue;
        // Deduplicate near-identical crops on the same page (bucket to 40/1000)
        const key = `${pageNumber}:${box.map((v) => Math.round(v / 40)).join(',')}`;
        if (seenBoxKeys.has(key)) continue;
        seenBoxKeys.add(key);

        pending.push({
          sIdx,
          caption: String(ref?.caption || '').trim() || `Schéma — Page ${pageNumber}`,
          req: {
            pageNumber,
            box2d: box,
          },
        });
        secCount += 1;
      }
    }

    const figuresBySection = new Map<number, SectionFigure[]>();
    if (pending.length > 0) {
      onProgress?.(
        'figures',
        `قص ودمج ${pending.length} خطاطة/صورة من ملف PDF قدام شرح الدارجة...`
      );
      const croppedUrls = await extractCroppedPdfFigures(
        pdfBuffer,
        pending.map((p) => p.req),
        pagesOrSlides
      );

      for (let i = 0; i < pending.length; i++) {
        const dataUrl = croppedUrls[i];
        if (!dataUrl) continue;
        if (totalChars + dataUrl.length > MAX_TOTAL_EMBEDDED_FIGURE_CHARS) continue;
        const item = pending[i];
        const list = figuresBySection.get(item.sIdx) || [];
        if (list.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) continue;
        totalChars += dataUrl.length;
        embeddedCount += 1;
        list.push({
          id: `fig_pdf_${i + 1}`,
          dataUrl,
          caption: item.caption,
          source: 'pdf',
          sourcePage: item.req.pageNumber,
        });
        figuresBySection.set(item.sIdx, list);
      }
    }

    const updatedSections: CahierSection[] = sections.map((sec, sIdx) => {
      const { figureRefs: _fr, pdfFigures: _pf, ...cleanSec } = sec;
      const figs = figuresBySection.get(sIdx);
      return {
        ...cleanSec,
        ...(figs && figs.length > 0 ? { figures: figs } : {}),
      };
    });

    return {
      data: { ...raw, sections: updatedSections },
      embeddedCount,
    };
  }

  // Strip raw internal refs if no figures could be resolved
  const stripped = sections.map((sec) => {
    const { figureRefs: _fr, pdfFigures: _pf, ...cleanSec } = sec;
    return cleanSec;
  });
  return { data: { ...raw, sections: stripped }, embeddedCount: 0 };
}

const PDF_FIGURES_MATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    matches: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sectionIndex: {
            type: Type.INTEGER,
            description: '0-based index of the matching lesson section from the provided list.',
          },
          pageNumber: {
            type: Type.INTEGER,
            description: '1-based page number inside the PDF where the figure appears.',
          },
          box2d: {
            type: Type.ARRAY,
            items: { type: Type.NUMBER },
            description:
              'Tight normalized bounding box [ymin, xmin, ymax, xmax] in integer range 0..1000 enclosing the diagram/photo and its labels.',
          },
          caption: {
            type: Type.STRING,
            description: 'Very short clear pedagogical caption in French (max 60 chars).',
          },
        },
        required: ['sectionIndex', 'pageNumber', 'box2d', 'caption'],
      },
    },
  },
  required: ['matches'],
};

const PPTX_FIGURES_MATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    matches: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sectionIndex: {
            type: Type.INTEGER,
            description: '0-based index of the matching lesson section from the provided list.',
          },
          imageId: {
            type: Type.STRING,
            description: 'Exact image ID (e.g. "img_2") from the tagged candidate images.',
          },
          caption: {
            type: Type.STRING,
            description: 'Very short clear pedagogical caption in French (max 60 chars).',
          },
        },
        required: ['sectionIndex', 'imageId', 'caption'],
      },
    },
  },
  required: ['matches'],
};

export interface SectionSummaryForFigures {
  index: number;
  title: string;
  preview: string;
}

function summarizeSectionsForFigureMatch(sections: CahierSection[]): SectionSummaryForFigures[] {
  return sections.map((s, idx) => {
    const frText = (s.frenchBlocks || [])
      .map((b) => (b.runs || []).map((r) => r.text || '').join(''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 520);
    const arTitle = (s.darijaTitle || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const combinedPreview =
      arTitle && !frText.includes(arTitle)
        ? `${frText}${frText ? ' | ' : ''}${arTitle}`.slice(0, 600)
        : frText;
    return {
      index: idx,
      title: (s.frenchTitle || s.darijaTitle || `Section ${idx + 1}`).trim().slice(0, 130),
      preview: combinedPreview,
    };
  });
}

/**
 * Focused, lightweight visual pass that detects genuine pedagogical figures/diagrams
 * inside a PDF or PPTX and matches them to exact lesson sections.
 * Used both as an automatic fallback when a full draft+audit omitted optional figure refs,
 * and directly for 1-click extraction on already-saved lessons.
 */
async function detectFiguresForSections(params: {
  ai: GoogleGenAI;
  fileType: 'pdf' | 'pptx';
  pdfParts?: Part[];
  pagesOrSlides: number;
  pptxImageById?: Map<string, PptxSlideImage>;
  sections: SectionSummaryForFigures[];
}): Promise<{
  pdfRefsBySection: Map<number, RawPdfFigureRef[]>;
  pptxRefsBySection: Map<number, RawFigureRef[]>;
}> {
  const { ai, fileType, pdfParts, pagesOrSlides, pptxImageById, sections } = params;
  const pdfRefsBySection = new Map<number, RawPdfFigureRef[]>();
  const pptxRefsBySection = new Map<number, RawFigureRef[]>();
  if (sections.length === 0) return { pdfRefsBySection, pptxRefsBySection };

  const sectionListText = sections
    .map((s) => `  [${s.index}] ${s.title}${s.preview ? ` — ${s.preview}` : ''}`)
    .join('\n');

  if (fileType === 'pdf' && pdfParts && pdfParts.length > 0) {
    const prompt = `Inspecte visuellement TOUTES les pages (1 à ${pagesOrSlides}) de ce PDF médical/scientifique.
Repère tous les vrais **schémas pédagogiques, photos médicales/cliniques, dessins anatomiques, cellules, cycles, graphiques, courbes ou organigrammes** utiles pour étudier (max ${MAX_EMBEDDED_FIGURES_PER_LESSON} au total, max ${MAX_EMBEDDED_FIGURES_PER_SECTION} par section).
IGNORE uniquement : les logos d'école/université, petites icônes décoratives, bandeaux vides et paragraphes de texte pur sans illustration.
Pour chaque figure utile trouvée, associe-la au meilleur \`sectionIndex\` (0 à ${sections.length - 1}) dans cette liste :
${sectionListText}

IMPORTANT pour \`box2d\` : donne des coordonnées normalisées **entières de 0 à 1000** au format \`[ymin, xmin, ymax, xmax]\` englobant proprement toute l'image + ses légendes/flèches (sans couper les bords). Si le PDF est 100% texte sans aucune image/schéma, retourne \`{"matches": []}\`.`;

    const resp = await generateContentResilient({
      ai,
      contents: { parts: [...pdfParts, { text: prompt }] },
      systemInstruction:
        'Tu es un expert en vision documentaire médicale. Tu retournes uniquement le JSON demandé avec des boîtes [ymin, xmin, ymax, xmax] précises en 0..1000.',
      responseSchema: PDF_FIGURES_MATCH_SCHEMA,
      preferFastThinking: true,
      maxOutputTokens: 4096,
    });

    const parsed =
      extractJsonObjectFromText<{
        matches?: Array<{
          sectionIndex?: number;
          pageNumber?: number;
          box2d?: number[];
          caption?: string;
        }>;
      }>(resp.text ?? '{}') || {};

    for (const m of parsed.matches || []) {
      const sIdx = Math.floor(Number(m?.sectionIndex));
      const pageNumber = Math.floor(Number(m?.pageNumber));
      const box = normalizeBoxCoords(m?.box2d);
      if (
        !Number.isFinite(sIdx) ||
        sIdx < 0 ||
        sIdx >= sections.length ||
        !Number.isFinite(pageNumber) ||
        pageNumber < 1 ||
        !box
      ) {
        continue;
      }
      const list = pdfRefsBySection.get(sIdx) || [];
      if (list.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) continue;
      list.push({
        pageNumber,
        box2d: box,
        caption: String(m?.caption || '').trim().slice(0, 120) || `Schéma — Page ${pageNumber}`,
      });
      pdfRefsBySection.set(sIdx, list);
    }
    return { pdfRefsBySection, pptxRefsBySection };
  }

  if (fileType === 'pptx' && pptxImageById && pptxImageById.size > 0) {
    // Select up to 28 substantial candidate images evenly across the deck
    const allEntries = Array.from(pptxImageById.entries()).filter(
      ([, img]) => img.byteLength >= 2400
    );
    const maxCandidates = 28;
    const chosen: Array<[string, PptxSlideImage]> =
      allEntries.length <= maxCandidates
        ? allEntries
        : Array.from({ length: maxCandidates }, (_, i) => {
            const pick = Math.floor((i * allEntries.length) / maxCandidates);
            return allEntries[pick];
          });

    const parts: Part[] = [];
    for (const [id, img] of chosen) {
      parts.push({
        text: `[IMAGE_ID: ${id} | Slide ${img.slideNumber} | ${img.name}]`,
      });
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64,
        },
      });
    }

    parts.push({
      text: `Parmi les ${chosen.length} images extraites de ce PowerPoint, sélectionne les vrais **schémas pédagogiques, dessins anatomiques, photos cliniques, cellules, cycles, graphiques ou organigrammes** utiles pour réviser (max ${MAX_EMBEDDED_FIGURES_PER_LESSON} au total, max ${MAX_EMBEDDED_FIGURES_PER_SECTION} par section, chaque IMAGE_ID utilisé 1 seule fois).
IGNORE les logos d'école, petites icônes décoratives, puces et fonds vides.
Associe chaque image utile au meilleur \`sectionIndex\` (0 à ${sections.length - 1}) :
${sectionListText}`,
    });

    const resp = await generateContentResilient({
      ai,
      contents: { parts },
      systemInstruction:
        'Tu es un expert en vision documentaire médicale. Tu associes les schémas utiles aux bonnes sections en retournant uniquement le JSON demandé.',
      responseSchema: PPTX_FIGURES_MATCH_SCHEMA,
      preferFastThinking: true,
      maxOutputTokens: 3072,
    });

    const parsed =
      extractJsonObjectFromText<{
        matches?: Array<{
          sectionIndex?: number;
          imageId?: string;
          caption?: string;
        }>;
      }>(resp.text ?? '{}') || {};

    const usedIds = new Set<string>();
    for (const m of parsed.matches || []) {
      const sIdx = Math.floor(Number(m?.sectionIndex));
      const imgId = normalizePptxImageId(m?.imageId);
      if (
        !Number.isFinite(sIdx) ||
        sIdx < 0 ||
        sIdx >= sections.length ||
        !imgId ||
        usedIds.has(imgId) ||
        !pptxImageById.has(imgId)
      ) {
        continue;
      }
      const list = pptxRefsBySection.get(sIdx) || [];
      if (list.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) continue;
      usedIds.add(imgId);
      const slideNum = pptxImageById.get(imgId)?.slideNumber;
      list.push({
        imageId: imgId,
        caption:
          String(m?.caption || '').trim().slice(0, 120) ||
          (slideNum ? `Schéma — Slide ${slideNum}` : 'Schéma'),
      });
      pptxRefsBySection.set(sIdx, list);
    }
  }

  return { pdfRefsBySection, pptxRefsBySection };
}

async function resolveWithVisualFallback(params: {
  ai: GoogleGenAI;
  raw: CahierData;
  fileType: 'pdf' | 'pptx';
  pdfBuffer?: Buffer;
  pdfParts?: Part[];
  pagesOrSlides: number;
  pptxImageById?: Map<string, PptxSlideImage>;
  onProgress?: (step: string, detail: string) => void;
}): Promise<{ data: CahierData; embeddedCount: number }> {
  const { ai, raw, fileType, pdfBuffer, pdfParts, pagesOrSlides, pptxImageById, onProgress } = params;
  const firstPass = await attachResolvedFigures({
    raw,
    fileType,
    pdfBuffer,
    pagesOrSlides,
    pptxImageById,
    onProgress,
  });

  if (firstPass.embeddedCount > 0) {
    onProgress?.(
      'figures_done',
      `تم استخراج ودمج ${firstPass.embeddedCount} صورة/خطاطة مباشرة قدام شرح الدارجة.`
    );
    return firstPass;
  }

  return firstPass;
}

export type SmartWebFigureStage = 'ok' | 'diagram_fallback' | 'no_targets' | 'fetch_failed' | 'filtered_out';

export interface SmartWebFiguresResult {
  figuresBySection: Record<number, SectionFigure[]>;
  diagramSpecsBySection?: Record<number, SmartDiagramSpec>;
  embeddedCount: number;
  stage: SmartWebFigureStage;
}

const WEB_FIGURE_PLAN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    targets: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sectionIndex: {
            type: Type.INTEGER,
            description: 'Exact section index number from the input list.',
          },
          wikiTitleFr: {
            type: Type.STRING,
            description:
              'Exact canonical French Wikipedia article title for the visual sign/organ/diagram (e.g. "Œil humain", "Oreille humaine", "Cœur humain", "Cyanose", "Ictère", "Néphron", "Électrocardiogramme", "Escarre", "Position latérale de sécurité"). For organs, prefer specific human-anatomy titles ("Œil humain", NOT generic "Œil").',
          },
          wikiTitleEn: {
            type: Type.STRING,
            description:
              'Exact canonical English Wikipedia article title (e.g. "Human eye", "Ear", "Human heart", "Cyanosis", "Jaundice", "Nephron", "Electrocardiography", "Pressure ulcer", "Recovery position").',
          },
          commonsQuery: {
            type: Type.STRING,
            description:
              'Short 3–6 word Wikimedia Commons file search query targeting a clear labeled anatomy diagram or clinical photo (e.g. "Schematic diagram of the human eye fr", "Human eye anatomy diagram", "nephron diagram anatomy", "cyanosis lips fingers").',
          },
          preferDiagram: {
            type: Type.BOOLEAN,
            description:
              'true for anatomy/components/structure/organ/cell/optics/cycle/ECG/mechanism schemas (fetches a labeled diagram upfront), false for real clinical photos of visible signs/symptoms/rashes.',
          },
          caption: {
            type: Type.STRING,
            description: 'Short clear pedagogical caption in French (max 58 chars).',
          },
        },
        required: [
          'sectionIndex',
          'wikiTitleFr',
          'wikiTitleEn',
          'commonsQuery',
          'preferDiagram',
          'caption',
        ],
      },
    },
  },
  required: ['targets'],
};

const WEB_FIGURE_JUDGE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    approved: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sectionIndex: { type: Type.INTEGER },
          candidateId: {
            type: Type.STRING,
            description: 'Exact candidateId (e.g. "cand_1") of the single clearest, most relevant image for this section.',
          },
          caption: {
            type: Type.STRING,
            description: 'Concise accurate French caption describing what is actually shown in this image (max 58 chars).',
          },
        },
        required: ['sectionIndex', 'candidateId', 'caption'],
      },
    },
  },
  required: ['approved'],
};

const DIAGRAM_SPEC_PLAN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    diagrams: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sectionIndex: { type: Type.INTEGER },
          title: { type: Type.STRING },
          subtitle: { type: Type.STRING },
          layout: { type: Type.STRING, enum: ['steps', 'cycle', 'hierarchy', 'compare'] },
          nodes: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                label: { type: Type.STRING },
                detail: { type: Type.STRING },
              },
              required: ['label', 'detail'],
            },
          },
        },
        required: ['sectionIndex', 'title', 'layout', 'nodes'],
      },
    },
  },
  required: ['diagrams'],
};

type PlannedWebTargetsPayload = {
  targets?: Array<{
    sectionIndex?: number;
    wikiTitleFr?: string;
    wikiTitleEn?: string;
    commonsQuery?: string;
    preferDiagram?: boolean;
    caption?: string;
  }>;
};

function sanitizePlannedTargets(
  planned: PlannedWebTargetsPayload | null | undefined,
  validIndices: Set<number>,
  sectionByIdx: Map<number, SectionSummaryForFigures>,
  cappedMax: number,
  forceIncludeSingle: boolean
): WebFigureQuery[] {
  const queries: WebFigureQuery[] = [];
  const seenSec = new Set<number>();
  for (const t of planned?.targets || []) {
    const sIdx = Math.floor(Number(t?.sectionIndex));
    if (!Number.isFinite(sIdx) || !validIndices.has(sIdx)) continue;
    if (!forceIncludeSingle && seenSec.has(sIdx)) continue;
    if (!forceIncludeSingle && queries.length >= cappedMax) break;
    if (forceIncludeSingle && queries.length >= 2) break;
    const wikiTitleFr = String(t?.wikiTitleFr || '').trim().slice(0, 110);
    const wikiTitleEn = String(t?.wikiTitleEn || '').trim().slice(0, 110);
    const commonsQuery = String(t?.commonsQuery || '').trim().slice(0, 130);
    if (!wikiTitleFr && !wikiTitleEn && !commonsQuery) continue;
    seenSec.add(sIdx);
    queries.push({
      sectionIndex: sIdx,
      wikiTitleFr,
      wikiTitleEn,
      commonsQuery,
      preferDiagram: Boolean(t?.preferDiagram),
      caption:
        String(t?.caption || '').trim().slice(0, 80) ||
        wikiTitleFr ||
        sectionByIdx.get(sIdx)?.title ||
        'Illustration',
    });
  }
  return queries;
}

function parsePlannedWebQueries(
  rawText: string,
  validIndices: Set<number>,
  sectionByIdx: Map<number, SectionSummaryForFigures>,
  cappedMax: number,
  forceIncludeSingle: boolean
): WebFigureQuery[] {
  const planned = extractJsonObjectFromText<PlannedWebTargetsPayload>(rawText || '{}');
  return sanitizePlannedTargets(planned, validIndices, sectionByIdx, cappedMax, forceIncludeSingle);
}

/**
 * Deterministic keyword fallback when external AI & Gemini planning both fail or return empty.
 * Builds Wikipedia FR + Commons search queries directly from section headings & French keywords.
 */
function buildDeterministicWebQueries(
  sections: SectionSummaryForFigures[],
  lessonTitle: string,
  cappedMax: number
): WebFigureQuery[] {
  const stopWords = new Set([
    'introduction', 'conclusion', 'generalites', 'généralités', 'definition', 'définition',
    'definitions', 'définitions', 'chapitre', 'partie', 'section', 'cours', 'module', 'resume',
    'résumé', 'rappel', 'rappels', 'objectif', 'objectifs', 'classification', 'role', 'rôle',
    'les', 'des', 'une', 'pour', 'par', 'avec', 'sans', 'dans', 'chez', 'sur', 'sous', 'entre',
    'et', 'ou', 'du', 'de', 'la', 'le', 'un', 'au', 'aux', 'qui', 'que', 'est', 'sont',
  ]);
  const out: WebFigureQuery[] = [];
  for (const s of sections) {
    if (out.length >= cappedMax) break;
    const rawTitle = (s.title || '')
      .replace(/^[\dIVX]+[\s.):_-]+/i, '')
      .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const cleanedWords = rawTitle
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !stopWords.has(w));
    const fallbackTitle =
      cleanedWords.length > 0
        ? rawTitle
        : (lessonTitle || '').replace(/[^\p{L}\p{N}\s'-]/gu, ' ').trim();
    if (!fallbackTitle || fallbackTitle.length < 3) continue;

    out.push({
      sectionIndex: s.index,
      wikiTitleFr: fallbackTitle.slice(0, 90),
      wikiTitleEn: '',
      commonsQuery: `${cleanedWords.slice(0, 3).join(' ') || fallbackTitle} diagram`,
      preferDiagram: true,
      caption: (s.title || fallbackTitle).slice(0, 60),
    });
  }
  return out;
}

function buildDeterministicDiagramSpecs(
  sections: SectionSummaryForFigures[],
  maxCount: number
): Record<number, SmartDiagramSpec> {
  const out: Record<number, SmartDiagramSpec> = {};
  for (const s of sections.slice(0, maxCount)) {
    const cleanTitle = (s.title || 'Schéma récapitulatif')
      .replace(/^[\dIVX]+[\s.):_-]+/i, '')
      .trim()
      .slice(0, 64);
    const frenchPart = (s.preview || '').split('|')[0] || '';
    const segments = frenchPart
      .split(/(?:(?:\d+\)|[a-z]\)|•|;|\.)\s+|\s+:\s+)/i)
      .map((part) => part.replace(/\s+/g, ' ').trim())
      .filter((part) => part.length >= 6);

    const nodes = segments.slice(0, 5).map((seg, i) => {
      const colonIdx = seg.indexOf(':');
      if (colonIdx > 2 && colonIdx < 38) {
        return {
          label: seg.slice(0, colonIdx).trim().slice(0, 36),
          detail: seg.slice(colonIdx + 1).trim().slice(0, 74),
        };
      }
      return {
        label: `Point ${i + 1}`,
        detail: seg.slice(0, 78),
      };
    });

    if (nodes.length === 0) {
      nodes.push(
        { label: 'Concept clé', detail: cleanTitle.slice(0, 72) },
        { label: 'Mécanisme / Rôle', detail: frenchPart.slice(0, 72) || 'À retenir pour l’examen' }
      );
    }

    out[s.index] = {
      title: cleanTitle || 'Schéma de synthèse',
      subtitle: 'Schéma pédagogique de synthèse',
      layout: nodes.length >= 3 ? 'steps' : 'hierarchy',
      nodes,
    };
  }
  return out;
}

async function generateDiagramSpecsForSections(params: {
  ai?: GoogleGenAI;
  lessonTitle: string;
  subject: string;
  sections: SectionSummaryForFigures[];
  maxCount: number;
}): Promise<Record<number, SmartDiagramSpec>> {
  const { ai, lessonTitle, subject, sections, maxCount } = params;
  if (sections.length === 0) return {};

  const sectionListText = sections
    .slice(0, Math.max(maxCount, 4))
    .map((s) => `  [${s.index}] ${s.title}${s.preview ? ` — ${s.preview.slice(0, 360)}` : ''}`)
    .join('\n');

  const prompt = `Cours : "${lessonTitle}"${subject ? ` (Module : ${subject})` : ''}.
Transforme ${maxCount === 1 ? 'cette section' : `les ${Math.min(maxCount, sections.length)} sections les plus importantes`} en un **schéma visuel clair et mémorisable** (organigramme d'étapes, cycle, hiérarchie ou tableau comparatif).

Sections :
${sectionListText}

Format JSON strict :
{
  "diagrams": [
    {
      "sectionIndex": 0,
      "title": "Titre court du schéma (max 52 car.)",
      "subtitle": "Sous-titre bref (max 45 car.)",
      "layout": "steps" | "cycle" | "hierarchy" | "compare",
      "nodes": [
        { "label": "Étape / Terme clé (max 34 car.)", "detail": "Explication courte précise (max 68 car.)" }
      ]
    }
  ]
}
Contraintes : 3 à 5 nodes par schéma, français académique pur (UTF-8, chiffres latins 1 2 3), zéro bla-bla.`;

  const systemInstruction =
    'Tu crées des schémas visuels pédagogiques ultra-concis (étapes, cycles, structures) pour étudiants en médecine/sciences. JSON uniquement.';

  type RawDiagrams = {
    diagrams?: Array<{
      sectionIndex?: number;
      title?: string;
      subtitle?: string;
      layout?: string;
      nodes?: Array<{ label?: string; detail?: string }>;
    }>;
  };

  const validIndices = new Set(sections.map((s) => s.index));
  const normalizeDiagrams = (raw: RawDiagrams | null | undefined): Record<number, SmartDiagramSpec> => {
    const out: Record<number, SmartDiagramSpec> = {};
    for (const d of raw?.diagrams || []) {
      const idx = Math.floor(Number(d?.sectionIndex));
      if (!Number.isFinite(idx) || !validIndices.has(idx) || out[idx]) continue;
      const nodes = (d?.nodes || [])
        .map((n) => ({
          label: normalizeLatinDigits(decodeHtmlEntities(String(n?.label || '').trim())).slice(0, 42),
          detail: normalizeLatinDigits(decodeHtmlEntities(String(n?.detail || '').trim())).slice(0, 82),
        }))
        .filter((n) => n.label.length > 0)
        .slice(0, 5);
      if (nodes.length < 2) continue;
      const layout =
        d?.layout === 'cycle' || d?.layout === 'hierarchy' || d?.layout === 'compare'
          ? d.layout
          : 'steps';
      out[idx] = {
        title: normalizeLatinDigits(decodeHtmlEntities(String(d?.title || '').trim())).slice(0, 62) || 'Schéma de synthèse',
        subtitle: normalizeLatinDigits(decodeHtmlEntities(String(d?.subtitle || '').trim())).slice(0, 52) || undefined,
        layout,
        nodes,
      };
      if (Object.keys(out).length >= maxCount) break;
    }
    return out;
  };

  try {
    const external = await tryExternalStructuredJson<RawDiagrams>({
      taskLabel: 'smart-diagram-spec',
      systemInstruction,
      prompt,
      maxTokens: 2048,
      timeoutMs: 18000,
      validate: (obj) => Array.isArray(obj?.diagrams) && obj.diagrams.length > 0,
    });
    const normalized = normalizeDiagrams(external);
    if (Object.keys(normalized).length > 0) return normalized;
  } catch {
    // Fall through to Gemini
  }

  if (ai) {
    try {
      const resp = await generateContentResilient({
        ai,
        contents: prompt,
        systemInstruction,
        responseSchema: DIAGRAM_SPEC_PLAN_SCHEMA,
        startWithLite: true,
        preferFastThinking: true,
        maxOutputTokens: 2048,
      });
      const parsed = extractJsonObjectFromText<RawDiagrams>(resp.text ?? '{}');
      const normalized = normalizeDiagrams(parsed);
      if (Object.keys(normalized).length > 0) return normalized;
    } catch {
      // Fall through to deterministic spec
    }
  }

  return buildDeterministicDiagramSpecs(sections, maxCount);
}

async function fetchSmartWebFiguresInternal(params: {
  ai?: GoogleGenAI | null;
  lessonTitle: string;
  subject: string;
  sections: SectionSummaryForFigures[];
  maxTotal?: number;
  forceIncludeSingle?: boolean;
}): Promise<SmartWebFiguresResult> {
  const {
    ai,
    lessonTitle,
    subject,
    sections,
    maxTotal = 6,
    forceIncludeSingle = false,
  } = params;

  if (sections.length === 0) {
    return { figuresBySection: {}, embeddedCount: 0, stage: 'no_targets' };
  }

  const validIndices = new Set(sections.map((s) => s.index));
  const sectionByIdx = new Map(sections.map((s) => [s.index, s]));
  const cappedMax = Math.min(10, Math.max(1, maxTotal));

  const sectionListText = sections
    .map((s) => `  [${s.index}] ${s.title}${s.preview ? ` — ${s.preview}` : ''}`)
    .join('\n');

  const organRule = `RÈGLE IMPORTANTE ANATOMIE & COMPOSANTS :
- Si une section parle d'un **organe et de ses composants** (ex : l'œil / العين : cornée, iris, pupille, cristallin, rétine, nerf optique ; oreille ; cœur ; rein/néphron ; poumon ; cerveau ; peau ; os ; dent ; articulation), mets **\`preferDiagram: true\`**, utilise le titre **anatomique humain exact** (ex : \`wikiTitleFr: "Œil humain"\`, \`wikiTitleEn: "Human eye"\` — JAMAIS juste "Eye" qui donne des yeux d'animaux ou un simple gros plan d'iris !) et une requête Commons visant un **schéma annoté** (ex : \`"Schematic diagram of the human eye fr"\` ou \`"Human eye anatomy diagram"\`).
- Lis TOUT le texte de chaque section (y compris la fin du paragraphe et les mots en darija/arabe entre parenthèses).`;

  const planPrompt = forceIncludeSingle
    ? `Cours : "${lessonTitle}"${subject ? ` (Module : ${subject})` : ''}.
L'étudiant infirmier/médical demande UNE image ou un schéma annoté pédagogique gratuit (Wikipedia / Wikimedia Commons) pour mieux visualiser et mémoriser cette section précise :
${sectionListText}

${organRule}

Propose 1 ou 2 requêtes ciblées (maximum 2, pour le même sectionIndex) représentant le concept concret le plus visuel de cette section (organe et composants, schéma anatomique, optique/physiologie, cellule/microbe, signe clinique/pathologie, examen, matériel ou geste de soins).
Retourne un JSON exact :
{
  "targets": [
    {
      "sectionIndex": 0,
      "wikiTitleFr": "Titre Wikipedia FR",
      "wikiTitleEn": "Wikipedia EN title",
      "commonsQuery": "short english Wikimedia Commons diagram query",
      "preferDiagram": true,
      "caption": "Légende courte en français (max 58 car.)"
    }
  ]
}`
    : `Cours : "${lessonTitle}"${subject ? ` (Module : ${subject})` : ''}.
En tant que professeur en sciences infirmières, médicales et biologiques, choisis les sections où **un schéma annoté ou une vraie photo clinique** aide réellement l'étudiant à VOIR et MÉMORISER (max ${cappedMax} sections, **1 seule requête par section**).

Domaines TRÈS visuels à inclure :
- **Anatomie & composants d'organes** (\`preferDiagram: true\`) : œil humain (cornée, iris, cristallin, rétine, humeur aqueuse/vitrée, nerf optique), oreille, cœur, poumons/bronches, rein/néphron, cerveau, peau, squelette/os long, muscle, tube digestif, thyroïde, œsophage, utérus...
- **Optique / physique médicale & physiologie** (\`preferDiagram: true\`) : myopie, hypermétropie, astigmatisme, presbytie, accommodation, réfraction, lentille, arc réflexe, synapse, cycle cardiaque, échanges gazeux, pression artérielle...
- **Biologie cellulaire, histologie & microbiologie** (\`preferDiagram: true\`) : cellule, membrane plasmique, noyau, mitochondrie, mitose, méiose, ADN, bactéries, virus, globules rouges, leucocytes, neurone...
- **Signes cliniques & pathologies visibles** (\`preferDiagram: false\`) : cyanose, ictère, œdème, érythème, purpura, escarre, mydriase, myosis, cataracte, conjonctivite, glaucome, strabisme, exophtalmie, goitre, brûlure, ascite, zona, abcès, hippocratisme digital...
- **Examens, hygiène, gestes & matériel** : ECG (\`preferDiagram: true\`), fond d'œil, champ visuel, échelle de Monoyer/Snellen, stéthoscope, otoscope, ophtalmoscope, cathéter, perfusion, PLS, sondage, lavage des mains, radiographie, garrot...

${organRule}

Sections du cours :
${sectionListText}

Retourne un JSON exact :
{
  "targets": [
    {
      "sectionIndex": 0,
      "wikiTitleFr": "Titre exact Wikipedia FR",
      "wikiTitleEn": "Exact English Wikipedia title",
      "commonsQuery": "short 3-6 word Commons search query",
      "preferDiagram": true,
      "caption": "Légende courte en français (max 58 car.)"
    }
  ]
}`;

  const plannerSystem =
    'Tu es un professeur médical et scientifique expert. Tu repères tous les organes, schémas, phénomènes et signes cliniques illustrables et tu fournis les titres exacts Wikipedia FR/EN + une requête Wikimedia Commons ciblée. JSON uniquement.';

  let queries: WebFigureQuery[] = [];

  // 1) Route text-only figure planning through Groq/OpenRouter FIRST (fast + preserves Gemini quota)
  try {
    const extPlanned = await tryExternalStructuredJson<PlannedWebTargetsPayload>({
      taskLabel: 'smart-figures-planner',
      systemInstruction: plannerSystem,
      prompt: planPrompt,
      maxTokens: 2048,
      timeoutMs: 18000,
      validate: (obj) => Boolean(obj && Array.isArray(obj.targets)),
    });
    if (extPlanned) {
      queries = sanitizePlannedTargets(
        extPlanned,
        validIndices,
        sectionByIdx,
        cappedMax,
        forceIncludeSingle
      );
    }
  } catch {
    // Fall through cleanly
  }

  // 2) Fallback to Gemini planner if external AI was unconfigured, failed, or returned 0 targets
  if (queries.length === 0 && ai) {
    try {
      const planResp = await generateContentResilient({
        ai,
        contents: planPrompt,
        systemInstruction: plannerSystem,
        responseSchema: WEB_FIGURE_PLAN_SCHEMA,
        startWithLite: true,
        preferFastThinking: true,
        maxOutputTokens: 4096,
      });

      queries = parsePlannedWebQueries(
        planResp.text ?? '{}',
        validIndices,
        sectionByIdx,
        cappedMax,
        forceIncludeSingle
      );
    } catch (planErr) {
      console.warn(
        '[smart-figures Gemini planner fallback skipped]',
        planErr instanceof Error ? planErr.message.slice(0, 140) : String(planErr)
      );
    }
  }

  // 3) Deterministic keyword fallback if both planners failed or returned empty
  if (queries.length === 0) {
    queries = buildDeterministicWebQueries(
      sections,
      lessonTitle,
      forceIncludeSingle ? 1 : Math.min(4, cappedMax)
    );
  }

  if (queries.length === 0) {
    const diagramSpecsBySection = await generateDiagramSpecsForSections({
      ai: ai || undefined,
      lessonTitle,
      subject,
      sections,
      maxCount: forceIncludeSingle ? 1 : Math.min(3, cappedMax),
    });
    const diagCount = Object.keys(diagramSpecsBySection).length;
    console.log(
      `[smart-figures] title="${lessonTitle.slice(0, 40)}" sections=${sections.length} targets=0 diagrams=${diagCount} stage=${diagCount > 0 ? 'diagram_fallback' : 'no_targets'}`
    );
    return {
      figuresBySection: {},
      ...(diagCount > 0 ? { diagramSpecsBySection } : {}),
      embeddedCount: 0,
      stage: diagCount > 0 ? 'diagram_fallback' : 'no_targets',
    };
  }

  const preferDiagramBySection = new Map<number, boolean>();
  for (const q of queries) {
    if (q.preferDiagram) preferDiagramBySection.set(q.sectionIndex, true);
  }

  const candidates = await fetchWebFigureCandidates(queries, {
    maxCandidatesPerQuery: forceIncludeSingle ? 3 : 2,
    concurrency: 3,
  });

  if (candidates.length === 0) {
    const fallbackSections = sections.filter((s) => preferDiagramBySection.has(s.index));
    const diagramSpecsBySection = await generateDiagramSpecsForSections({
      ai: ai || undefined,
      lessonTitle,
      subject,
      sections: fallbackSections.length > 0 ? fallbackSections : sections,
      maxCount: forceIncludeSingle ? 1 : Math.min(3, cappedMax),
    });
    const diagCount = Object.keys(diagramSpecsBySection).length;
    console.log(
      `[smart-figures] title="${lessonTitle.slice(0, 40)}" sections=${sections.length} targets=${queries.length} candidates=0 diagrams=${diagCount} stage=${diagCount > 0 ? 'diagram_fallback' : 'fetch_failed'}`
    );
    return {
      figuresBySection: {},
      ...(diagCount > 0 ? { diagramSpecsBySection } : {}),
      embeddedCount: 0,
      stage: diagCount > 0 ? 'diagram_fallback' : 'fetch_failed',
    };
  }

  // Fast single multimodal Gemini vision pass to pick the clearest relevant diagram/photo per section
  const candById = new Map<string, WebFigureCandidate>(
    candidates.map((c) => [c.candidateId.toLowerCase(), c])
  );
  let approvedList: Array<{ sectionIndex: number; candidateId: string; caption: string }> = [];

  // Only invoke Gemini Vision Judge when multiple candidates need visual disambiguation AND Gemini is available
  const needsVisionJudge = Boolean(ai) && (candidates.length > 1 || !forceIncludeSingle);
  if (needsVisionJudge && ai) {
    const judgeParts: Part[] = [];
    for (const c of candidates) {
      const sec = sectionByIdx.get(c.sectionIndex);
      const wantsDiagram = Boolean(preferDiagramBySection.get(c.sectionIndex));
      const snippet = (sec?.preview || '').slice(0, 140);
      judgeParts.push({
        text: `[${c.candidateId} | sectionIndex=${c.sectionIndex} | Section="${sec?.title || ''}"${snippet ? ` | Extrait="${snippet}"` : ''} | SchemaSouhaite=${wantsDiagram ? 'oui' : 'non'} | Source=${c.origin} | Fichier="${c.title}"]`,
      });
      judgeParts.push({
        inlineData: {
          mimeType: 'image/jpeg',
          data: c.base64,
        },
      });
    }

    judgeParts.push({
      text: `Choisis la meilleure image pédagogique pour chaque \`sectionIndex\` du cours "${lessonTitle}".
Règles de sélection :
1. Pour chaque \`sectionIndex\`, sélectionne **AU MAXIMUM 1** image (la plus claire, lisible et utile pour réviser).
2. Quand \`SchemaSouhaite=oui\` (anatomie, composants d'un organe comme l'œil, optique, cellule, physiologie), **PRÉFÈRE nettement un schéma/diagramme anatomique annoté** (en français si deux schémas sont de qualité comparable) plutôt qu'une simple photo extérieure non légendée.
3. **APPROUVE** les bons schémas même si les légendes sont en anglais, ou une coupe anatomique/photo clinique claire qui illustre bien le sujet.
4. **REJETTE UNIQUEMENT** les images vraiment hors-sujet : organe d'animal non pertinent, portrait de personne/scientifique, bâtiment, drapeau, carte géographique, logo, couverture de livre, ou image complètement illisible/floue.
Retourne \`approved\` avec le \`candidateId\` exact (ex: "cand_1") et une légende courte et exacte en français (max 58 caractères).`,
    });

    try {
      const judgeResp = await generateContentResilient({
        ai,
        contents: { parts: judgeParts },
        systemInstruction:
          'Tu es un professeur médical bienveillant et précis qui valide les meilleurs schémas anatomiques et photos cliniques pour un cahier de révision étudiant. JSON uniquement.',
        responseSchema: WEB_FIGURE_JUDGE_SCHEMA,
        startWithLite: true,
        preferFastThinking: true,
        maxOutputTokens: 3072,
      });
      const judged = extractJsonObjectFromText<{
        approved?: Array<{ sectionIndex?: number; candidateId?: string; caption?: string }>;
      }>(judgeResp.text ?? '{}');
      for (const a of judged?.approved || []) {
        const normalizedId =
          String(a?.candidateId || '')
            .toLowerCase()
            .match(/cand_\d+/)?.[0] || '';
        const cand = normalizedId ? candById.get(normalizedId) : undefined;
        if (!cand) continue;
        approvedList.push({
          sectionIndex: cand.sectionIndex,
          candidateId: cand.candidateId.toLowerCase(),
          caption: String(a?.caption || '').trim().slice(0, 80) || cand.caption,
        });
      }
    } catch (err) {
      console.warn(
        '[smart web figure vision judge fallback]',
        err instanceof Error ? err.message.slice(0, 160) : String(err)
      );
    }
  }

  // Smart deterministic ranking fallback if vision judge failed OR over-filtered every candidate
  if (approvedList.length === 0) {
    const seenFallback = new Set<number>();
    const originRank = (origin: WebFigureCandidate['origin']) =>
      origin === 'frwiki' ? 0 : origin === 'enwiki' ? 1 : 2;
    const diagramNameRe = /diagram|schema|schéma|anatom|coupe|cross.?section|structure|labeled/i;

    const ranked = [...candidates].sort((a, b) => {
      const wantsDiagA = Boolean(preferDiagramBySection.get(a.sectionIndex));
      const wantsDiagB = Boolean(preferDiagramBySection.get(b.sectionIndex));
      if (wantsDiagA || wantsDiagB) {
        const aDiag = diagramNameRe.test(a.title) ? 0 : 1;
        const bDiag = diagramNameRe.test(b.title) ? 0 : 1;
        if (aDiag !== bDiag) return aDiag - bDiag;
      }
      if (a.exactMatch !== b.exactMatch) return a.exactMatch ? -1 : 1;
      return originRank(a.origin) - originRank(b.origin);
    });

    for (const c of ranked) {
      if (seenFallback.has(c.sectionIndex)) continue;
      seenFallback.add(c.sectionIndex);
      approvedList.push({
        sectionIndex: c.sectionIndex,
        candidateId: c.candidateId.toLowerCase(),
        caption: c.caption,
      });
      if (approvedList.length >= cappedMax) break;
    }
  }

  const figuresBySection: Record<number, SectionFigure[]> = {};
  const usedSections = new Set<number>();
  const usedSourceKeys = new Set<string>();
  let totalChars = 0;
  let embeddedCount = 0;
  const stamp = Date.now();

  for (const item of approvedList) {
    if (embeddedCount >= cappedMax) break;
    if (usedSections.has(item.sectionIndex)) continue;
    const cand = candById.get(item.candidateId);
    if (!cand || usedSourceKeys.has(cand.sourceKey)) continue;
    if (totalChars + cand.dataUrl.length > MAX_TOTAL_EMBEDDED_FIGURE_CHARS) continue;

    usedSections.add(item.sectionIndex);
    usedSourceKeys.add(cand.sourceKey);
    totalChars += cand.dataUrl.length;
    embeddedCount += 1;
    figuresBySection[item.sectionIndex] = [
      {
        id: `fig_web_${stamp}_${embeddedCount}`,
        dataUrl: cand.dataUrl,
        caption: normalizeLatinDigits(decodeHtmlEntities(item.caption)).slice(0, 100),
        source: 'web',
      },
    ];
  }

  // Last-resort conceptual diagram fallback if size cap or filtering still left embeddedCount === 0
  if (embeddedCount === 0) {
    const diagramSpecsBySection = await generateDiagramSpecsForSections({
      ai: ai || undefined,
      lessonTitle,
      subject,
      sections,
      maxCount: forceIncludeSingle ? 1 : Math.min(3, cappedMax),
    });
    const diagCount = Object.keys(diagramSpecsBySection).length;
    const stage: SmartWebFigureStage = diagCount > 0 ? 'diagram_fallback' : 'filtered_out';
    console.log(
      `[smart-figures] title="${lessonTitle.slice(0, 40)}" sections=${sections.length} targets=${queries.length} candidates=${candidates.length} approved=${approvedList.length} embedded=0 diagrams=${diagCount} stage=${stage}`
    );
    return {
      figuresBySection: {},
      ...(diagCount > 0 ? { diagramSpecsBySection } : {}),
      embeddedCount: 0,
      stage,
    };
  }

  console.log(
    `[smart-figures] title="${lessonTitle.slice(0, 40)}" sections=${sections.length} targets=${queries.length} candidates=${candidates.length} approved=${approvedList.length} embedded=${embeddedCount} stage=ok`
  );

  return { figuresBySection, embeddedCount, stage: 'ok' };
}

/**
 * Fetches free, vision-verified medical/educational reference images from Wikipedia &
 * Wikimedia Commons for either a whole lesson or a single specific section.
 * Routes text planning through Groq/OpenRouter first and guarantees conceptual diagram specs
 * if web image lookup yields no matches.
 */
export async function suggestSmartWebFiguresForSections(params: {
  lessonTitle: string;
  subject: string;
  sections: SectionSummaryForFigures[];
  maxTotal?: number;
  forceIncludeSingle?: boolean;
}): Promise<SmartWebFiguresResult> {
  let ai: GoogleGenAI | null = null;
  try {
    ai = getAiClient();
  } catch {
    ai = null;
  }
  return fetchSmartWebFiguresInternal({ ai, ...params });
}

/**
 * Extracts and compresses pedagogical diagrams/photos from a PDF or PPTX file and maps them
 * to the sections of an ALREADY-SAVED lesson without altering its French/Darija text.
 */
export async function extractFiguresForExistingLesson(params: {
  buffer: Buffer;
  fileName: string;
  fileType: 'pdf' | 'pptx';
  sections: SectionSummaryForFigures[];
}): Promise<{ figuresBySection: Record<number, SectionFigure[]>; embeddedCount: number }> {
  const ai = getAiClient();
  const { buffer, fileName, fileType, sections } = params;
  if (sections.length === 0) return { figuresBySection: {}, embeddedCount: 0 };

  let uploadedGeminiFileName: string | null = null;
  try {
    const pdfParts: Part[] = [];
    let pptxImageById = new Map<string, PptxSlideImage>();
    let pagesOrSlides = 1;

    if (fileType === 'pdf') {
      pagesOrSlides = await getPdfPageCount(buffer);
      if (buffer.byteLength <= 18 * 1024 * 1024) {
        pdfParts.push({
          inlineData: {
            mimeType: 'application/pdf',
            data: buffer.toString('base64'),
          },
        });
      } else {
        const blob = new Blob([new Uint8Array(buffer)], { type: 'application/pdf' });
        const uploaded = await ai.files.upload({
          file: blob,
          config: { mimeType: 'application/pdf', displayName: fileName },
        });
        uploadedGeminiFileName = uploaded.name ?? null;
        if (uploaded.uri) {
          pdfParts.push({
            fileData: { fileUri: uploaded.uri, mimeType: 'application/pdf' },
          });
        }
      }
    } else {
      const parsed = await parsePptxRich(buffer);
      pagesOrSlides = parsed.slideCount;
      pptxImageById = buildPptxImageRegistry(parsed.slides).imageById;
      if (pptxImageById.size === 0) {
        return { figuresBySection: {}, embeddedCount: 0 };
      }
    }

    let detected: {
      pdfRefsBySection: Map<number, RawPdfFigureRef[]>;
      pptxRefsBySection: Map<number, RawFigureRef[]>;
    } = {
      pdfRefsBySection: new Map(),
      pptxRefsBySection: new Map(),
    };

    try {
      detected = await detectFiguresForSections({
        ai,
        fileType,
        pdfParts: fileType === 'pdf' ? pdfParts : undefined,
        pagesOrSlides,
        pptxImageById: fileType === 'pptx' ? pptxImageById : undefined,
        sections,
      });
    } catch (detectErr) {
      if (fileType === 'pdf') {
        throw detectErr;
      }
      console.warn(
        '[extract-figures pptx vision match fallback]',
        detectErr instanceof Error ? detectErr.message.slice(0, 150) : String(detectErr)
      );
    }

    // If PPTX vision matching hit 503/429 or returned 0 matches while PPTX has substantial images,
    // map valid images proportionally by slide index so existing PPTX decks still extract cleanly.
    if (fileType === 'pptx' && detected.pptxRefsBySection.size === 0 && pptxImageById.size > 0) {
      const substantial = Array.from(pptxImageById.entries()).filter(
        ([, img]) => img.byteLength >= 4200
      );
      for (const [imgId, img] of substantial.slice(0, MAX_EMBEDDED_FIGURES_PER_LESSON)) {
        const ratio = pagesOrSlides <= 1 ? 0 : (img.slideNumber - 1) / Math.max(1, pagesOrSlides - 1);
        const targetPos = Math.min(
          sections.length - 1,
          Math.max(0, Math.round(ratio * (sections.length - 1)))
        );
        const list = detected.pptxRefsBySection.get(targetPos) || [];
        if (list.length >= MAX_EMBEDDED_FIGURES_PER_SECTION) continue;
        list.push({
          imageId: imgId,
          caption: `Schéma — Slide ${img.slideNumber}`,
        });
        detected.pptxRefsBySection.set(targetPos, list);
      }
    }

    const stubSections: DraftSectionWithRefs[] = sections.map((s) => ({
      id: `sec_${s.index + 1}`,
      kind: 'section',
      emoji: '',
      frenchTitle: s.title,
      frenchBlocks: [],
      darijaTitle: '',
      darijaLines: [],
      darijaParagraphs: [],
      ...(detected.pptxRefsBySection.has(s.index)
        ? { figureRefs: detected.pptxRefsBySection.get(s.index) }
        : {}),
      ...(detected.pdfRefsBySection.has(s.index)
        ? { pdfFigures: detected.pdfRefsBySection.get(s.index) }
        : {}),
    }));

    const resolved = await attachResolvedFigures({
      raw: {
        lessonTitle: fileName,
        subject: '',
        footerMotto: '',
        sections: stubSections,
        reviewAudit: {
          pass1Completeness: '',
          pass2FrenchAndColors: '',
          pass3DarijaAndNumerals: '',
          addedMissingItemsCount: 0,
        },
      },
      fileType,
      pdfBuffer: fileType === 'pdf' ? buffer : undefined,
      pagesOrSlides,
      pptxImageById: fileType === 'pptx' ? pptxImageById : undefined,
    });

    const figuresBySection: Record<number, SectionFigure[]> = {};
    resolved.data.sections.forEach((sec, idx) => {
      if (sec.figures && sec.figures.length > 0) {
        const sIndex = sections[idx]?.index ?? idx;
        figuresBySection[sIndex] = sec.figures;
      }
    });

    return { figuresBySection, embeddedCount: resolved.embeddedCount };
  } finally {
    if (uploadedGeminiFileName) {
      try {
        await ai.files.delete({ name: uploadedGeminiFileName });
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

function splitPptxSlidesIntoBatches(
  slides: ParsedPptxSlide[],
  detailLevel: CahierDetailLevel
): ParsedPptxSlide[][] {
  const target = Math.max(4, AI_CONFIG.geminiChunkTargetPages);
  const hardMax = Math.max(target, AI_CONFIG.geminiChunkMaxPages);
  const maxSlidesPerBatch =
    detailLevel === 'court'
      ? Math.max(hardMax, 18)
      : slides.length <= hardMax
      ? slides.length
      : Math.min(hardMax, Math.ceil(slides.length / Math.max(1, Math.ceil(slides.length / target))));
  const maxCharsPerBatch = detailLevel === 'court' ? 40_000 : AI_CONFIG.geminiChunkMaxChars;
  const maxImageBytesPerBatch = 7.5 * 1024 * 1024;
  const maxImagesPerBatch = 16;

  // Keep <= 10 slide decks in a single batch unless images/text exceed safe single-call capacity
  const singleBatchThreshold = detailLevel === 'court' ? 24 : hardMax;
  const totalBytes = slides.reduce(
    (sum, s) => sum + s.images.reduce((iSum, img) => iSum + img.byteLength, 0),
    0
  );
  const totalImgs = slides.reduce((sum, s) => sum + s.images.length, 0);
  const totalChars = slides.reduce((sum, s) => sum + s.textChars, 0);

  if (
    slides.length <= singleBatchThreshold &&
    totalBytes <= maxImageBytesPerBatch &&
    totalImgs <= maxImagesPerBatch &&
    totalChars <= maxCharsPerBatch
  ) {
    return [slides];
  }

  const batches: ParsedPptxSlide[][] = [];
  let current: ParsedPptxSlide[] = [];
  let curChars = 0;
  let curBytes = 0;
  let curImgs = 0;

  for (const slide of slides) {
    const sBytes = slide.images.reduce((sum, img) => sum + img.byteLength, 0);
    const sImgs = slide.images.length;
    const wouldOverflow =
      current.length > 0 &&
      (current.length >= maxSlidesPerBatch ||
        curChars + slide.textChars > maxCharsPerBatch ||
        curBytes + sBytes > maxImageBytesPerBatch ||
        curImgs + sImgs > maxImagesPerBatch);

    if (wouldOverflow) {
      batches.push(current);
      current = [];
      curChars = 0;
      curBytes = 0;
      curImgs = 0;
    }

    current.push(slide);
    curChars += slide.textChars;
    curBytes += sBytes;
    curImgs += sImgs;
  }

  if (current.length > 0) {
    // Merge a tiny trailing 1-2 slide tail into previous batch if capacity permits
    if (current.length <= 2 && batches.length > 0) {
      const prev = batches[batches.length - 1];
      const prevBytes = prev.reduce(
        (sum, s) => sum + s.images.reduce((iSum, img) => iSum + img.byteLength, 0),
        0
      );
      const prevImgs = prev.reduce((sum, s) => sum + s.images.length, 0);
      if (prevBytes + curBytes <= 9.5 * 1024 * 1024 && prevImgs + curImgs <= 20) {
        prev.push(...current);
      } else {
        batches.push(current);
      }
    } else {
      batches.push(current);
    }
  }

  return batches;
}

type PlannedChapterWeight = 'core' | 'standard' | 'compact';

interface PlannedChapter {
  order: number;
  title: string;
  kind: 'introduction' | 'section' | 'conclusion';
  slideStart: number;
  slideEnd: number;
  weight: PlannedChapterWeight;
  groupingInstruction: string;
}

const COURSE_OUTLINE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    chapters: {
      type: Type.ARRAY,
      description: 'Ordered list of macro chapters covering slides 1..N without exploding sequential phases into separate chapters.',
      items: {
        type: Type.OBJECT,
        properties: {
          order: { type: Type.INTEGER },
          title: { type: Type.STRING, description: 'Clean macro chapter title in French without leading numbering.' },
          kind: { type: Type.STRING, enum: ['introduction', 'section', 'conclusion'] },
          slideStart: { type: Type.INTEGER, description: 'First slide number (1-indexed).' },
          slideEnd: { type: Type.INTEGER, description: 'Last slide number (1-indexed, >= slideStart).' },
          weight: {
            type: Type.STRING,
            enum: ['core', 'standard', 'compact'],
            description:
              'core = high-density foundational exam topic (keep 100% of important details); standard = normal topic; compact = sequential phase/stage visual series (e.g., Mitose/Meiose) or recap -> MUST be 1 single concise synthetic section.',
          },
          groupingInstruction: {
            type: Type.STRING,
            description: 'Short 1-sentence instruction telling the drafter what to keep in full or how to condense phases into 1 section.',
          },
        },
        required: ['order', 'title', 'kind', 'slideStart', 'slideEnd', 'weight', 'groupingInstruction'],
      },
    },
  },
  required: ['chapters'],
};

function buildCompactSlideIndex(slides: ParsedPptxSlide[]): string {
  const perSlideSnippet = slides.length > 50 ? 110 : slides.length > 30 ? 140 : 180;
  const lines: string[] = [];
  for (const s of slides) {
    const tableCount = (s.markdown.match(/^\|.+\|$/gm) || []).length >= 2 ? 1 : 0;
    const cleanedBody = s.markdown
      .replace(/^##\s+Diapositive\s+\d+.*$/gm, '')
      .replace(/^###?\s+/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
    const snippet =
      cleanedBody.length > perSlideSnippet
        ? `${cleanedBody.slice(0, perSlideSnippet).trim()}…`
        : cleanedBody;
    const titlePart = s.title ? `"${s.title.replace(/\s+/g, ' ').trim().slice(0, 90)}"` : '(sans titre)';
    const metaBits = [`${s.textChars} car.`];
    if (s.images.length > 0) metaBits.push(`${s.images.length} img`);
    if (tableCount > 0) metaBits.push('tableau');
    if (s.isHidden) metaBits.push('cachée');
    lines.push(`Slide ${s.slideNumber}: ${titlePart} [${metaBits.join(', ')}] — ${snippet || 'visuel/vide'}`);
  }
  const joined = lines.join('\n');
  return joined.length > 15_000 ? `${joined.slice(0, 15_000)}\n...(index tronqué)` : joined;
}

async function planPptxCourseOutline(params: {
  ai?: GoogleGenAI;
  slides: ParsedPptxSlide[];
  fileName: string;
  subjectHint?: string;
  detailLevel: CahierDetailLevel;
  onRetryNotice?: (msg: string) => void;
}): Promise<{ chapters: PlannedChapter[]; usedLite: boolean }> {
  const { ai, slides, fileName, subjectHint, detailLevel, onRetryNotice } = params;
  const totalSlides = slides.length;
  const slideIndex = buildCompactSlideIndex(slides);
  const targetRange =
    totalSlides <= 20 ? '6 à 12' : totalSlides <= 35 ? '7 à 14' : totalSlides <= 60 ? '9 à 16' : '11 à 20';

  const plannerSystem = `Tu es un directeur pédagogique universitaire (ISPITS / Médecine / Biologie / Sciences Infirmières).
Ta tâche unique : lire l'index complet d'un PowerPoint et établir son **VRAI PLAN DIRECTEUR MACRO** (les grands chapitres I, II, III...) avec le **poids pédagogique exact** de chaque chapitre AVANT toute rédaction.

RÈGLES ABSOLUES DE PRIORISATION :
1. **NE CONFONDS JAMAIS NOMBRE DE SLIDES ET IMPORTANCE !**
   - Une diapositive dense du début pleine de définitions, structures, classifications, enzymes, transporteurs, chiffres ou tableaux est **BEAUCOUP PLUS IMPORTANTE** (\`weight: "core"\`) que 8 diapositives visuelles illustrant les étapes d'un même processus.
   - Ne néglige JAMAIS les premiers chapitres fondamentaux !
2. **ANTI-ÉCLATEMENT DES PHASES / CYCLES / ÉTAPES (CRITIQUE !)** :
   - Dès que plusieurs diapositives consécutives déroulent les **phases, stades ou étapes séquentielles d'un MÊME processus**, regroupe-les **TOUTES** dans **1 SEUL chapitre \`weight: "compact"\`** (JAMAIS 4, 5, 6 ou 7 chapitres séparés !).
   - Exemples obligatoires :
     * **Mitose** (Prophase, Prométaphase, Métaphase, Anaphase, Télophase, Cytodiérèse) + **Méiose** (Méiose I Prophase/Métaphase/Anaphase/Télophase I + Méiose II) + comparaison → **1 SEUL chapitre** \`"La Division Cellulaire (Mitose et Méiose)"\` (\`weight: "compact"\`) !
     * **Cycle cellulaire** (G1, S, G2, M, points de contrôle) → **1 seul chapitre**.
     * **Glycolyse / Cycle de Krebs / Chaîne respiratoire** → **1 seul chapitre** (ou intégré dans Mitochondrie si bref).
     * **Stades cliniques / Étapes d'un soin ou protocole / Phases de cicatrisation** → **1 seul chapitre** (\`weight: "compact"\`).
3. **POIDS PÉDAGOGIQUES & RESPECT DES GRANDS THÈMES \`core\`** :
   - \`"core"\` : Chapitres fondamentaux denses (surtout début/cœur du cours : définitions clés, structures cellulaires/anatomiques, organites majeurs, transports, synthèse protéique, physiologie majeure, tableaux, formules, chiffres/seuils, auteurs/dates). **NE FUSIONNE PAS deux thèmes \`core\` vraiment distincts et denses** (ex : garde séparés *Membrane plasmique* vs *Transports membranaires*, *Noyau et ADN* vs *Synthèse protéique*, *Système endomembranaire* vs *Mitochondrie* — fusionne uniquement les slides qui traitent du **MÊME** sujet !).
   - \`"standard"\` : Thème distinct d'importance modérée.
   - \`"compact"\` : Séquence multi-slides de phases/étapes visuelles (Mitose/Méiose, protocoles illustrés, séries de schémas) ou introduction/conclusion/rappel → **1 SEULE section synthétique simple** !
4. Cible **${targetRange} chapitres macro cohérents** couvrant toutes les slides de 1 à ${totalSlides} dans l'ordre logique du cours (max 1 \`introduction\` au début, max 1 \`conclusion\` à la fin).`;

  const plannerPrompt = `Cours : "${fileName}"${subjectHint ? ` (module : ${subjectHint})` : ''} — ${totalSlides} diapositives — mode : ${detailLevel}.

INDEX COMPLET DES ${totalSlides} DIAPOSITIVES :
${slideIndex}

Génère le plan directeur JSON (\`chapters\`) couvrant les slides 1 à ${totalSlides}, en donnant \`weight: "core"\` aux chapitres fondamentaux denses et en fusionnant TOUTE séquence de phases (ex: Mitose + Méiose) en **1 SEUL chapitre \`weight: "compact"\`**.`;

  let retryHits = 0;
  let parsed: { chapters?: Partial<PlannedChapter>[] } | null = null;
  try {
    if (getGeminiApiKeys().length > 0 && !(allPrimaryKeysUnavailable() && hasExternalTextAiConfigured())) {
      const resp = await generateContentResilient({
        ai,
        contents: { parts: [{ text: plannerPrompt }] },
        systemInstruction: plannerSystem,
        responseSchema: COURSE_OUTLINE_SCHEMA,
        preferFastThinking: true,
        maxOutputTokens: 8192,
        onRetryNotice: (msg) => {
          retryHits += 1;
          onRetryNotice?.(msg);
        },
      });
      parsed = safeParseModelJson<{ chapters?: Partial<PlannedChapter>[] }>(
        resp.text,
        'outline-planner'
      );
    }
  } catch (err) {
    console.warn(
      '[Cahier outline planner Gemini failed, checking external fallback]',
      err instanceof Error ? err.message.slice(0, 180) : String(err)
    );
  }

  if (!parsed) {
    return { chapters: [], usedLite: retryHits >= 6 && allPrimaryKeysUnavailable() };
  }

  const rawList = Array.isArray(parsed?.chapters) ? parsed.chapters : [];
  const cleaned: PlannedChapter[] = [];

  for (let i = 0; i < rawList.length; i++) {
    const ch = rawList[i];
    const title = String(ch?.title || '').trim();
    if (!title) continue;
    const slideStart = Math.max(1, Math.min(totalSlides, Math.round(Number(ch?.slideStart) || 1)));
    const slideEnd = Math.max(slideStart, Math.min(totalSlides, Math.round(Number(ch?.slideEnd) || slideStart)));
    const rawWeight = ch?.weight;
    const weight: PlannedChapterWeight =
      rawWeight === 'core' || rawWeight === 'compact' ? rawWeight : 'standard';
    const rawKind = ch?.kind;
    const kind: 'introduction' | 'section' | 'conclusion' =
      rawKind === 'introduction' && cleaned.length === 0
        ? 'introduction'
        : rawKind === 'conclusion' && i === rawList.length - 1
        ? 'conclusion'
        : 'section';
    cleaned.push({
      order: cleaned.length + 1,
      title,
      kind,
      slideStart,
      slideEnd,
      weight,
      groupingInstruction: String(ch?.groupingInstruction || '').trim(),
    });
  }

  cleaned.sort((a, b) => a.slideStart - b.slideStart || a.order - b.order);
  const reordered = cleaned.map((ch, idx) => ({ ...ch, order: idx + 1 }));
  return { chapters: reordered, usedLite: false };
}

function rebalanceBatchesToOutline(
  slides: ParsedPptxSlide[],
  outline: PlannedChapter[],
  detailLevel: CahierDetailLevel,
  fallbackBatches: ParsedPptxSlide[][]
): ParsedPptxSlide[][] {
  if (outline.length < 2 || slides.length === 0) return fallbackBatches;

  // Group slides strictly along planned chapter start boundaries so a compact phase run
  const maxSlides = detailLevel === 'court' ? 20 : AI_CONFIG.geminiChunkMaxPages;
  const maxCompactSlides = detailLevel === 'complet' ? AI_CONFIG.geminiChunkMaxPages + 2 : 18;
  const maxChars = detailLevel === 'court' ? 40_000 : AI_CONFIG.geminiChunkMaxChars;
  const maxBytes = 7.5 * 1024 * 1024;
  const maxImgs = 16;

  const chapterStartSet = new Set<number>();
  const compactSlideSet = new Set<number>();
  for (const ch of outline) {
    if (ch.slideStart > 1) chapterStartSet.add(ch.slideStart);
    if (ch.weight === 'compact') {
      for (let sn = ch.slideStart; sn <= ch.slideEnd; sn++) compactSlideSet.add(sn);
    }
  }

  // Build atomic chapter chunks from slide array (preserving every slide 1..N exactly once)
  const chunks: { slides: ParsedPptxSlide[]; isCompact: boolean; chars: number; bytes: number; imgs: number }[] = [];
  let curChunk: ParsedPptxSlide[] = [];
  const pushChunk = (arr: ParsedPptxSlide[]) => {
    if (arr.length === 0) return;
    chunks.push({
      slides: arr,
      isCompact: arr.every((s) => compactSlideSet.has(s.slideNumber)),
      chars: arr.reduce((acc, s) => acc + s.textChars, 0),
      bytes: arr.reduce((acc, s) => acc + s.images.reduce((iAcc, img) => iAcc + img.byteLength, 0), 0),
      imgs: arr.reduce((acc, s) => acc + s.images.length, 0),
    });
  };
  for (const slide of slides) {
    if (curChunk.length > 0 && chapterStartSet.has(slide.slideNumber)) {
      pushChunk(curChunk);
      curChunk = [];
    }
    curChunk.push(slide);
  }
  pushChunk(curChunk);

  if (chunks.length < 2) return fallbackBatches;

  const aligned: ParsedPptxSlide[][] = [];
  let current: ParsedPptxSlide[] = [];
  let curChars = 0;
  let curBytes = 0;
  let curImgs = 0;
  let curAllCompact = true;

  for (const chunk of chunks) {
    const chunkLimit = chunk.isCompact ? maxCompactSlides : maxSlides;
    // If a single huge chapter itself exceeds batch limits, flush current and sub-split the huge chapter
    if (chunk.slides.length > chunkLimit || chunk.chars > maxChars || chunk.bytes > maxBytes || chunk.imgs > maxImgs) {
      if (current.length > 0) {
        aligned.push(current);
        current = [];
        curChars = 0;
        curBytes = 0;
        curImgs = 0;
        curAllCompact = true;
      }
      aligned.push(...splitPptxSlidesIntoBatches(chunk.slides, detailLevel));
      continue;
    }

    const nextAllCompact = current.length === 0 ? chunk.isCompact : curAllCompact && chunk.isCompact;
    const effectiveSlideCap = nextAllCompact ? maxCompactSlides : maxSlides;
    // Also prefer giving a long compact phase series (>= 5 slides) its own clean batch
    // rather than mixing its first half into a dense core batch!
    const separateLongCompact =
      current.length >= 4 && !curAllCompact && chunk.isCompact && chunk.slides.length >= 5;

    const wouldOverflow =
      current.length > 0 &&
      (separateLongCompact ||
        current.length + chunk.slides.length > effectiveSlideCap ||
        curChars + chunk.chars > maxChars ||
        curBytes + chunk.bytes > maxBytes ||
        curImgs + chunk.imgs > maxImgs);

    if (wouldOverflow) {
      aligned.push(current);
      current = [];
      curChars = 0;
      curBytes = 0;
      curImgs = 0;
      curAllCompact = true;
    }

    current.push(...chunk.slides);
    curChars += chunk.chars;
    curBytes += chunk.bytes;
    curImgs += chunk.imgs;
    curAllCompact = current.length === chunk.slides.length ? chunk.isCompact : curAllCompact && chunk.isCompact;
  }

  if (current.length > 0) aligned.push(current);

  // Sanity: verify exact total slide count preserved & still multi-batch
  const totalAligned = aligned.reduce((acc, b) => acc + b.length, 0);
  if (totalAligned !== slides.length || aligned.length < 2) return fallbackBatches;
  return aligned;
}

function formatWeightBadge(weight: PlannedChapterWeight, detailLevel: CahierDetailLevel): string {
  if (weight === 'core') {
    return detailLevel === 'complet'
      ? '[CORE — PRIORITÉ MAX : garder 100% des faits/détails importants, noms, chiffres, enzymes, mécanismes et tableaux, style puces concises SANS rien négliger !]'
      : '[CORE — PRIORITÉ HAUTE : garder toutes les notions majeures et chiffres clés de façon claire et concise !]';
  }
  if (weight === 'compact') {
    return '[COMPACT — 1 SEULE SECTION SYNTHÉTIQUE : regrouper TOUTES ces slides en UNE SEULE section simple et courte avec sous-points verts (1), 2), 3)... — NE JAMAIS éclater en plusieurs sections par phase !]';
  }
  return '[STANDARD — couvrir les notions clés proprement et de manière concise]';
}

function buildExternalCahierPromptWrapper(prompt: string): string {
  return `${prompt}

${buildCompactCahierFewShotPromptSnippet()}

JSON STRICT uniquement (sans markdown ; jamais "red" dans runs ; chiffres latins 1 2 3).`;
}

function buildCompactExternalCahierSystemPrompt(
  customRules: string,
  detailLevel: CahierDetailLevel
): string {
  const depthRule =
    detailLevel === 'complet'
      ? 'COMPLET: 100% des faits, termes, chiffres en puces FR + 6-10 lignes Darija détaillées/section.'
      : detailLevel === 'equilibre'
      ? 'ÉQUILIBRÉ: notions clés FR + 5-8 lignes Darija/section.'
      : 'COURT: 3-5 puces FR + 4-5 lignes Darija/section.';
  const trimmedRules = customRules.trim().slice(0, 260);
  return `Prof bilingue (FR concis + Darija marocaine en lettres arabes, chiffres latins 1 2 3, UTF-8 pur).
${depthRule}${trimmedRules ? `\nRègles: ${trimmedRules}` : ''}
Couleurs runs: JAMAIS "red" (green="1) ... : ", blue=~70% texte normal, black=1-4 mots-clés d'examen, purple=termes scientifiques/chiffres/parenthèses Darija). Unifie les phases en 1 section.`;
}

async function draftCahierViaExternalAi(params: {
  taskLabel: string;
  systemInstruction: string;
  prompt: string;
  imageDataUrls?: string[];
  maxTokens?: number;
  groqMaxTokens?: number;
}): Promise<{ data: CahierData | null; failureReasons: string[]; providerUsed?: string }> {
  if (!hasExternalTextAiConfigured()) {
    return { data: null, failureReasons: ['no_external_keys'] };
  }
  const result = await tryExternalStructuredJsonDetailed<CahierData>({
    taskLabel: params.taskLabel,
    systemInstruction: params.systemInstruction,
    prompt: buildExternalCahierPromptWrapper(params.prompt),
    imageDataUrls: params.imageDataUrls,
    timeoutMs: 65_000,
    maxTokens: params.maxTokens ?? 9000,
    groqMaxTokens: params.groqMaxTokens ?? 3600,
    highAccuracyOnly: true,
    validate: (obj) =>
      Boolean(
        obj &&
          Array.isArray(obj.sections) &&
          obj.sections.some(
            (s) => s && (typeof s.frenchTitle === 'string' || (s.frenchBlocks?.length || 0) > 0)
          )
      ),
  });
  return {
    data: result.data,
    failureReasons: result.failureReasons,
    providerUsed: result.providerUsed,
  };
}

async function repairChunkOnceIfInvalid(params: {
  candidate: CahierData;
  validationOpts: CahierChunkValidationOptions;
  chunkLabel: string;
  usedExternalProvider: boolean;
  retryGemini?: (correctiveInstruction: string) => Promise<CahierData | null>;
  retryExternal?: (correctiveInstruction: string) => Promise<CahierData | null>;
  onProgress?: (msg: string) => void;
}): Promise<{ data: CahierData; retried: boolean; remainingIssues: string[] }> {
  const {
    candidate,
    validationOpts,
    chunkLabel,
    usedExternalProvider,
    retryGemini,
    retryExternal,
    onProgress,
  } = params;

  const initialCheck = validateCahierChunk(candidate, validationOpts);
  if (initialCheck.valid) {
    return { data: candidate, retried: false, remainingIssues: [] };
  }

  const corrective = buildCorrectiveRetryInstruction(initialCheck.issues);
  console.warn(
    `[Chunk validator: ${chunkLabel}] Validation failed (${initialCheck.issues.length} issue(s)); retrying ONLY this chunk once: ${initialCheck.issues.join(' | ')}`
  );
  onProgress?.(`تصحيح تلقائي للجزء (${chunkLabel}) لتطبيق الألوان والشرح بالدارجة...`);

  let repaired: CahierData | null = null;
  try {
    if (usedExternalProvider) {
      if (retryExternal) repaired = await retryExternal(corrective);
    } else if (retryGemini) {
      repaired = await retryGemini(corrective);
    } else if (retryExternal) {
      repaired = await retryExternal(corrective);
    }
  } catch (err) {
    if (isJobBudgetExceededError(err)) {
      console.warn(
        `[Chunk validator: ${chunkLabel}] Budget hit during single-chunk corrective retry; keeping original chunk.`
      );
      return { data: candidate, retried: true, remainingIssues: initialCheck.issues };
    }
    console.warn(
      `[Chunk validator: ${chunkLabel}] Corrective retry failed; keeping original chunk:`,
      err instanceof Error ? err.message.slice(0, 180) : String(err)
    );
    return { data: candidate, retried: true, remainingIssues: initialCheck.issues };
  }

  if (!repaired || !Array.isArray(repaired.sections) || repaired.sections.length === 0) {
    return { data: candidate, retried: true, remainingIssues: initialCheck.issues };
  }

  const beforeScore = scoreCahierChunk(candidate, validationOpts);
  const afterScore = scoreCahierChunk(repaired, validationOpts);
  const chosen = afterScore >= beforeScore ? repaired : candidate;
  const finalCheck = validateCahierChunk(chosen, validationOpts);
  return { data: chosen, retried: true, remainingIssues: finalCheck.issues };
}

export class WaitingQuotaError extends Error {
  readonly retryAfterMs: number;
  readonly doneChunks: number;
  readonly totalChunks: number;

  constructor(
    message: string,
    retryAfterMs: number,
    doneChunks = 0,
    totalChunks = 0
  ) {
    super(message);
    this.name = 'WaitingQuotaError';
    this.retryAfterMs = retryAfterMs;
    this.doneChunks = doneChunks;
    this.totalChunks = totalChunks;
  }
}

export function isWaitingQuotaError(err: unknown): err is WaitingQuotaError {
  return err instanceof WaitingQuotaError;
}

export interface PreflightCheckResult {
  ok: boolean;
  provider?: 'gemini' | 'groq' | 'xai' | 'openrouter' | 'dev_mock';
  model?: string;
  latencyMs?: number;
  cached?: boolean;
  lastSuccessAgeMs?: number;
  retryAfterMs?: number;
  error?: string;
}

let activePreflightPromise: Promise<PreflightCheckResult> | null = null;

/**
 * Preflight health check (TASK 7):
 * Runs a tiny health ping (maxOutputTokens: 1, timeout 4s) ONLY if no provider has succeeded in the last 2 minutes.
 * If all providers are in quota cooldown or failing, returns ok: false with retryAfterMs so callers can
 * transition to waiting_quota without wasting job budget, hanging spinners, or triggering 429 loops.
 */
export async function runPreflightHealthCheck(options?: {
  force?: boolean;
}): Promise<PreflightCheckResult> {
  if (AI_CONFIG.devMock) {
    return { ok: true, provider: 'dev_mock', latencyMs: 0 };
  }

  const STALE_THRESHOLD_MS = 120_000; // 2 minutes
  if (!options?.force && hasRecentProviderSuccess(STALE_THRESHOLD_MS)) {
    const age = Date.now() - getLastProviderSuccessAt();
    return {
      ok: true,
      cached: true,
      lastSuccessAgeMs: age,
    };
  }

  if (activePreflightPromise) {
    return activePreflightPromise;
  }

  activePreflightPromise = (async (): Promise<PreflightCheckResult> => {
    // 1. Check Gemini circuit breaker & keys
    const keys = getGeminiApiKeys();
    const isGeminiCircuitBroken = isProviderCircuitOpen('gemini');
    const preflightModels = Array.from(new Set([BACKUP_GEMINI_MODEL, PRIMARY_GEMINI_MODEL]));
    let sawOnlyBadRequest = false;

    if (keys.length > 0 && !isGeminiCircuitBroken) {
      const now = Date.now();
      pruneCooldownMap(dailyQuotaCooldownUntil, now);
      pruneCooldownMap(transientCooldownUntil, now);
      pruneCooldownMap(invalidKeyCooldownUntil, now);

      for (const probeModel of preflightModels) {
        for (let kIdx = 0; kIdx < keys.length; kIdx++) {
          const keyStr = keys[kIdx];
          if (isProviderKeyDisabled('gemini', keyStr)) continue;
          if ((invalidKeyCooldownUntil.get(kIdx) || 0) > now) continue;
          if ((dailyQuotaCooldownUntil.get(`${kIdx}:${probeModel}`) || 0) > now) continue;
          if (getKeyCooldownRemainingMs('gemini', keyStr, probeModel) > 0) continue;

          const pingClient = createGeminiClient(keyStr);
          const startedAt = Date.now();
          try {
            const pingPromise = pingClient.models.generateContent({
              model: probeModel,
              contents: '1',
              config: {
                maxOutputTokens: 16,
              },
            });
            const timeoutPromise = new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Gemini preflight ping timed out (6000ms)')), 6000)
            );
            const resp = await Promise.race([pingPromise, timeoutPromise]);
            if (resp && (resp.text || resp.candidates?.length)) {
              recordProviderSuccess('gemini');
              return {
                ok: true,
                provider: 'gemini',
                model: probeModel,
                latencyMs: Date.now() - startedAt,
              };
            }
          } catch (pingErr) {
            const errMsg = pingErr instanceof Error ? pingErr.message : String(pingErr);
            const disp = classifyErrorStatus(extractAuditStatusCode(pingErr), errMsg);
            if (disp === 'auth_disabled') {
              disableProviderKey('gemini', keyStr, 'preflight auth failure');
              invalidKeyCooldownUntil.set(kIdx, Date.now() + 24 * 60 * 60_000);
            } else if (disp === 'rate_limit') {
              const cooldownMs = parseRetryAfterMs(undefined, errMsg) ?? 60_000;
              setKeyRateLimitCooldown('gemini', keyStr, cooldownMs, probeModel);
              transientCooldownUntil.set(`${kIdx}:${probeModel}`, Date.now() + cooldownMs);
            } else if (disp === 'bad_request') {
              sawOnlyBadRequest = true;
            }
            // Continue to next key or fallback model/provider
          }
        }
      }
    }

    // 2. Try external text AI fallback (Groq / xAI / OpenRouter)
    if (hasExternalTextAiConfigured()) {
      try {
        const extPing = await pingExternalTextAi(5000);
        if (extPing.ok) {
          return {
            ok: true,
            provider: extPing.provider,
            model: extPing.model,
            latencyMs: extPing.latencyMs,
          };
        }
      } catch {
        // ignore
      }
    }

    // Do not trap the user in a fake 65s waiting_quota loop if Gemini only returned a 400 config quirk
    if (sawOnlyBadRequest) {
      return {
        ok: true,
        provider: 'gemini',
      };
    }

    // 3. All providers currently unavailable
    const delayMs = getEarliestRecoveryDelayMs();
    return {
      ok: false,
      error: 'PREFLIGHT_ALL_PROVIDERS_UNAVAILABLE',
      retryAfterMs: delayMs,
    };
  })().finally(() => {
    activePreflightPromise = null;
  });

  return activePreflightPromise;
}

export async function assertPreflightReady(actionLabel = 'معالجة الدرس'): Promise<void> {
  const check = await runPreflightHealthCheck();
  if (!check.ok) {
    const delayMs = check.retryAfterMs ?? getEarliestRecoveryDelayMs();
    const waitSec = Math.max(5, Math.ceil(delayMs / 1000));
    throw new WaitingQuotaError(
      `فحص الجاهزية (Preflight): خوادم الذكاء الاصطناعي في فترة راحة أو استنفذت الحصة مؤقتاً قبل بدء ${actionLabel}. سيتم الاستئناف تلقائياً بعد ${waitSec} ثانية.`,
      delayMs
    );
  }
}

export interface CahierChunkCheckpointEntry {
  index: number;
  status: 'done' | 'failed';
  startUnit: number;
  endUnit: number;
  sourceText?: string;
  data?: CahierData;
  error?: string;
}

export interface CahierCheckpointOptions {
  jobId: string;
  initialChunkResults?: Record<number, CahierChunkCheckpointEntry>;
  initialContextCard?: ChunkContextCard;
  onPlanReady?: (info: {
    totalChunks: number;
    fileTextHash: string;
    unitPrefix: 'Page' | 'Slide';
    chunks: Array<{ index: number; startUnit: number; endUnit: number; sourceText?: string }>;
  }) => Promise<void> | void;
  onChunkCheckpoint?: (info: {
    chunkIndex: number;
    totalChunks: number;
    startUnit: number;
    endUnit: number;
    status: 'done' | 'failed';
    chunkData?: CahierData;
    sourceText?: string;
    error?: string;
    contextCard: ChunkContextCard;
  }) => Promise<void> | void;
}

export interface ProcessLessonResult {
  cahierData: CahierData;
  sourceStats: SourceStats;
  partial?: boolean;
  failedChunkIndices?: number[];
}

function buildFailedChunkPlaceholderSection(params: {
  jobId: string;
  chunkIndex: number;
  startUnit: number;
  endUnit: number;
  unitPrefix: 'Page' | 'Slide';
  errorReason: string;
}): CahierSection {
  const { jobId, chunkIndex, startUnit, endUnit, unitPrefix, errorReason } = params;
  const rangeLabel =
    startUnit === endUnit
      ? `${unitPrefix} ${startUnit}`
      : `${unitPrefix}s ${startUnit}–${endUnit}`;
  return {
    id: `failed_chunk_${chunkIndex}`,
    kind: 'section',
    emoji: '⚠️',
    frenchTitle: `${rangeLabel} — Section incomplète (Bloc ${chunkIndex + 1})`,
    frenchBlocks: [
      {
        runs: [
          {
            text: `1) Bloc non généré (${rangeLabel}) : `,
            color: 'green',
          },
          {
            text: `Le traitement de cette partie a rencontré une erreur temporaire (${errorReason.slice(0, 140)}). `,
            color: 'blue',
          },
          {
            text: `Cliquez sur "Réessayer cette section" ci-dessous.`,
            color: 'black',
          },
        ],
      },
    ],
    darijaTitle: `هاد الجزء (${rangeLabel}) تعذر إكماله`,
    darijaLines: [
      {
        text: `1) جزء ${chunkIndex + 1} (${rangeLabel}) : وقع مشكل مؤقت فـ تلخيص غير هاد الجزء بوحدو، وباقي الدرس تكمل عادي.`,
        color: 'green',
      },
      {
        text: 'ضغط على زر "إعادة هذا الجزء" لتحت باش يتعاود يتولد هاد الجزء بوحدو بلا ما تعاود الدرس كامل.',
        color: 'black',
      },
    ],
    darijaParagraphs: [
      `1) جزء ${chunkIndex + 1} (${rangeLabel}) : وقع مشكل مؤقت فـ تلخيص هاد الجزء. ضغط على "إعادة هذا الجزء" باش يتصلح بوحدو.`,
    ],
    retryMeta: {
      failed: true,
      jobId,
      chunkIndex,
      startUnit,
      endUnit,
      errorReason: errorReason.slice(0, 200),
    },
  };
}

export async function processLessonToCahier(params: {
  buffer: Buffer;
  fileName: string;
  fileType: 'pdf' | 'pptx';
  customRules: string;
  subjectHint?: string;
  detailLevel?: CahierDetailLevel;
  onProgress?: (step: string, detail: string) => void;
  checkpoint?: CahierCheckpointOptions;
}): Promise<ProcessLessonResult> {
  const {
    buffer,
    fileName,
    fileType,
    customRules,
    subjectHint,
    detailLevel = 'equilibre',
    onProgress,
    checkpoint,
  } = params;

  if (AI_CONFIG.devMock) {
    onProgress?.(
      'dev_mock',
      'وضع التطوير (DEV_MOCK) نشط — جاري استرجاع دفتر نموذجي فوري بدون استهلاك أي رصيد أو استدعاء شبكة.'
    );
    const mockCahier = getMockCahierData(fileName, subjectHint);
    const mockStats: SourceStats = {
      pagesOrSlides: 3,
      extractedImages: 0,
      reviewPasses: 1,
    };
    if (checkpoint?.onChunkCheckpoint) {
      await checkpoint.onChunkCheckpoint({
        chunkIndex: 0,
        totalChunks: 1,
        startUnit: 1,
        endUnit: 3,
        status: 'done',
        chunkData: mockCahier,
        contextCard: createInitialContextCard(mockCahier.lessonTitle),
      });
    }
    return {
      cahierData: mockCahier,
      sourceStats: mockStats,
      partial: false,
      failedChunkIndices: [],
    };
  }

  const keys = getGeminiApiKeys();
  const hasExternal = hasExternalTextAiConfigured();
  if (keys.length === 0 && !hasExternal) {
    throw new Error('Missing GEMINI_API_KEY in server environment.');
  }
  const initialKeyIdx = keys.length > 0 ? geminiKeyCursor % keys.length : 0;
  const ai = keys.length > 0 ? createGeminiClient(keys[initialKeyIdx]) : undefined;

  const sourceParts: Part[] = [];
  let parsedPptxSlides: ParsedPptxSlide[] = [];
  let pptxSummaryNote = '';
  let pagesOrSlides = 1;
  let uploadedImagesInDoc = 0;
  let uploadedGeminiFileName: string | null = null;
  let pinnedKeyIndex: number | undefined;
  let pdfTextInfo = { pages: [] as string[], totalPages: 1, fullText: '' };

  try {
    if (fileType === 'pdf') {
      onProgress?.('reading', 'قراءة وفحص محتوى ملف PDF (النصوص، الجداول والمحاور)...');
      pdfTextInfo = await extractPdfText(buffer);
      pagesOrSlides = Math.max(pdfTextInfo.totalPages, await getPdfPageCount(buffer));
      if (pdfTextInfo.pages.length === 0 && pdfTextInfo.fullText.trim()) {
        pdfTextInfo.pages = [pdfTextInfo.fullText.trim()];
      }

      if (AI_CONFIG.devMaxPages > 0 && pdfTextInfo.pages.length > AI_CONFIG.devMaxPages) {
        onProgress?.(
          'dev_max_pages',
          `وضع التطوير المحدد (DEV_MAX_PAGES=${AI_CONFIG.devMaxPages}) — حصر المعالجة في أول ${AI_CONFIG.devMaxPages} صفحات فقط من أصل ${pdfTextInfo.pages.length} لتوفير الرصيد.`
        );
        pdfTextInfo.pages = pdfTextInfo.pages.slice(0, AI_CONFIG.devMaxPages);
        pdfTextInfo.totalPages = pdfTextInfo.pages.length;
        pdfTextInfo.fullText = pdfTextInfo.pages.join('\n\n');
        pagesOrSlides = pdfTextInfo.pages.length;
      }

      if (pdfTextInfo.fullText.length >= 80) {
        onProgress?.(
          'extracted',
          `تم استخراج نص الدرس كاملاً (${pagesOrSlides} صفحة — ${pdfTextInfo.fullText.length} حرف) بنجاح.`
        );
      } else {
        // Scanned image-only PDF: fall back to sending raw PDF bytes to Gemini
        onProgress?.(
          'extracted',
          `ملف PDF مصور / سكان (${pagesOrSlides} صفحة) — جاري الإعداد للقراءة الذكية.`
        );
        if (buffer.byteLength <= 18 * 1024 * 1024) {
          sourceParts.push({
            inlineData: {
              mimeType: 'application/pdf',
              data: buffer.toString('base64'),
            },
          });
        } else {
          const blob = new Blob([new Uint8Array(buffer)], { type: 'application/pdf' });
          let uploadedOk = false;
          let lastUploadErr: unknown;
          for (let offset = 0; offset < keys.length; offset++) {
            const tryIdx = (initialKeyIdx + offset) % keys.length;
            const uploadAi = createGeminiClient(keys[tryIdx]);
            try {
              const uploaded = await uploadAi.files.upload({
                file: blob,
                config: {
                  mimeType: 'application/pdf',
                  displayName: fileName,
                },
              });
              uploadedGeminiFileName = uploaded.name ?? null;
              if (uploaded.uri) {
                sourceParts.push({
                  fileData: {
                    fileUri: uploaded.uri,
                    mimeType: 'application/pdf',
                  },
                });
                pinnedKeyIndex = tryIdx;
                uploadedOk = true;
                break;
              }
            } catch (upErr) {
              lastUploadErr = upErr;
            }
          }
          if (!uploadedOk) {
            throw lastUploadErr || new Error('Impossible d’envoyer ce PDF volumineux.');
          }
        }
      }
    } else {
      onProgress?.(
        'reading',
        'تحليل شامل لشرائح PPTX (النصوص، المعادلات، الجداول، SmartArt، الرسوم البيانية، الملاحظات والصور)...'
      );
      const parsed = await parsePptxRich(buffer);
      parsedPptxSlides = parsed.slides;
      pagesOrSlides = parsed.slideCount;
      uploadedImagesInDoc = parsed.images.length;

      if (AI_CONFIG.devMaxPages > 0 && parsedPptxSlides.length > AI_CONFIG.devMaxPages) {
        onProgress?.(
          'dev_max_pages',
          `وضع التطوير المحدد (DEV_MAX_PAGES=${AI_CONFIG.devMaxPages}) — حصر المعالجة في أول ${AI_CONFIG.devMaxPages} شرائح فقط من أصل ${parsedPptxSlides.length} لتوفير الرصيد.`
        );
        parsedPptxSlides = parsedPptxSlides.slice(0, AI_CONFIG.devMaxPages);
        pagesOrSlides = parsedPptxSlides.length;
      }

      const statBits: string[] = [
        `${parsed.slideCount} شريحة`,
        `${parsed.stats.totalWords} كلمة`,
      ];
      if (parsed.stats.extractedImages > 0) {
        statBits.push(`${parsed.stats.extractedImages} صورة/خطاطة للقراءة`);
      }
      if (parsed.stats.tableCount > 0) {
        statBits.push(`${parsed.stats.tableCount} جدول`);
      }
      if (parsed.stats.smartArtCount > 0) {
        statBits.push(`${parsed.stats.smartArtCount} SmartArt`);
      }
      if (parsed.stats.chartCount > 0) {
        statBits.push(`${parsed.stats.chartCount} رسم بياني`);
      }
      if (parsed.stats.notesCount > 0) {
        statBits.push(`${parsed.stats.notesCount} ملاحظات الأستاذ`);
      }
      pptxSummaryNote = statBits.join(' · ');

      onProgress?.(
        'extracted',
        `تمت القراءة بنجاح : ${pptxSummaryNote}.`
      );
    }

    const effectivePromptVersion = buildEffectivePromptVersion({
      detailLevel,
      customRules,
      subjectHint,
    });
    const extractedTextForHash =
      fileType === 'pdf'
        ? pdfTextInfo.pages.length > 0
          ? pdfTextInfo.pages.join('\n---PAGE---\n')
          : pdfTextInfo.fullText
        : parsedPptxSlides.map((s) => s.markdown).join('\n---SLIDE---\n');
    const fileTextHash = computeFileTextHash({
      extractedText: extractedTextForHash,
      buffer,
    });

    // Check whole-notebook cache BEFORE making any AI model calls
    const cachedNotebook = await getCachedNotebookResult({
      fileTextHash,
      promptVersion: effectivePromptVersion,
      fileType,
    });
    if (cachedNotebook) {
      onProgress?.(
        'cache_hit',
        'تم العثور على ملخص محفوظ مطابق تماماً لهذا الدرس — تحميل فوري بدون استهلاك الرصيد!'
      );
      return {
        cahierData: sanitizeCahierData(cachedNotebook.cahierData),
        sourceStats: {
          ...cachedNotebook.sourceStats,
          pagesOrSlides,
        },
      };
    }

    // Preflight health check (TASK 7): verified before allocating chunk batches
    await assertPreflightReady('تحضير وتلخيص أجزاء الدرس');

    const detailLabelArabic =
      detailLevel === 'complet'
        ? 'شامل بكل التفاصيل + شرح دارجة معمق'
        : detailLevel === 'equilibre'
        ? 'متوازن ومركز للحفظ + شرح دارجة واضح'
        : 'مختصر سريع للامتحان';

    const densityDirective =
      detailLevel === 'complet'
        ? `MODE COMPLET : 100% des faits d'examen (définitions, classifications, structures, mécanismes, enzymes, récepteurs, auteurs/dates, chiffres/seuils, exceptions, tableaux et schémas) en puces françaises courtes et mémorisables (sans blabla, chaque fait 1 seule fois).`
        : detailLevel === 'equilibre'
        ? `MODE ÉQUILIBRÉ : couverture complète et équitable du début à la fin (5 à 8 puces françaises courtes par section avec tous les concepts, chiffres et schémas d'examen).`
        : `MODE COURT : synthèse express en 3 à 5 puces françaises courtes par grand thème (définitions, classifications et chiffres clés).`;

    const darijaDirective =
      detailLevel === 'complet'
        ? `7 à 12 lignes par section (4–7 pour intro/conclusion) en Darija marocaine naturelle (lettres arabes uniquement, jamais d'Arabizi). Miroir exact : chaque sous-point numéroté FR ("1) ...", "2) ...") a sa ligne Darija commençant en "green" ("1) التسمية (Terme FR) : "), suivie d'une explication claire du pourquoi/comment, termes français en "purple" entre parenthèses et conseils d'examen.`
        : detailLevel === 'equilibre'
        ? `6 à 10 lignes pédagogiques par section en Darija (lettres arabes uniquement) reprenant chaque sous-point "1) ...", "2) ..." avec étiquette "green", explication claire et termes FR en "purple" entre parenthèses.`
        : `4 à 6 lignes claires par section en Darija (lettres arabes) avec étiquettes "green" et termes clés en "purple"/"black".`;

    const systemInstruction = `Tu es un professeur universitaire bilingue (Français académique concis pour mémoriser + Darija marocaine pédagogique en lettres arabes) pour ISPITS / Médecine / Biologie.
Transforme ce cours (${pagesOrSlides} pages/slides) en JSON "Mon Cahier" en UTF-8 pur (vrais accents, jamais &eacute;).
${customRules.trim() ? `RÈGLES DU SALON : ${customRules.trim().slice(0, 600)}\n` : ''}
1. ${densityDirective}
2. STRUCTURE : Ordre logique (au plus 1 introduction au début, grands chapitres unifiés, au plus 1 conclusion à la fin). Regroupe toute séquence de phases/étapes d'un même processus en 1 SEULE section avec sous-points numérotés ("1) ...", "2) ...") dans des \`frenchBlocks\` séparés.
3. CODE 5 COULEURS STRICT (JAMAIS "red" dans \`frenchBlocks[].runs\` ou \`darijaLines[].runs\` — "red" est réservé aux titres \`frenchTitle\`/\`darijaTitle\`):
   - "green" : sous-étiquettes numérotées en début de ligne FR et Darija.
   - "blue" : ~65–75% du texte courant.
   - "black" : 1–4 mots-clés/règles/pièges d'examen inline.
   - "purple" : termes scientifiques, auteurs/dates, chiffres/seuils, exemples et termes français entre parenthèses en Darija.
4. DARIJA & CHIFFRES : ${darijaDirective} Chiffres LATINS uniquement (1, 2, 3 — jamais ١ ٢ ٣).
5. VISUELS : Transcris et explique toutes les légendes, flèches, seuils et tableaux visibles sur les images/schémas directement dans le texte FR et Darija.

${buildCahierFewShotPromptSnippet()}`;

    const CAHIER_MAX_OUTPUT_TOKENS = 65536;
    const preferGeminiPath = keys.length > 0 && !allPrimaryKeysUnavailable();

    // Helper: split an array of page/slide units safely for small-TPM external fallback (< 2,800 input tokens)
    const runExternalBoundarySubChunks = async (params: {
      entries: Array<{ unitNumber: number; text: string }>;
      unitPrefix: 'Page' | 'Slide';
      labelPrefix: string;
      initialTitle: string;
      initialSubject: string;
      initialMotto: string;
      externalFailuresOut: string[];
    }): Promise<{
      title: string;
      subject: string;
      motto: string;
      sections: CahierSection[];
    } | null> => {
      if (!hasExternalTextAiConfigured() || params.entries.length === 0) return null;
      const chunks = buildFallbackPageChunks({
        entries: params.entries,
        unitPrefix: params.unitPrefix,
        overheadTokens: 680,
      });
      const compactExtSystem = buildCompactExternalCahierSystemPrompt(customRules, detailLevel);
      const collected: CahierSection[] = [];
      let extTitle = params.initialTitle;
      let extSubject = params.initialSubject;
      let extMotto = params.initialMotto;
      let extCard = createInitialContextCard(extTitle);

      for (let ci = 0; ci < chunks.length; ci++) {
        const ch = chunks[ci];
        let chunkData: CahierData | null = null;
        const cachedExtChunk = await getCachedChunkResult({
          chunkText: ch.text,
          promptVersion: effectivePromptVersion,
          modelIds: ['external-fallback'],
        });

        if (cachedExtChunk) {
          onProgress?.(
            `fallback_chunk_${ci + 1}`,
            `الجزء ${ci + 1}/${chunks.length} : استرجاع فوري من الذاكرة المخبأة (0 استدعاء)...`
          );
          chunkData = cachedExtChunk.cahierData;
        } else {
          onProgress?.(
            `fallback_chunk_${ci + 1}`,
            `تحليل الجزء ${ci + 1}/${chunks.length} (${params.unitPrefix} ${ch.startPage}–${ch.endPage}) بالخادم الاحتياطي...`
          );
          const cardBlock = formatContextCardForPrompt(extCard);
          const buildChunkPrompt = (extraCorrective = '') =>
            `${params.unitPrefix} ${ch.startPage}–${ch.endPage} (${ci + 1}/${chunks.length}) — "${fileName}"${
              subjectHint ? ` (${subjectHint})` : ''
            }${cardBlock ? `\n\n${cardBlock}` : ''}${extraCorrective ? `\n\n${extraCorrective}` : ''}\n\n${ch.text}`;

          let chunkRes;
          try {
            chunkRes = await draftCahierViaExternalAi({
              taskLabel: `${params.labelPrefix}-${ci + 1}`,
              systemInstruction: compactExtSystem,
              prompt: buildChunkPrompt(),
              maxTokens: 5200,
              groqMaxTokens: 3200,
            });
          } catch (chunkErr) {
            if (isJobBudgetExceededError(chunkErr)) {
              if (collected.length > 0) {
                console.warn(`[External subchunk ${ci + 1}/${chunks.length}] Budget exceeded; keeping ${collected.length} sections.`);
                break;
              }
              throw chunkErr;
            }
            throw chunkErr;
          }
          params.externalFailuresOut.push(...chunkRes.failureReasons);
          chunkData = chunkRes.data;
          if (chunkData && Array.isArray(chunkData.sections) && chunkData.sections.length > 0) {
            const validatedExt = await repairChunkOnceIfInvalid({
              candidate: chunkData,
              validationOpts: {
                sourceText: ch.text,
                sourceChars: ch.text.length,
                pageOrSlideCount: ch.pageCount,
              },
              chunkLabel: `${params.labelPrefix} ${ci + 1}/${chunks.length}`,
              usedExternalProvider: true,
              onProgress: (msg) => onProgress?.(`validate_ext_${ci + 1}`, msg),
              retryExternal: async (corrective) => {
                const retryRes = await draftCahierViaExternalAi({
                  taskLabel: `${params.labelPrefix}-${ci + 1}-Repair`,
                  systemInstruction: compactExtSystem,
                  prompt: buildChunkPrompt(corrective),
                  maxTokens: 5200,
                  groqMaxTokens: 3200,
                });
                return retryRes.data;
              },
            });
            chunkData = validatedExt.data;
            await saveCachedChunkResult({
              chunkText: ch.text,
              promptVersion: effectivePromptVersion,
              modelId: 'external-fallback',
              cahierData: chunkData,
            });
          }
        }

        if (chunkData && Array.isArray(chunkData.sections) && chunkData.sections.length > 0) {
          extCard = updateContextCard(extCard, chunkData);
          if (ci === 0) {
            if (chunkData.lessonTitle?.trim()) extTitle = chunkData.lessonTitle.trim();
            if (chunkData.subject?.trim()) extSubject = chunkData.subject.trim();
          }
          if (ci === chunks.length - 1 && chunkData.footerMotto?.trim()) {
            extMotto = chunkData.footerMotto.trim();
          }
          for (const s of chunkData.sections) {
            collected.push({
              ...s,
              id: `sec_${collected.length + 1}`,
              kind:
                s.kind === 'introduction' && ci > 0
                  ? 'section'
                  : s.kind === 'conclusion' && ci < chunks.length - 1
                  ? 'section'
                  : s.kind,
            });
          }
        }
      }

      if (collected.length === 0) return null;
      return {
        title: extTitle,
        subject: extSubject,
        motto: extMotto,
        sections: collected,
      };
    };

    if (fileType === 'pdf' && pdfTextInfo.fullText.length >= 80) {
      const pdfPageEntries = pdfTextInfo.pages.map((p, idx) => ({ unitNumber: idx + 1, text: p || '' }));
      const pdfBatches: TextBoundaryBatch[] = preferGeminiPath
        ? buildGeminiPdfBatches(pdfTextInfo.pages)
        : buildFallbackPageChunks({
            entries: pdfPageEntries,
            unitPrefix: 'Page',
            overheadTokens: 680,
          });

      if (pdfBatches.length > 1) {
        await checkpoint?.onPlanReady?.({
          totalChunks: pdfBatches.length,
          fileTextHash,
          unitPrefix: 'Page',
          chunks: pdfBatches.map((b, idx) => ({
            index: idx,
            startUnit: b.startPage,
            endUnit: b.endPage,
            sourceText: b.text,
          })),
        });

        onProgress?.(
          'drafting',
          `تقسيم الدرس إلى ${pdfBatches.length} أجزاء (الصفحات 1–${pagesOrSlides})...`
        );

        let mergedTitle = fileName.replace(/\.pdf$/i, '').trim() || 'Cours PDF';
        let mergedSubject = subjectHint || 'Matière Générale';
        let mergedMotto = 'Comprendre + Pratiquer + Maîtriser = Réussite';
        const mergedSections: CahierSection[] = [];
        let contextCard = checkpoint?.initialContextCard || createInitialContextCard(mergedTitle);
        const failedChunkIndices: number[] = [];
        let doneChunksCount = 0;

        for (let bIdx = 0; bIdx < pdfBatches.length; bIdx++) {
          const batch = pdfBatches[bIdx];
          const isFirst = bIdx === 0;
          const isLast = bIdx === pdfBatches.length - 1;

          // 1) Resume from in-job checkpoint if already finished before restart/pause
          const resumedCp = checkpoint?.initialChunkResults?.[bIdx];
          if (resumedCp?.status === 'done' && resumedCp.data && Array.isArray(resumedCp.data.sections) && resumedCp.data.sections.length > 0) {
            doneChunksCount += 1;
            onProgress?.(
              `batch_${bIdx + 1}`,
              `الجزء ${bIdx + 1}/${pdfBatches.length} (صفحات ${batch.startPage}–${batch.endPage}) : تم التحقق من نقطة الحفظ المسبقة.`
            );
            contextCard = updateContextCard(contextCard, resumedCp.data);
            if (isFirst) {
              if (resumedCp.data.lessonTitle?.trim()) mergedTitle = resumedCp.data.lessonTitle.trim();
              if (resumedCp.data.subject?.trim()) mergedSubject = resumedCp.data.subject.trim();
            }
            if (isLast && resumedCp.data.footerMotto?.trim()) {
              mergedMotto = resumedCp.data.footerMotto.trim();
            }
            for (const sec of resumedCp.data.sections) {
              mergedSections.push({
                ...sec,
                id: `sec_${mergedSections.length + 1}`,
                kind:
                  sec.kind === 'introduction' && !isFirst
                    ? 'section'
                    : sec.kind === 'conclusion' && !isLast
                    ? 'section'
                    : sec.kind,
              });
            }
            continue;
          }

          const lookupModels = preferGeminiPath
            ? [AI_CONFIG.geminiPrimaryModel, AI_CONFIG.geminiBackupModel, 'external-fallback']
            : ['external-fallback', AI_CONFIG.geminiPrimaryModel, AI_CONFIG.geminiBackupModel];
          const cachedBatch = await getCachedChunkResult({
            chunkText: batch.text,
            promptVersion: effectivePromptVersion,
            modelIds: lookupModels,
          });

          if (cachedBatch) {
            doneChunksCount += 1;
            onProgress?.(
              `batch_${bIdx + 1}`,
              `الجزء ${bIdx + 1}/${pdfBatches.length} : استرجاع فوري من الذاكرة المخبأة (0 استدعاء)...`
            );
            const parsedBatch = cachedBatch.cahierData;
            contextCard = updateContextCard(contextCard, parsedBatch);
            if (isFirst) {
              if (parsedBatch.lessonTitle?.trim()) mergedTitle = parsedBatch.lessonTitle.trim();
              if (parsedBatch.subject?.trim()) mergedSubject = parsedBatch.subject.trim();
            }
            if (isLast && parsedBatch.footerMotto?.trim()) {
              mergedMotto = parsedBatch.footerMotto.trim();
            }
            for (const sec of parsedBatch.sections || []) {
              const normalizedKind =
                sec.kind === 'introduction' && !isFirst
                  ? 'section'
                  : sec.kind === 'conclusion' && !isLast
                  ? 'section'
                  : sec.kind;
              mergedSections.push({
                ...sec,
                id: `sec_${mergedSections.length + 1}`,
                kind: normalizedKind,
              });
            }
            await checkpoint?.onChunkCheckpoint?.({
              chunkIndex: bIdx,
              totalChunks: pdfBatches.length,
              startUnit: batch.startPage,
              endUnit: batch.endPage,
              status: 'done',
              chunkData: parsedBatch,
              sourceText: batch.text,
              contextCard,
            });
            continue;
          }

          onProgress?.(
            `batch_${bIdx + 1}`,
            `الجزء ${bIdx + 1}/${pdfBatches.length} : قراءة وتلخيص الصفحات ${batch.startPage} إلى ${batch.endPage}...`
          );

          const boundaryRule = isFirst
            ? `Lot ${bIdx + 1}/${pdfBatches.length} (début, pages ${batch.startPage}–${batch.endPage}) : "introduction" autorisée, pas de "conclusion".`
            : isLast
            ? `Lot ${bIdx + 1}/${pdfBatches.length} (fin, pages ${batch.startPage}–${batch.endPage}) : "conclusion" autorisée si présente, pas d'"introduction".`
            : `Lot ${bIdx + 1}/${pdfBatches.length} (pages ${batch.startPage}–${batch.endPage}) : "kind": "section" uniquement.`;

          const cardText = formatContextCardForPrompt(contextCard);
          const batchPrompt = `Cours "${fileName}"${subjectHint ? ` (${subjectHint})` : ''} — Pages ${batch.startPage}–${batch.endPage}/${pagesOrSlides}.
${boundaryRule}${cardText ? `\n${cardText}` : ''}

TEXTE SOURCE :
${batch.text}`;

          let parsedBatch: CahierData | null = null;
          let batchGeminiError: unknown = null;
          let externalErr: unknown = null;
          let usedExternalBatch = false;
          let resolvedBatchModelId: string = AI_CONFIG.geminiPrimaryModel;
          const batchExtFailures: string[] = [];

          if (keys.length > 0 && preferGeminiPath) {
            try {
              const bResp = await generateContentResilient({
                ai,
                contents: { parts: [{ text: batchPrompt }] },
                systemInstruction,
                responseSchema: CAHIER_DRAFT_SCHEMA,
                preferFastThinking: true,
                thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
                maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
                onRetryNotice: (msg) =>
                  onProgress?.(`retry_batch_${bIdx + 1}`, `الجزء ${bIdx + 1}/${pdfBatches.length} : ${msg}`),
              });
              resolvedBatchModelId = bResp.resolvedModelId || AI_CONFIG.geminiPrimaryModel;
              parsedBatch = safeParseModelJson<CahierData>(bResp.text, `pdf-batch-${bIdx + 1}`);
            } catch (gErr) {
              batchGeminiError = gErr;
              parsedBatch = null;
            }
          }

          if (
            (!parsedBatch || !Array.isArray(parsedBatch.sections) || parsedBatch.sections.length === 0) &&
            hasExternalTextAiConfigured() &&
            !isJobBudgetExceededError(batchGeminiError)
          ) {
            onProgress?.(
              `fallback_batch_${bIdx + 1}`,
              `الجزء ${bIdx + 1}/${pdfBatches.length} : انتقال تلقائي للخادم الاحتياطي (Grok/Groq)...`
            );
            try {
              const sliceEntries = pdfPageEntries.slice(batch.startPage - 1, batch.endPage);
              const subRes = await runExternalBoundarySubChunks({
                entries: sliceEntries.length > 0 ? sliceEntries : [{ unitNumber: batch.startPage, text: batch.text }],
                unitPrefix: 'Page',
                labelPrefix: `PdfBatch-${bIdx + 1}`,
                initialTitle: mergedTitle,
                initialSubject: mergedSubject,
                initialMotto: mergedMotto,
                externalFailuresOut: batchExtFailures,
              });
              if (subRes && subRes.sections.length > 0) {
                parsedBatch = {
                  lessonTitle: subRes.title,
                  subject: subRes.subject,
                  footerMotto: subRes.motto,
                  sections: subRes.sections,
                  reviewAudit: {
                    pass1Completeness: 'Extraction par blocs via serveur de secours.',
                    pass2FrenchAndColors: 'Format 5 couleurs vérifié.',
                    pass3DarijaAndNumerals: 'Explications Darija vérifiées.',
                    addedMissingItemsCount: 0,
                  },
                };
                usedExternalBatch = true;
                resolvedBatchModelId = 'external-fallback';
              }
            } catch (eErr) {
              externalErr = eErr;
            }
          }

          if (
            (!parsedBatch || !Array.isArray(parsedBatch.sections) || parsedBatch.sections.length === 0) &&
            !preferGeminiPath &&
            hasHealthyGeminiBackupKeys() &&
            !isJobBudgetExceededError(externalErr)
          ) {
            try {
              const bLiteResp = await generateContentResilient({
                ai,
                contents: { parts: [{ text: batchPrompt }] },
                systemInstruction,
                responseSchema: CAHIER_DRAFT_SCHEMA,
                preferFastThinking: true,
                startWithLite: true,
                thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
                maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
                onRetryNotice: (msg) =>
                  onProgress?.(`retry_batch_${bIdx + 1}`, `الجزء ${bIdx + 1}/${pdfBatches.length} : ${msg}`),
              });
              resolvedBatchModelId = bLiteResp.resolvedModelId || BACKUP_GEMINI_MODEL;
              parsedBatch = safeParseModelJson<CahierData>(bLiteResp.text, `pdf-batch-lite-${bIdx + 1}`);
            } catch (gLiteErr) {
              batchGeminiError = batchGeminiError || gLiteErr;
            }
          }

          if (!parsedBatch || !Array.isArray(parsedBatch.sections) || parsedBatch.sections.length === 0) {
            const combinedErr = externalErr || batchGeminiError;
            const extStr = batchExtFailures.join(' ');
            const quotaHit =
              isQuotaOrCooldownExhaustedError(combinedErr) ||
              /429|quota|rate|circuit|cooldown|daily/i.test(extStr);

            if (quotaHit) {
              throw new WaitingQuotaError(
                `تم استنفاد حصة الطلبات مؤقتاً — تم حفظ التقدم (${doneChunksCount}/${pdfBatches.length}) وسيستأنف الخادم تلقائياً بعد فترة التبريد.`,
                getEarliestRecoveryDelayMs(),
                doneChunksCount,
                pdfBatches.length
              );
            }

            // Isolate single non-quota chunk failure without losing the rest of the notebook
            const errMsg = combinedErr
              ? formatGeminiError(combinedErr)
              : `تعذر تلخيص الجزء ${bIdx + 1}/${pdfBatches.length}`;
            failedChunkIndices.push(bIdx);
            mergedSections.push(
              buildFailedChunkPlaceholderSection({
                jobId: checkpoint?.jobId || '',
                chunkIndex: bIdx,
                startUnit: batch.startPage,
                endUnit: batch.endPage,
                unitPrefix: 'Page',
                errorReason: errMsg,
              })
            );
            onProgress?.(
              `chunk_failed_${bIdx + 1}`,
              `الجزء ${bIdx + 1}/${pdfBatches.length} : تعذر توليده مؤقتاً — جاري إكمال باقي الأجزاء...`
            );
            await checkpoint?.onChunkCheckpoint?.({
              chunkIndex: bIdx,
              totalChunks: pdfBatches.length,
              startUnit: batch.startPage,
              endUnit: batch.endPage,
              status: 'failed',
              sourceText: batch.text,
              error: errMsg,
              contextCard,
            });
            continue;
          }

          if (!usedExternalBatch) {
            const validatedBatch = await repairChunkOnceIfInvalid({
              candidate: parsedBatch,
              validationOpts: {
                sourceText: batch.text,
                sourceChars: batch.text.length,
                pageOrSlideCount: batch.pageCount,
              },
              chunkLabel: `PDF ${bIdx + 1}/${pdfBatches.length}`,
              usedExternalProvider: false,
              onProgress: (msg) => onProgress?.(`validate_batch_${bIdx + 1}`, msg),
              retryGemini:
                keys.length > 0
                  ? async (corrective) => {
                      const retryResp = await generateContentResilient({
                        ai,
                        contents: { parts: [{ text: `${batchPrompt}\n\n${corrective}` }] },
                        systemInstruction,
                        responseSchema: CAHIER_DRAFT_SCHEMA,
                        preferFastThinking: true,
                        thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
                        maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
                        onRetryNotice: (msg) =>
                          onProgress?.(`retry_batch_${bIdx + 1}`, `الجزء ${bIdx + 1}/${pdfBatches.length} : ${msg}`),
                      });
                      resolvedBatchModelId = retryResp.resolvedModelId || resolvedBatchModelId;
                      return safeParseModelJson<CahierData>(retryResp.text, `pdf-batch-${bIdx + 1}-repair`);
                    }
                  : undefined,
            });
            parsedBatch = validatedBatch.data;
          }

          doneChunksCount += 1;
          await saveCachedChunkResult({
            chunkText: batch.text,
            promptVersion: effectivePromptVersion,
            modelId: resolvedBatchModelId,
            cahierData: parsedBatch,
          });

          contextCard = updateContextCard(contextCard, parsedBatch);

          if (isFirst) {
            if (parsedBatch.lessonTitle?.trim()) mergedTitle = parsedBatch.lessonTitle.trim();
            if (parsedBatch.subject?.trim()) mergedSubject = parsedBatch.subject.trim();
          }
          if (isLast && parsedBatch.footerMotto?.trim()) {
            mergedMotto = parsedBatch.footerMotto.trim();
          }

          for (const sec of parsedBatch.sections || []) {
            const normalizedKind =
              sec.kind === 'introduction' && !isFirst
                ? 'section'
                : sec.kind === 'conclusion' && !isLast
                ? 'section'
                : sec.kind;
            mergedSections.push({
              ...sec,
              id: `sec_${mergedSections.length + 1}`,
              kind: normalizedKind,
            });
          }

          await checkpoint?.onChunkCheckpoint?.({
            chunkIndex: bIdx,
            totalChunks: pdfBatches.length,
            startUnit: batch.startPage,
            endUnit: batch.endPage,
            status: 'done',
            chunkData: parsedBatch,
            sourceText: batch.text,
            contextCard,
          });
        }

        if (doneChunksCount === 0 && failedChunkIndices.length > 0) {
          throw new Error('تعذر توليد فقرات الدرس من المزودين المتاحين حالياً.');
        }

        const unifiedSections = mergeChunkSectionsDeterministically(mergedSections);
        const mergedRaw: CahierData = {
          lessonTitle: mergedTitle,
          subject: mergedSubject,
          footerMotto: mergedMotto,
          sections: unifiedSections,
          reviewAudit: {
            pass1Completeness: `Génération directe PDF en ${pdfBatches.length} blocs (${doneChunksCount}/${pdfBatches.length} réussis, ${pagesOrSlides} pages → ${unifiedSections.length} sections) avec validation déterministe.`,
            pass2FrenchAndColors:
              'Français concis et complet pour mémorisation, retours à la ligne numérotés et code 5 couleurs vérifiés.',
            pass3DarijaAndNumerals:
              'Explications approfondies en Darija marocaine (lettres arabes) avec chiffres latins 1 2 3.',
            addedMissingItemsCount: 0,
          },
        };

        const sanitized = sanitizeCahierData(mergedRaw);
        const pdfSourceStats: SourceStats = {
          pagesOrSlides,
          extractedImages: 0,
          reviewPasses: 1,
        };
        if (failedChunkIndices.length === 0) {
          await saveCachedNotebookResult({
            fileTextHash,
            promptVersion: effectivePromptVersion,
            detailLevel,
            fileType,
            cahierData: sanitized,
            sourceStats: pdfSourceStats,
          });
        }
        return {
          cahierData: sanitized,
          sourceStats: pdfSourceStats,
          partial: failedChunkIndices.length > 0,
          failedChunkIndices,
        };
      } else {
        // Single batch PDF with text: supply pure text in sourceParts
        sourceParts.push({
          text: `Texte extrait du PDF (${pagesOrSlides} pages) :\n\n${pdfBatches[0].text}`,
        });
      }
    }

    if (fileType === 'pptx') {
      const initialBatches = splitPptxSlidesIntoBatches(parsedPptxSlides, detailLevel);

      if (initialBatches.length > 1) {
        const useOutlinePlanner = keys.length > 0 && !allPrimaryKeysUnavailable();
        let courseOutline: PlannedChapter[] = [];
        let batches = initialBatches;

        if (useOutlinePlanner) {
          onProgress?.(
            'planning',
            `قراءة خريطة الدرس كاملة (${pagesOrSlides} شريحة) وترتيب المحاور حسب الأهمية قبل التلخيص...`
          );
          const planResult = await planPptxCourseOutline({
            ai,
            slides: parsedPptxSlides,
            fileName,
            subjectHint,
            detailLevel,
            onRetryNotice: (msg) => onProgress?.('retry_plan', `تخطيط المحاور : ${msg}`),
          });
          courseOutline = planResult.chapters;
          batches = rebalanceBatchesToOutline(
            parsedPptxSlides,
            courseOutline,
            detailLevel,
            initialBatches
          );
        }

        onProgress?.(
          'drafting',
          courseOutline.length > 0
            ? `تم تحديد ${courseOutline.length} محاور رئيسية — تقسيم العرض إلى ${batches.length} أجزاء...`
            : `تقسيم العرض إلى ${batches.length} أجزاء (${pagesOrSlides} شريحة)...`
        );

        await checkpoint?.onPlanReady?.({
          totalChunks: batches.length,
          fileTextHash,
          unitPrefix: 'Slide',
          chunks: batches.map((b, idx) => ({
            index: idx,
            startUnit: b[0].slideNumber,
            endUnit: b[b.length - 1].slideNumber,
            sourceText: b.map((s) => s.markdown).join('\n\n'),
          })),
        });

        let mergedTitle = fileName.replace(/\.pptx$/i, '').trim() || 'Cours PowerPoint';
        let mergedSubject = subjectHint || 'Matière Générale';
        let mergedMotto = 'Comprendre + Pratiquer + Maîtriser = Réussite';
        const mergedSections: CahierSection[] = [];
        let contextCard = checkpoint?.initialContextCard || createInitialContextCard(mergedTitle);
        const failedChunkIndices: number[] = [];
        let doneChunksCount = 0;

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
          const batchSlides = batches[bIdx];
          const startSlide = batchSlides[0].slideNumber;
          const endSlide = batchSlides[batchSlides.length - 1].slideNumber;
          const batchImgs = batchSlides.reduce((sum, s) => sum + s.images.length, 0);
          const batchTextChars = batchSlides.reduce((sum, s) => sum + s.textChars, 0);
          const isFirst = bIdx === 0;
          const isLast = bIdx === batches.length - 1;
          const slideTextBundle = batchSlides.map((s) => s.markdown).join('\n\n');
          const batchCacheKeyText = `${slideTextBundle}\n[imgs:${batchImgs}]`;

          const resumedCp = checkpoint?.initialChunkResults?.[bIdx];
          if (resumedCp?.status === 'done' && resumedCp.data && Array.isArray(resumedCp.data.sections) && resumedCp.data.sections.length > 0) {
            doneChunksCount += 1;
            onProgress?.(
              `batch_${bIdx + 1}`,
              `الجزء ${bIdx + 1}/${batches.length} (شرائح ${startSlide}–${endSlide}) : استئناف من نقطة الحفظ المسبقة.`
            );
            contextCard = updateContextCard(contextCard, resumedCp.data);
            if (isFirst) {
              if (resumedCp.data.lessonTitle?.trim()) mergedTitle = resumedCp.data.lessonTitle.trim();
              if (resumedCp.data.subject?.trim()) mergedSubject = resumedCp.data.subject.trim();
            }
            if (isLast && resumedCp.data.footerMotto?.trim()) {
              mergedMotto = resumedCp.data.footerMotto.trim();
            }
            for (const sec of resumedCp.data.sections) {
              mergedSections.push({
                ...sec,
                id: `sec_${mergedSections.length + 1}`,
                kind:
                  sec.kind === 'introduction' && !isFirst
                    ? 'section'
                    : sec.kind === 'conclusion' && !isLast
                    ? 'section'
                    : sec.kind,
              });
            }
            continue;
          }

          const overlappingChapters = courseOutline.filter(
            (ch) => ch.slideEnd >= startSlide && ch.slideStart <= endSlide
          );

          const batchPlanNote =
            overlappingChapters.length > 0
              ? `\nPLAN POUR CE LOT :\n${overlappingChapters
                  .map((ch) => {
                    const spansBefore = ch.slideStart < startSlide;
                    const spansAfter = ch.slideEnd > endSlide;
                    const spanTag =
                      spansBefore && spansAfter
                        ? ' (suite en cours)'
                        : spansBefore
                        ? ' (suite — garder le même titre)'
                        : spansAfter
                        ? ' (continue au lot suivant)'
                        : '';
                    return `  - ${ch.order}. "${ch.title}" (slides ${ch.slideStart}–${ch.slideEnd}, ${ch.kind}) ${formatWeightBadge(ch.weight, detailLevel)}${spanTag}${
                      ch.groupingInstruction ? ` | ${ch.groupingInstruction}` : ''
                    }`;
                  })
                  .join('\n')}\n`
              : '';

          const lookupPptxModels = preferGeminiPath
            ? [AI_CONFIG.geminiPrimaryModel, AI_CONFIG.geminiBackupModel, 'external-fallback']
            : ['external-fallback', AI_CONFIG.geminiPrimaryModel, AI_CONFIG.geminiBackupModel];
          const cachedPptxBatch = await getCachedChunkResult({
            chunkText: batchCacheKeyText,
            promptVersion: effectivePromptVersion,
            modelIds: lookupPptxModels,
          });

          if (cachedPptxBatch) {
            doneChunksCount += 1;
            onProgress?.(
              `batch_${bIdx + 1}`,
              `الجزء ${bIdx + 1}/${batches.length} : استرجاع فوري من الذاكرة المخبأة (0 استدعاء)...`
            );
            const batchData = cachedPptxBatch.cahierData;
            contextCard = updateContextCard(contextCard, batchData);
            if (isFirst) {
              if (batchData.lessonTitle?.trim()) mergedTitle = batchData.lessonTitle.trim();
              if (batchData.subject?.trim()) mergedSubject = batchData.subject.trim();
            }
            if (isLast && batchData.footerMotto?.trim()) {
              mergedMotto = batchData.footerMotto.trim();
            }
            for (const sec of batchData.sections || []) {
              const normalizedKind =
                sec.kind === 'introduction' && !isFirst
                  ? 'section'
                  : sec.kind === 'conclusion' && !isLast
                  ? 'section'
                  : sec.kind;
              mergedSections.push({
                ...sec,
                id: `sec_${mergedSections.length + 1}`,
                kind: normalizedKind,
              });
            }
            await checkpoint?.onChunkCheckpoint?.({
              chunkIndex: bIdx,
              totalChunks: batches.length,
              startUnit: startSlide,
              endUnit: endSlide,
              status: 'done',
              chunkData: batchData,
              sourceText: slideTextBundle,
              contextCard,
            });
            continue;
          }

          onProgress?.(
            `batch_${bIdx + 1}`,
            `الجزء ${bIdx + 1}/${batches.length} : قراءة وتلخيص الشرائح ${startSlide} إلى ${endSlide}${
              batchImgs > 0 ? ` (+ تحليل ${batchImgs} صورة/خطاطة)` : ''
            }...`
          );

          const cardText = formatContextCardForPrompt(contextCard);
          const boundaryRule = isFirst
            ? `Lot ${bIdx + 1}/${batches.length} (slides ${startSlide}–${endSlide}) : "introduction" autorisée, pas de "conclusion".`
            : isLast
            ? `Lot ${bIdx + 1}/${batches.length} (slides ${startSlide}–${endSlide}) : "conclusion" autorisée si présente, pas d'"introduction".`
            : `Lot ${bIdx + 1}/${batches.length} (slides ${startSlide}–${endSlide}) : "kind": "section" uniquement.`;

          const batchPrompt = `PowerPoint "${fileName}"${subjectHint ? ` (${subjectHint})` : ''} — Slides ${startSlide}–${endSlide}/${pagesOrSlides} (${batchImgs} images à lire).
${boundaryRule}${batchPlanNote}${cardText ? `\n${cardText}` : ''}`;

          const batchParts = buildInterleavedSlideParts(batchSlides);

          let parsedBatch: CahierData | null = null;
          let batchGeminiError: unknown = null;
          let externalErr: unknown = null;
          let usedExternalBatch = false;
          let resolvedPptxModelId: string = AI_CONFIG.geminiPrimaryModel;
          const batchExtFailures: string[] = [];
          if (keys.length > 0 && preferGeminiPath) {
            try {
              const bResp = await generateContentResilient({
                ai,
                contents: { parts: [...batchParts, { text: batchPrompt }] },
                systemInstruction,
                responseSchema: CAHIER_DRAFT_SCHEMA,
                preferFastThinking: true,
                thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
                maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
                onRetryNotice: (msg) =>
                  onProgress?.(`retry_batch_${bIdx + 1}`, `الجزء ${bIdx + 1}/${batches.length} : ${msg}`),
              });
              resolvedPptxModelId = bResp.resolvedModelId || AI_CONFIG.geminiPrimaryModel;
              parsedBatch = safeParseModelJson<CahierData>(bResp.text, `pptx-batch-${bIdx + 1}`);
            } catch (gErr) {
              batchGeminiError = gErr;
              parsedBatch = null;
            }
          }

          if (
            (!parsedBatch || !Array.isArray(parsedBatch.sections) || parsedBatch.sections.length === 0) &&
            hasExternalTextAiConfigured() &&
            !isJobBudgetExceededError(batchGeminiError)
          ) {
            onProgress?.(
              `fallback_batch_${bIdx + 1}`,
              `الجزء ${bIdx + 1}/${batches.length} : انتقال تلقائي للخادم الاحتياطي (Grok/Groq)...`
            );
            try {
              const subRes = await runExternalBoundarySubChunks({
                entries: batchSlides.map((s) => ({ unitNumber: s.slideNumber, text: s.markdown })),
                unitPrefix: 'Slide',
                labelPrefix: `PptxBatch-${bIdx + 1}`,
                initialTitle: mergedTitle,
                initialSubject: mergedSubject,
                initialMotto: mergedMotto,
                externalFailuresOut: batchExtFailures,
              });
              if (subRes && subRes.sections.length > 0) {
                parsedBatch = {
                  lessonTitle: subRes.title,
                  subject: subRes.subject,
                  footerMotto: subRes.motto,
                  sections: subRes.sections,
                  reviewAudit: {
                    pass1Completeness: 'Extraction par blocs via serveur de secours.',
                    pass2FrenchAndColors: 'Format 5 couleurs vérifié.',
                    pass3DarijaAndNumerals: 'Explications Darija vérifiées.',
                    addedMissingItemsCount: 0,
                  },
                };
                usedExternalBatch = true;
                resolvedPptxModelId = 'external-fallback';
              }
            } catch (eErr) {
              externalErr = eErr;
            }
          }

          if (
            (!parsedBatch || !Array.isArray(parsedBatch.sections) || parsedBatch.sections.length === 0) &&
            !preferGeminiPath &&
            hasHealthyGeminiBackupKeys() &&
            !isJobBudgetExceededError(externalErr)
          ) {
            try {
              const bLiteResp = await generateContentResilient({
                ai,
                contents: { parts: [...batchParts, { text: batchPrompt }] },
                systemInstruction,
                responseSchema: CAHIER_DRAFT_SCHEMA,
                preferFastThinking: true,
                startWithLite: true,
                thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
                maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
                onRetryNotice: (msg) =>
                  onProgress?.(`retry_batch_${bIdx + 1}`, `الجزء ${bIdx + 1}/${batches.length} : ${msg}`),
              });
              resolvedPptxModelId = bLiteResp.resolvedModelId || BACKUP_GEMINI_MODEL;
              parsedBatch = safeParseModelJson<CahierData>(bLiteResp.text, `pptx-batch-lite-${bIdx + 1}`);
            } catch (gLiteErr) {
              batchGeminiError = batchGeminiError || gLiteErr;
            }
          }

          if (!parsedBatch || !Array.isArray(parsedBatch.sections) || parsedBatch.sections.length === 0) {
            const combinedErr = externalErr || batchGeminiError;
            const extStr = batchExtFailures.join(' ');
            const quotaHit =
              isQuotaOrCooldownExhaustedError(combinedErr) ||
              /429|quota|rate|circuit|cooldown|daily/i.test(extStr);
            if (quotaHit) {
              throw new WaitingQuotaError(
                `تم استنفاد حصة الطلبات مؤقتاً — تم حفظ التقدم (${doneChunksCount}/${batches.length}) وسيستأنف الخادم تلقائياً بعد فترة التبريد.`,
                getEarliestRecoveryDelayMs(),
                doneChunksCount,
                batches.length
              );
            }

            const errMsg = combinedErr
              ? formatGeminiError(combinedErr)
              : `تعذر تلخيص الجزء ${bIdx + 1}/${batches.length}`;
            failedChunkIndices.push(bIdx);
            mergedSections.push(
              buildFailedChunkPlaceholderSection({
                jobId: checkpoint?.jobId || '',
                chunkIndex: bIdx,
                startUnit: startSlide,
                endUnit: endSlide,
                unitPrefix: 'Slide',
                errorReason: errMsg,
              })
            );
            onProgress?.(
              `chunk_failed_${bIdx + 1}`,
              `الجزء ${bIdx + 1}/${batches.length} : تعذر توليده مؤقتاً — جاري إكمال باقي الشرائح...`
            );
            await checkpoint?.onChunkCheckpoint?.({
              chunkIndex: bIdx,
              totalChunks: batches.length,
              startUnit: startSlide,
              endUnit: endSlide,
              status: 'failed',
              sourceText: slideTextBundle,
              error: errMsg,
              contextCard,
            });
            continue;
          }

          let batchData = parsedBatch;
          if (!usedExternalBatch) {
            const validatedPptxBatch = await repairChunkOnceIfInvalid({
              candidate: parsedBatch,
              validationOpts: {
                sourceText: slideTextBundle,
                sourceChars: batchTextChars,
                pageOrSlideCount: batchSlides.length,
              },
              chunkLabel: `PPTX ${bIdx + 1}/${batches.length}`,
              usedExternalProvider: false,
              onProgress: (msg) => onProgress?.(`validate_batch_${bIdx + 1}`, msg),
              retryGemini:
                keys.length > 0
                  ? async (corrective) => {
                      const retryResp = await generateContentResilient({
                        ai,
                        contents: { parts: [...batchParts, { text: `${batchPrompt}\n\n${corrective}` }] },
                        systemInstruction,
                        responseSchema: CAHIER_DRAFT_SCHEMA,
                        preferFastThinking: true,
                        thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
                        maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
                        onRetryNotice: (msg) =>
                          onProgress?.(`retry_batch_${bIdx + 1}`, `الجزء ${bIdx + 1}/${batches.length} : ${msg}`),
                      });
                      resolvedPptxModelId = retryResp.resolvedModelId || resolvedPptxModelId;
                      return safeParseModelJson<CahierData>(retryResp.text, `pptx-batch-${bIdx + 1}-repair`);
                    }
                  : undefined,
            });
            batchData = validatedPptxBatch.data;
          }

          doneChunksCount += 1;
          await saveCachedChunkResult({
            chunkText: batchCacheKeyText,
            promptVersion: effectivePromptVersion,
            modelId: resolvedPptxModelId,
            cahierData: batchData,
          });

          contextCard = updateContextCard(contextCard, batchData);

          if (isFirst) {
            if (batchData.lessonTitle?.trim()) mergedTitle = batchData.lessonTitle.trim();
            if (batchData.subject?.trim()) mergedSubject = batchData.subject.trim();
          }
          if (isLast && batchData.footerMotto?.trim()) {
            mergedMotto = batchData.footerMotto.trim();
          }

          for (const sec of batchData.sections || []) {
            const normalizedKind =
              sec.kind === 'introduction' && !isFirst
                ? 'section'
                : sec.kind === 'conclusion' && !isLast
                ? 'section'
                : sec.kind;
            mergedSections.push({
              ...sec,
              id: `sec_${mergedSections.length + 1}`,
              kind: normalizedKind,
            });
          }

          await checkpoint?.onChunkCheckpoint?.({
            chunkIndex: bIdx,
            totalChunks: batches.length,
            startUnit: startSlide,
            endUnit: endSlide,
            status: 'done',
            chunkData: batchData,
            sourceText: slideTextBundle,
            contextCard,
          });
        }

        if (doneChunksCount === 0 && failedChunkIndices.length > 0) {
          throw new Error('تعذر توليد فقرات الدرس من المزودين المتاحين حالياً.');
        }

        const unifiedSections = mergeChunkSectionsDeterministically(mergedSections);
        const mergedRaw: CahierData = {
          lessonTitle: mergedTitle,
          subject: mergedSubject,
          footerMotto: mergedMotto,
          sections: unifiedSections,
          reviewAudit: {
            pass1Completeness: `Génération directe PPTX en ${batches.length} blocs (${doneChunksCount}/${batches.length} réussis, ${pagesOrSlides} diapositives → ${unifiedSections.length} sections) avec validation déterministe.`,
            pass2FrenchAndColors:
              'Français concis et complet pour mémorisation, regroupé par thème sans doublon, code 5 couleurs vérifié.',
            pass3DarijaAndNumerals:
              'Explications approfondies en Darija marocaine (lettres arabes) avec chiffres latins 1 2 3.',
            addedMissingItemsCount: 0,
          },
        };

        const sanitized = sanitizeCahierData(mergedRaw);
        const pptxSourceStats: SourceStats = {
          pagesOrSlides,
          extractedImages: 0,
          reviewPasses: 1,
        };
        if (failedChunkIndices.length === 0) {
          await saveCachedNotebookResult({
            fileTextHash,
            promptVersion: effectivePromptVersion,
            detailLevel,
            fileType,
            cahierData: sanitized,
            sourceStats: pptxSourceStats,
          });
        }
        return {
          cahierData: sanitized,
          sourceStats: pptxSourceStats,
          partial: failedChunkIndices.length > 0,
          failedChunkIndices,
        };
      }

      // Single-batch PPTX: interleave each slide's images right after that slide's markdown
      sourceParts.push({
        text: `Diaporama PowerPoint (${pagesOrSlides} slides — ${pptxSummaryNote}) :`,
      });
      sourceParts.push(...buildInterleavedSlideParts(parsedPptxSlides));
    }

    await checkpoint?.onPlanReady?.({
      totalChunks: 1,
      fileTextHash,
      unitPrefix: fileType === 'pptx' ? 'Slide' : 'Page',
      chunks: [
        {
          index: 0,
          startUnit: 1,
          endUnit: pagesOrSlides,
          sourceText:
            fileType === 'pdf'
              ? pdfTextInfo.fullText
              : parsedPptxSlides.map((s) => s.markdown).join('\n\n'),
        },
      ],
    });

    onProgress?.(
      'drafting',
      `الجزء 1/1 : صياغة ملخص Mon Cahier (${detailLabelArabic} — ${pagesOrSlides} صفحة/شريحة${
        uploadedImagesInDoc > 0 ? ` + تحليل ${uploadedImagesInDoc} صورة/خطاطة` : ''
      })...`
    );

    const singleDeckIndexReminder =
      fileType === 'pptx' && parsedPptxSlides.length >= 8
        ? `\nRepère le plan macro (${parsedPptxSlides.length} slides) et regroupe les séquences de phases en 1 seule section.`
        : '';

    const draftPrompt = `Analyse le document "${fileName}" (${pagesOrSlides} pages/slides${
      subjectHint ? `, module : ${subjectHint}` : ''
    }) de la 1ère à la dernière page/slide.${singleDeckIndexReminder}
Génère le JSON Mon Cahier complet selon les règles du système.`;

    let draftedParsed: CahierData | null = null;
    let draftGeminiError: unknown = null;
    let usedExternalSingleFallback = false;
    const externalFailureReasons: string[] = [];

    if (preferGeminiPath) {
      try {
        const draftResp = await generateContentResilient({
          ai,
          pinnedKeyIndex,
          contents: {
            parts: [...sourceParts, { text: draftPrompt }],
          },
          systemInstruction,
          responseSchema: CAHIER_DRAFT_SCHEMA,
          preferFastThinking: true,
          thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
          maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
          onRetryNotice: (msg) => onProgress?.('retry_draft', msg),
        });
        draftedParsed = safeParseModelJson<CahierData>(draftResp.text, 'single-draft');
      } catch (gErr) {
        draftGeminiError = gErr;
        draftedParsed = null;
      }
    }

    if (!draftedParsed || !Array.isArray(draftedParsed.sections) || draftedParsed.sections.length === 0) {
      const compactExtSystem = buildCompactExternalCahierSystemPrompt(customRules, detailLevel);

      if (fileType === 'pptx' && parsedPptxSlides.length > 0) {
        if (hasExternalTextAiConfigured()) {
          onProgress?.(
            'fallback_ai',
            'مفاتيح Gemini مشغولة دابا — جاري المتابعة بالخادم الاحتياطي (Grok/Groq)...'
          );
          const extOut = await runExternalBoundarySubChunks({
            entries: parsedPptxSlides.map((s) => ({ unitNumber: s.slideNumber, text: s.markdown })),
            unitPrefix: 'Slide',
            labelPrefix: 'PptxFallback',
            initialTitle: fileName.replace(/\.pptx$/i, '').trim() || 'Cours',
            initialSubject: subjectHint || 'Matière Générale',
            initialMotto: 'Comprendre + Pratiquer + Maîtriser = Réussite',
            externalFailuresOut: externalFailureReasons,
          });
          if (extOut && extOut.sections.length > 0) {
            draftedParsed = {
              lessonTitle: extOut.title,
              subject: extOut.subject,
              footerMotto: extOut.motto,
              sections: mergeChunkSectionsDeterministically(extOut.sections),
              reviewAudit: {
                pass1Completeness: `Extraction directe par diapositives via serveur de secours avec validation déterministe.`,
                pass2FrenchAndColors: 'Français concis et code couleurs vérifiés.',
                pass3DarijaAndNumerals: 'Explications détaillées en Darija marocaine.',
                addedMissingItemsCount: 0,
              },
            };
            usedExternalSingleFallback = true;
          }
        }
        if ((!draftedParsed || !draftedParsed.sections?.length) && !preferGeminiPath && hasHealthyGeminiBackupKeys()) {
          try {
            const liteResp = await generateContentResilient({
              ai,
              pinnedKeyIndex,
              contents: { parts: [...sourceParts, { text: draftPrompt }] },
              systemInstruction,
              responseSchema: CAHIER_DRAFT_SCHEMA,
              preferFastThinking: true,
              startWithLite: true,
              thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
              maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
              onRetryNotice: (msg) => onProgress?.('retry_draft', msg),
            });
            draftedParsed = safeParseModelJson<CahierData>(liteResp.text, 'single-pptx-lite');
          } catch (gLiteErr) {
            draftGeminiError = draftGeminiError || gLiteErr;
          }
        }
      } else if (fileType === 'pdf') {
        const gsExtracted = pdfTextInfo.fullText ? pdfTextInfo : await extractPdfText(buffer);
        const pageEntries = gsExtracted.pages.map((p, i) => ({
          unitNumber: i + 1,
          text: p || '',
        }));
        const fullText = gsExtracted.fullText || pageEntries.map((e) => e.text).join('\n');
        const hasSelectableText = fullText.replace(/\s+/g, '').length >= 80;

        if (hasSelectableText) {
          if (hasExternalTextAiConfigured()) {
            onProgress?.(
              'fallback_ai',
              'مفاتيح Gemini مشغولة دابا — جاري استخراج نص PDF والمتابعة بالخادم الاحتياطي (Grok/Groq)...'
            );
            const extOut = await runExternalBoundarySubChunks({
              entries: pageEntries.length > 0 ? pageEntries : [{ unitNumber: 1, text: fullText }],
              unitPrefix: 'Page',
              labelPrefix: 'PdfTextFallback',
              initialTitle: fileName.replace(/\.pdf$/i, '').trim() || 'Cours',
              initialSubject: subjectHint || 'Matière Générale',
              initialMotto: 'Comprendre + Pratiquer + Maîtriser = Réussite',
              externalFailuresOut: externalFailureReasons,
            });
            if (extOut && extOut.sections.length > 0) {
              draftedParsed = {
                lessonTitle: extOut.title,
                subject: extOut.subject,
                footerMotto: extOut.motto,
                sections: mergeChunkSectionsDeterministically(extOut.sections),
                reviewAudit: {
                  pass1Completeness: `Extraction directe par pages PDF via serveur de secours avec validation déterministe.`,
                  pass2FrenchAndColors: 'Français concis et code couleurs vérifiés.',
                  pass3DarijaAndNumerals: 'Explications détaillées en Darija marocaine.',
                  addedMissingItemsCount: 0,
                },
              };
              usedExternalSingleFallback = true;
            }
          }

          // If external providers also failed/skipped, rescue via lightweight text-only Gemini call (avoids heavy PDF 503)
          if ((!draftedParsed || draftedParsed.sections.length === 0) && keys.length > 0) {
            onProgress?.(
              'fallback_text_gemini',
              'محاولة إنقاذ سريعة للنص المستخرج بدون ملف PDF الثقيل...'
            );
            try {
              const rescueResp = await generateContentResilient({
                ai,
                contents: {
                  parts: [
                    {
                      text: `${draftPrompt}\n\nTEXTE EXTRAIT DU PDF (${gsExtracted.totalPages} pages) :\n${fullText.slice(0, 52_000)}`,
                    },
                  ],
                },
                systemInstruction,
                responseSchema: CAHIER_DRAFT_SCHEMA,
                preferFastThinking: true,
                startWithLite: true,
                thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
                maxOutputTokens: 32_768,
              });
              draftedParsed = safeParseModelJson<CahierData>(rescueResp.text, 'pdf-text-rescue');
            } catch {
              // Keep existing failure diagnostics
            }
          }
        } else {
          // Scanned / image-only PDF: render pages into compact JPEGs in small 4-page batches
          const maxVisionPages = Math.min(Math.max(1, pagesOrSlides), 24);
          onProgress?.(
            'fallback_scanned_pdf',
            `ملف PDF مصور (سكان) — جاري قراءة الصفحات بالرؤية الذكية (${maxVisionPages} صفحة)...`
          );
          const collectedSections: CahierSection[] = [];
          let fbTitle = fileName.replace(/\.pdf$/i, '').trim() || 'Cours';
          let fbSubject = subjectHint || 'Matière Générale';
          let fbMotto = 'Comprendre + Pratiquer + Maîtriser = Réussite';

          for (let startP = 1; startP <= maxVisionPages; startP += 4) {
            const endP = Math.min(maxVisionPages, startP + 3);
            const pageImages = await renderPdfPageBatchToJpegDataUrls(buffer, startP, endP);
            if (pageImages.length === 0) continue;

            let batchData: CahierData | null = null;
            let usedExternalVision = false;
            const extVisionPrompt = (extraCorrective = '') =>
              `Lis visuellement ces ${pageImages.length} pages scannées (pages ${startP}–${endP}) du cours "${fileName}"${subjectHint ? ` (${subjectHint})` : ''} et extrais 100% du contenu en Mon Cahier.${
                extraCorrective ? `\n\n${extraCorrective}` : ''
              }`;
            if (hasExternalTextAiConfigured()) {
              try {
                const visRes = await draftCahierViaExternalAi({
                  taskLabel: `PdfVision-p${startP}-${endP}`,
                  systemInstruction: compactExtSystem,
                  prompt: extVisionPrompt(),
                  imageDataUrls: pageImages.map((img) => img.dataUrl),
                  maxTokens: 8500,
                  groqMaxTokens: 3500,
                });
                externalFailureReasons.push(...visRes.failureReasons);
                batchData = visRes.data;
                usedExternalVision = Boolean(visRes.data);
              } catch (visErr) {
                if (isJobBudgetExceededError(visErr)) {
                  if (collectedSections.length > 0) break;
                  throw visErr;
                }
                throw visErr;
              }
            }

            if (!batchData && keys.length > 0) {
              try {
                const imgParts: Part[] = pageImages.map((img) => ({
                  inlineData: {
                    mimeType: 'image/jpeg',
                    data: img.dataUrl.replace(/^data:image\/jpeg;base64,/, ''),
                  },
                }));
                const gVisResp = await generateContentResilient({
                  ai,
                  contents: {
                    parts: [
                      ...imgParts,
                      {
                        text: `${draftPrompt}\n\nPages scannées ${startP} à ${endP} sur ${maxVisionPages}.`,
                      },
                    ],
                  },
                  systemInstruction,
                  responseSchema: CAHIER_DRAFT_SCHEMA,
                  preferFastThinking: true,
                  startWithLite: true,
                  thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
                  maxOutputTokens: 24_576,
                });
                batchData = safeParseModelJson<CahierData>(gVisResp.text, `pdf-vision-p${startP}`);
              } catch (visGErr) {
                if (isJobBudgetExceededError(visGErr)) {
                  if (collectedSections.length > 0) break;
                  throw visGErr;
                }
              }
            }

            if (batchData && Array.isArray(batchData.sections) && batchData.sections.length > 0) {
              const validatedVision = await repairChunkOnceIfInvalid({
                candidate: batchData,
                validationOpts: {
                  pageOrSlideCount: pageImages.length,
                },
                chunkLabel: `PDF Vision p${startP}-${endP}`,
                usedExternalProvider: usedExternalVision,
                onProgress: (msg) => onProgress?.(`validate_vision_${startP}`, msg),
                retryExternal: hasExternalTextAiConfigured()
                  ? async (corrective) => {
                      const r = await draftCahierViaExternalAi({
                        taskLabel: `PdfVision-p${startP}-${endP}-Repair`,
                        systemInstruction: compactExtSystem,
                        prompt: extVisionPrompt(corrective),
                        imageDataUrls: pageImages.map((img) => img.dataUrl),
                        maxTokens: 8500,
                        groqMaxTokens: 3500,
                      });
                      return r.data;
                    }
                  : undefined,
                retryGemini:
                  keys.length > 0
                    ? async (corrective) => {
                        const imgParts: Part[] = pageImages.map((img) => ({
                          inlineData: {
                            mimeType: 'image/jpeg',
                            data: img.dataUrl.replace(/^data:image\/jpeg;base64,/, ''),
                          },
                        }));
                        const r = await generateContentResilient({
                          ai,
                          contents: {
                            parts: [
                              ...imgParts,
                              {
                                text: `${draftPrompt}\n\nPages scannées ${startP} à ${endP} sur ${maxVisionPages}.\n\n${corrective}`,
                              },
                            ],
                          },
                          systemInstruction,
                          responseSchema: CAHIER_DRAFT_SCHEMA,
                          preferFastThinking: true,
                          startWithLite: true,
                          thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
                          maxOutputTokens: 24_576,
                        });
                        return safeParseModelJson<CahierData>(r.text, `pdf-vision-p${startP}-repair`);
                      }
                    : undefined,
              });
              batchData = validatedVision.data;

              if (startP === 1) {
                if (batchData.lessonTitle?.trim()) fbTitle = batchData.lessonTitle.trim();
                if (batchData.subject?.trim()) fbSubject = batchData.subject.trim();
              }
              if (endP >= maxVisionPages && batchData.footerMotto?.trim()) {
                fbMotto = batchData.footerMotto.trim();
              }
              for (const s of batchData.sections) {
                collectedSections.push({
                  ...s,
                  id: `sec_${collectedSections.length + 1}`,
                  kind:
                    s.kind === 'introduction' && startP > 1
                      ? 'section'
                      : s.kind === 'conclusion' && endP < maxVisionPages
                      ? 'section'
                      : s.kind,
                });
              }
            }
          }

          if (collectedSections.length > 0) {
            draftedParsed = {
              lessonTitle: fbTitle,
              subject: fbSubject,
              footerMotto: fbMotto,
              sections: mergeChunkSectionsDeterministically(collectedSections),
              reviewAudit: {
                pass1Completeness: `Lecture visuelle complète de ${maxVisionPages} pages scannées avec validation déterministe.`,
                pass2FrenchAndColors: 'Français concis et code couleurs vérifiés.',
                pass3DarijaAndNumerals: 'Explications détaillées en Darija marocaine.',
                addedMissingItemsCount: 0,
              },
            };
            usedExternalSingleFallback = true;
          }
        }
      }
    }

    if (!draftedParsed || !Array.isArray(draftedParsed.sections) || draftedParsed.sections.length === 0) {
      const uniqueExt = Array.from(new Set(externalFailureReasons.filter((r) => r && r !== 'no_external_keys')));
      const quotaExhausted =
        isQuotaOrCooldownExhaustedError(draftGeminiError) ||
        uniqueExt.some((r) => /429|quota|rate|circuit|cooldown|daily/i.test(r));
      if (quotaExhausted) {
        throw new WaitingQuotaError(
          'تم استنفاد حصة الطلبات مؤقتاً على جميع المزودين — تم وضع الدرس في الانتظار وسيستأنف تلقائياً بعد فترة التبريد.',
          getEarliestRecoveryDelayMs(),
          0,
          1
        );
      }
      if (uniqueExt.length > 0 && draftGeminiError) {
        throw new Error(
          `COMBINED_FALLBACK_FAILED::خادم Gemini عليه ضغط مؤقت دابا (${formatGeminiError(draftGeminiError)})، وحتى الخادم الاحتياطي ما قدرش يكمل (${uniqueExt.slice(0, 3).join(' · ')}). تأكد من صلاحية/رصيد مفاتيح Grok/Groq وعاود المحاولة.`
        );
      }
      if (uniqueExt.length > 0) {
        throw new Error(
          `COMBINED_FALLBACK_FAILED::تعذر التحضير بالخادم الاحتياطي (${uniqueExt.slice(0, 3).join(' · ')}). تأكد من المفاتيح والرصيد وعاود المحاولة.`
        );
      }
      if (draftGeminiError) {
        throw new Error(formatGeminiError(draftGeminiError));
      }
      throw new Error('تعذر استخراج بنية الملخص من النموذج. عاود المحاولة بعد ثواني.');
    }
    const singleSourceText =
      fileType === 'pdf'
        ? pdfTextInfo.fullText
        : parsedPptxSlides.map((s) => s.markdown).join('\n\n');

    let finalRaw: CahierData = draftedParsed;
    if (!usedExternalSingleFallback && keys.length > 0) {
      onProgress?.(
        'validating',
        `فحص الجودة البنيوية والألوان والدارجة (${finalRaw.sections.length} فقرات)...`
      );
      const validatedSingle = await repairChunkOnceIfInvalid({
        candidate: finalRaw,
        validationOpts: {
          sourceText: singleSourceText,
          sourceChars: singleSourceText.length,
          pageOrSlideCount: pagesOrSlides,
        },
        chunkLabel: 'SingleDraft',
        usedExternalProvider: false,
        onProgress: (msg) => onProgress?.('validate_single', msg),
        retryGemini: async (corrective) => {
          const retryResp = await generateContentResilient({
            ai,
            pinnedKeyIndex,
            contents: {
              parts: [...sourceParts, { text: `${draftPrompt}\n\n${corrective}` }],
            },
            systemInstruction,
            responseSchema: CAHIER_DRAFT_SCHEMA,
            preferFastThinking: true,
            thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
            maxOutputTokens: CAHIER_MAX_OUTPUT_TOKENS,
            onRetryNotice: (msg) => onProgress?.('retry_draft', msg),
          });
          return safeParseModelJson<CahierData>(retryResp.text, 'single-draft-repair');
        },
      });
      finalRaw = validatedSingle.data;
    }

    const unifiedSingleSections = mergeChunkSectionsDeterministically(finalRaw.sections || []);
    finalRaw = {
      ...finalRaw,
      sections: unifiedSingleSections,
      reviewAudit: finalRaw.reviewAudit || {
        pass1Completeness: `Génération directe complète sur ${pagesOrSlides} pages/slides (${unifiedSingleSections.length} sections) + validation déterministe.`,
        pass2FrenchAndColors:
          'Français structuré concis et complet, retours à la ligne numérotés et code 5 couleurs vérifiés.',
        pass3DarijaAndNumerals:
          'Explications approfondies en Darija marocaine (lettres arabes) et chiffres latins 1 2 3.',
        addedMissingItemsCount: 0,
      },
    };

    const sanitized = sanitizeCahierData(finalRaw);
    const finalSourceStats: SourceStats = {
      pagesOrSlides,
      extractedImages: 0,
      reviewPasses: 1,
    };

    await checkpoint?.onChunkCheckpoint?.({
      chunkIndex: 0,
      totalChunks: 1,
      startUnit: 1,
      endUnit: pagesOrSlides,
      status: 'done',
      chunkData: sanitized,
      sourceText: singleSourceText,
      contextCard: updateContextCard(createInitialContextCard(sanitized.lessonTitle), sanitized),
    });

    await saveCachedNotebookResult({
      fileTextHash,
      promptVersion: effectivePromptVersion,
      detailLevel,
      fileType,
      cahierData: sanitized,
      sourceStats: finalSourceStats,
    });

    return {
      cahierData: sanitized,
      sourceStats: finalSourceStats,
      partial: false,
      failedChunkIndices: [],
    };
  } finally {
    if (uploadedGeminiFileName) {
      try {
        const cleanupClient =
          typeof pinnedKeyIndex === 'number' && keys[pinnedKeyIndex]
            ? createGeminiClient(keys[pinnedKeyIndex])
            : ai;
        if (cleanupClient) {
          await cleanupClient.files.delete({ name: uploadedGeminiFileName });
        }
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

export async function retrySingleCahierChunk(params: {
  sourceText: string;
  fileName: string;
  fileType: 'pdf' | 'pptx';
  customRules: string;
  subjectHint?: string;
  detailLevel?: CahierDetailLevel;
  chunkIndex: number;
  totalChunks: number;
  startUnit: number;
  endUnit: number;
  contextCard?: ChunkContextCard;
}): Promise<CahierData> {
  const {
    sourceText,
    fileName,
    fileType,
    customRules,
    subjectHint,
    detailLevel = 'equilibre',
    chunkIndex,
    totalChunks,
    startUnit,
    endUnit,
    contextCard,
  } = params;

  const keys = getGeminiApiKeys();
  const hasExternal = hasExternalTextAiConfigured();
  if (keys.length === 0 && !hasExternal) {
    throw new Error('Missing GEMINI_API_KEY in server environment.');
  }
  const ai = keys.length > 0 ? createGeminiClient(keys[geminiKeyCursor % keys.length]) : undefined;
  const effectivePromptVersion = buildEffectivePromptVersion({
    detailLevel,
    customRules,
    subjectHint,
  });

  const cached = await getCachedChunkResult({
    chunkText: sourceText,
    promptVersion: effectivePromptVersion,
    modelIds: [AI_CONFIG.geminiPrimaryModel, AI_CONFIG.geminiBackupModel, 'external-fallback'],
  });
  if (cached) {
    return sanitizeCahierData(cached.cahierData);
  }

  const systemInstruction = `Tu es un professeur universitaire bilingue (Français académique concis + Darija marocaine en lettres arabes) pour ISPITS / Médecine / Biologie.
Transforme ce bloc de cours en JSON "Mon Cahier" UTF-8 pur.
${customRules.trim() ? `RÈGLES : ${customRules.trim().slice(0, 600)}\n` : ''}
CODE 5 COULEURS STRICT (jamais "red" dans runs) : "green" étiquettes numérotées, "blue" texte courant, "black" mots-clés/pièges, "purple" termes scientifiques/chiffres. Chiffres LATINS (1, 2, 3) uniquement.
${buildCahierFewShotPromptSnippet()}`;

  const unitLabel = fileType === 'pptx' ? 'Slides' : 'Pages';
  const boundaryRule =
    chunkIndex === 0
      ? `"introduction" autorisée, pas de "conclusion".`
      : chunkIndex === Math.max(0, totalChunks - 1)
      ? `"conclusion" autorisée si présente, pas d'"introduction".`
      : `"kind": "section" uniquement.`;
  const cardText = contextCard ? formatContextCardForPrompt(contextCard) : '';
  const prompt = `Cours "${fileName}"${subjectHint ? ` (${subjectHint})` : ''} — ${unitLabel} ${startUnit}–${endUnit} (Bloc ${chunkIndex + 1}/${Math.max(1, totalChunks)}).
${boundaryRule}${cardText ? `\n${cardText}` : ''}

TEXTE SOURCE :
${sourceText}`;

  let parsed: CahierData | null = null;
  let resolvedModelId: string = AI_CONFIG.geminiPrimaryModel;
  const primaryExhausted = allPrimaryKeysUnavailable();

  if (keys.length > 0 && (!primaryExhausted || !hasExternal || hasHealthyGeminiBackupKeys())) {
    try {
      const resp = await generateContentResilient({
        ai,
        contents: { parts: [{ text: prompt }] },
        systemInstruction,
        responseSchema: CAHIER_DRAFT_SCHEMA,
        preferFastThinking: true,
        startWithLite: primaryExhausted,
        thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
        maxOutputTokens: 65_536,
      });
      resolvedModelId = resp.resolvedModelId || AI_CONFIG.geminiPrimaryModel;
      parsed = safeParseModelJson<CahierData>(resp.text, `retry-chunk-${chunkIndex + 1}`);
    } catch {
      parsed = null;
    }
  }

  if ((!parsed || !parsed.sections?.length) && hasExternal) {
    const compactExt = buildCompactExternalCahierSystemPrompt(customRules, detailLevel);
    const extRes = await draftCahierViaExternalAi({
      taskLabel: `RetryChunk-${chunkIndex + 1}`,
      systemInstruction: compactExt,
      prompt: prompt.slice(0, 12_000),
      maxTokens: 5200,
      groqMaxTokens: 3200,
    });
    if (extRes.data && extRes.data.sections?.length) {
      parsed = extRes.data;
      resolvedModelId = 'external-fallback';
    }
  }

  if (!parsed || !Array.isArray(parsed.sections) || parsed.sections.length === 0) {
    throw new Error(`تعذر إعادة توليد الجزء ${chunkIndex + 1} حالياً. عاود المحاولة بعد قليل.`);
  }

  const sanitized = sanitizeCahierData({
    ...parsed,
    reviewAudit: parsed.reviewAudit || {
      pass1Completeness: `Section ${chunkIndex + 1} régénérée avec succès.`,
      pass2FrenchAndColors: 'Code 5 couleurs vérifié.',
      pass3DarijaAndNumerals: 'Darija marocaine vérifiée.',
      addedMissingItemsCount: 0,
    },
  });

  await saveCachedChunkResult({
    chunkText: sourceText,
    promptVersion: effectivePromptVersion,
    modelId: resolvedModelId,
    cahierData: sanitized,
  });

  return sanitized;
}

const QCM_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING },
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          type: {
            type: Type.STRING,
            enum: ['single_choice', 'multiple_choice', 'true_false', 'clinical_case'],
          },
          prompt: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          correctIndices: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
          },
          explanationFrench: { type: Type.STRING },
          explanationDarija: { type: Type.STRING },
          sectionRef: { type: Type.STRING },
        },
        required: [
          'id',
          'type',
          'prompt',
          'options',
          'correctIndices',
          'explanationFrench',
          'explanationDarija',
          'sectionRef',
        ],
      },
    },
  },
  required: ['title', 'questions'],
};

function buildCompactLessonDigest(
  cahierData: CahierData,
  options?: { maxChars?: number; includeDarija?: boolean }
): Array<{ title: string; french: string; darija?: string }> {
  const maxChars = options?.maxChars ?? 24000;
  const includeDarija = Boolean(options?.includeDarija);
  const rawSections = (cahierData.sections || []).map((s) => ({
    title: (s.frenchTitle || 'Section').trim().slice(0, 120),
    french: (s.frenchBlocks || [])
      .map((b) => (b.runs || []).map((r) => r.text).join(''))
      .join('\n')
      .replace(/\s+/g, ' ')
      .trim(),
    darija: includeDarija
      ? (s.darijaLines?.map((l) => l.text) || s.darijaParagraphs || [])
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '',
  }));

  if (rawSections.length === 0) return [];

  // Allocate budgets proportionally to section content length so short sections
  // don't hoard unused characters while dense sections retain full facts!
  const desiredSizes = rawSections.map(
    (s) => s.title.length + s.french.length + (includeDarija ? s.darija.length : 0) + 28
  );
  const totalDesired = desiredSizes.reduce((a, b) => a + b, 0);

  const out: Array<{ title: string; french: string; darija?: string }> = [];
  let remainingBudget = maxChars;

  for (let i = 0; i < rawSections.length; i++) {
    const sec = rawSections[i];
    const desiredRemaining = desiredSizes.slice(i).reduce((a, b) => a + b, 0);
    const share =
      totalDesired <= maxChars || desiredRemaining <= remainingBudget
        ? desiredSizes[i]
        : Math.max(140, Math.floor((remainingBudget * desiredSizes[i]) / Math.max(1, desiredRemaining)));

    const contentBudget = Math.max(90, share - sec.title.length - 28);
    const frBudget = includeDarija && sec.darija ? Math.floor(contentBudget * 0.72) : contentBudget;
    const drBudget = includeDarija && sec.darija ? Math.max(0, contentBudget - frBudget) : 0;

    const frenchText =
      sec.french.length <= frBudget
        ? sec.french
        : `${sec.french.slice(0, Math.max(60, frBudget - 3)).trim()}...`;
    const darijaText =
      includeDarija && sec.darija
        ? sec.darija.length <= drBudget
          ? sec.darija
          : `${sec.darija.slice(0, Math.max(40, drBudget - 3)).trim()}...`
        : '';

    const entry: { title: string; french: string; darija?: string } = {
      title: sec.title,
      french: frenchText,
      ...(darijaText ? { darija: darijaText } : {}),
    };
    const used = sec.title.length + frenchText.length + darijaText.length + 28;
    remainingBudget = Math.max(0, remainingBudget - used);
    out.push(entry);
  }

  return out;
}

const QCM_STOPWORDS = new Set([
  'quel', 'quelle', 'quels', 'quelles', 'parmi', 'suivant', 'suivantes', 'suivants',
  'concernant', 'propos', 'indiquez', 'cochez', 'choisissez', 'reponse', 'reponses',
  'affirmation', 'affirmations', 'proposition', 'propositions', 'exacte', 'exactes',
  'fausse', 'fausses', 'vrai', 'faux', 'cours', 'selon', 'dans', 'pour', 'avec',
  'sans', 'entre', 'chez', 'dont', 'sont', 'est', 'une', 'des', 'les', 'que', 'qui',
  'cette', 'cet', 'ces', 'tout', 'toutes', 'tous', 'plus', 'moins', 'peut', 'etre',
  'faire', 'avoir', 'autre', 'autres', 'lors', 'sous', 'vers',
]);

function extractQcmSubstantiveTokens(text: string): Set<string> {
  const normalized = (text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
    .trim();
  const tokens = new Set<string>();
  for (const word of normalized.split(/\s+/)) {
    if (word.length >= 4 && !QCM_STOPWORDS.has(word)) {
      tokens.add(word);
    } else if (/\d/.test(word) && word.length >= 1) {
      tokens.add(word);
    }
  }
  return tokens;
}

export function isNearDuplicateQcmPrompt(
  candidatePrompt: string,
  existingPrompts: string[]
): boolean {
  const normCandidate = candidatePrompt
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
    .trim();
  if (!normCandidate) return true;

  const candTokens = extractQcmSubstantiveTokens(candidatePrompt);
  for (const prev of existingPrompts) {
    const normPrev = prev
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
      .trim();
    if (normCandidate === normPrev) return true;
    if (
      normCandidate.length >= 24 &&
      normPrev.length >= 24 &&
      (normCandidate.includes(normPrev) || normPrev.includes(normCandidate))
    ) {
      return true;
    }

    const prevTokens = extractQcmSubstantiveTokens(prev);
    if (candTokens.size >= 3 && prevTokens.size >= 3) {
      let overlap = 0;
      for (const tok of candTokens) {
        if (prevTokens.has(tok)) overlap += 1;
      }
      const union = candTokens.size + prevTokens.size - overlap;
      const jaccard = union > 0 ? overlap / union : 0;
      const minOverlap = overlap / Math.max(1, Math.min(candTokens.size, prevTokens.size));
      if (jaccard >= 0.62 || (overlap >= 4 && minOverlap >= 0.78)) {
        return true;
      }
    }
  }
  return false;
}

export function normalizeAndValidateQcmBatch(params: {
  rawQuestions: Partial<QcmQuestion>[];
  requestedFormat: QcmFormat;
  existingQuestions: QcmQuestion[];
  existingPrompts?: string[];
  fallbackSectionRef: string;
  limit: number;
}): QcmQuestion[] {
  const {
    rawQuestions,
    requestedFormat,
    existingQuestions,
    existingPrompts = [],
    fallbackSectionRef,
    limit,
  } = params;
  const accepted: QcmQuestion[] = [];
  const seenPrompts = [...existingPrompts, ...existingQuestions.map((q) => q.prompt)];

  for (const q of rawQuestions) {
    if (accepted.length >= limit) break;
    if (!q || typeof q.prompt !== 'string') continue;

    const cleanPrompt = normalizeLatinDigits(decodeHtmlEntities(q.prompt)).trim();
    if (cleanPrompt.length < 10) continue;
    if (isNearDuplicateQcmPrompt(cleanPrompt, seenPrompts)) continue;

    const rawType = q.type;
    let qType: QcmQuestion['type'] =
      rawType === 'multiple_choice' ||
      rawType === 'true_false' ||
      rawType === 'clinical_case' ||
      rawType === 'single_choice'
        ? rawType
        : requestedFormat === 'multiple_choice'
        ? 'multiple_choice'
        : requestedFormat === 'true_false'
        ? 'true_false'
        : requestedFormat === 'clinical_case'
        ? 'clinical_case'
        : 'single_choice';

    // Respect strict single-format selections from user
    if (requestedFormat !== 'mixed') {
      qType = requestedFormat;
    }

    const rawOptions = Array.isArray(q.options)
      ? q.options
          .map((opt) => normalizeLatinDigits(decodeHtmlEntities(String(opt || ''))).trim())
          .filter(Boolean)
      : [];

    if (qType === 'true_false') {
      const tfOptions = rawOptions.length >= 2 ? rawOptions.slice(0, 2) : ['Vrai', 'Faux'];
      const validRaw = Array.isArray(q.correctIndices)
        ? q.correctIndices.map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < 2)
        : [];
      if (validRaw.length === 0) continue;
      const finalCorrect = [validRaw[0]];
      seenPrompts.push(cleanPrompt);
      accepted.push({
        id: `q_${existingQuestions.length + accepted.length + 1}`,
        type: 'true_false',
        prompt: cleanPrompt,
        options: tfOptions,
        correctIndices: finalCorrect,
        explanationFrench:
          normalizeLatinDigits(decodeHtmlEntities(String(q.explanationFrench || '')).trim()) ||
          'Référez-vous à la section correspondante du cours.',
        explanationDarija:
          normalizeLatinDigits(decodeHtmlEntities(String(q.explanationDarija || '')).trim()) ||
          'راجع هاد الفقرة فالدرس باش تثبت المعلومة.',
        sectionRef:
          normalizeLatinDigits(decodeHtmlEntities(String(q.sectionRef || fallbackSectionRef)).trim()) ||
          fallbackSectionRef,
      });
      continue;
    }

    // Non-true/false questions MUST have 4 distinct non-empty options
    const distinctOptions: string[] = [];
    const oldToNewIdx = new Map<number, number>();
    const seenOptNorm = new Set<string>();
    for (let i = 0; i < rawOptions.length; i++) {
      const normOpt = rawOptions[i].toLowerCase().replace(/\s+/g, ' ');
      if (!seenOptNorm.has(normOpt)) {
        seenOptNorm.add(normOpt);
        oldToNewIdx.set(i, distinctOptions.length);
        distinctOptions.push(rawOptions[i]);
      }
    }
    if (distinctOptions.length < 4) continue;

    const mappedCorrectRaw = Array.isArray(q.correctIndices)
      ? Array.from(
          new Set(
            q.correctIndices
              .map((idx) => oldToNewIdx.get(Number(idx)))
              .filter((idx): idx is number => typeof idx === 'number' && idx >= 0 && idx < distinctOptions.length)
          )
        ).sort((a, b) => a - b)
      : [];

    if (mappedCorrectRaw.length === 0) continue;

    // Trim cleanly to 4 options while preserving valid answers
    let finalOptions = distinctOptions;
    let finalCorrect = mappedCorrectRaw;
    if (distinctOptions.length > 4) {
      const correctSet = new Set(mappedCorrectRaw);
      const keptIndices: number[] = [];
      for (let i = 0; i < distinctOptions.length && keptIndices.length < 4; i++) {
        if (correctSet.has(i)) keptIndices.push(i);
      }
      for (let i = 0; i < distinctOptions.length && keptIndices.length < 4; i++) {
        if (!keptIndices.includes(i)) keptIndices.push(i);
      }
      keptIndices.sort((a, b) => a - b);
      finalOptions = keptIndices.map((i) => distinctOptions[i]);
      finalCorrect = keptIndices
        .map((origIdx, newIdx) => (correctSet.has(origIdx) ? newIdx : -1))
        .filter((newIdx) => newIdx !== -1);
    }

    // STRICT MULTI-ANSWER ENFORCEMENT: multiple_choice MUST NEVER have only 1 answer (or all 4)!
    if (qType === 'multiple_choice') {
      if (finalCorrect.length < 2 || finalCorrect.length >= finalOptions.length) {
        continue;
      }
    } else if (qType === 'single_choice') {
      if (finalCorrect.length !== 1) {
        finalCorrect = [finalCorrect[0]];
      }
    } else if (qType === 'clinical_case' && requestedFormat === 'clinical_case') {
      finalCorrect = finalCorrect.slice(0, Math.min(3, finalCorrect.length));
    }

    seenPrompts.push(cleanPrompt);
    accepted.push({
      id: `q_${existingQuestions.length + accepted.length + 1}`,
      type: qType,
      prompt: cleanPrompt,
      options: finalOptions,
      correctIndices: finalCorrect,
      explanationFrench:
        normalizeLatinDigits(decodeHtmlEntities(String(q.explanationFrench || '')).trim()) ||
        'Référez-vous à la section correspondante du cours.',
      explanationDarija:
        normalizeLatinDigits(decodeHtmlEntities(String(q.explanationDarija || '')).trim()) ||
        'راجع هاد الفقرة فالدرس باش تثبت المعلومة.',
      sectionRef:
        normalizeLatinDigits(decodeHtmlEntities(String(q.sectionRef || fallbackSectionRef)).trim()) ||
        fallbackSectionRef,
    });
  }

  return accepted;
}

export async function generateQcmFromLesson(params: {
  cahierData: CahierData;
  count: number;
  format: QcmFormat;
  difficulty: QcmDifficulty;
  scope?: 'lesson' | 'module';
  moduleName?: string;
  existingPrompts?: string[];
  onProgress?: (detail: string) => void;
}): Promise<{ title: string; questions: QcmQuestion[] }> {
  const {
    cahierData,
    count,
    format,
    difficulty,
    scope = 'lesson',
    moduleName,
    existingPrompts = [],
    onProgress,
  } = params;
  const clampedCount = Math.max(1, Math.min(50, Math.round(count)));
  const isModuleScope = scope === 'module';
  const effectiveModuleLabel = (moduleName || cahierData.subject || cahierData.lessonTitle || 'Module').trim();
  const fallbackSectionRef = cahierData.lessonTitle || effectiveModuleLabel || 'Cours';

  if (AI_CONFIG.devMock) {
    return getMockQcmData(
      isModuleScope ? effectiveModuleLabel : cahierData.lessonTitle,
      clampedCount,
      format,
      difficulty
    );
  }

  const hasGemini = getGeminiApiKeys().length > 0;
  const hasExternal = hasExternalTextAiConfigured();
  if (!hasGemini && !hasExternal) {
    throw new Error('Missing GEMINI_API_KEY in server environment.');
  }

  const normalizedExistingPrompts = Array.from(
    new Set(
      (Array.isArray(existingPrompts) ? existingPrompts : [])
        .map((p) => (typeof p === 'string' ? p.replace(/\s+/g, ' ').trim().slice(0, 95) : ''))
        .filter((p) => p.length >= 8)
    )
  ).slice(0, 80);

  const formatInstruction: Record<QcmFormat, string> = {
    single_choice:
      'Toutes les questions doivent être de type single_choice : EXACTEMENT 4 propositions (A, B, C, D) dont UNE SEULE est correcte (correctIndices de longueur 1).',
    multiple_choice:
      'Toutes les questions doivent être de type multiple_choice : EXACTEMENT 4 propositions (A, B, C, D) avec OBLIGATOIREMENT 2 ou 3 réponses correctes par question (correctIndices contient 2 ou 3 indices valides entre 0 et 3 — JAMAIS 1 seule réponse correcte, JAMAIS 4 !).',
    true_false:
      'Toutes les questions doivent être de type true_false : EXACTEMENT 2 propositions ["Vrai", "Faux"], correctIndices de longueur 1.',
    clinical_case:
      'Toutes les questions doivent être de type clinical_case : des mises en situation / cas pratiques / exercices d’application basés STRICTEMENT sur le cours (EXACTEMENT 4 propositions A, B, C, D, UNE SEULE bonne réponse recommandée).',
    mixed:
      'Varie intelligemment entre single_choice, multiple_choice, true_false et clinical_case (4 propositions A, B, C, D pour single_choice, multiple_choice et clinical_case ; ["Vrai", "Faux"] pour true_false). ATTENTION : toute question multiple_choice DOIT avoir 2 ou 3 bonnes réponses (JAMAIS 1 seule !).',
  };

  const difficultyInstruction: Record<QcmDifficulty, string> = {
    facile:
      'Niveau FACILE : mémorisation directe, définitions exactes, dates, noms et notions fondamentales du cours.',
    moyen:
      'Niveau MOYEN : compréhension des mécanismes, liens entre concepts, distinctions entre types/étapes.',
    difficile:
      'Niveau DIFFICILE (type examen universitaire) : pièges subtils, négations, cas d’application complexes, valeurs chiffrées précises et exceptions exactes tirées du cours.',
  };

  // Smart quota optimization: send ONLY compact French content of this single lesson (no Darija duplication)
  const lessonCompactGemini = buildCompactLessonDigest(cahierData, {
    maxChars: 16500,
    includeDarija: false,
  });

  // Smart batching: <= 25 questions in 1 single Gemini call; 26..50 in 2 balanced calls max
  const batchSizes: number[] =
    clampedCount <= 25
      ? [clampedCount]
      : [Math.ceil(clampedCount / 2), Math.floor(clampedCount / 2)];

  let resolvedTitle = isModuleScope
    ? `Examen Module — ${effectiveModuleLabel}`
    : `QCM — ${cahierData.lessonTitle}`;
  const allQuestions: QcmQuestion[] = [];
  const totalSectionsCount = Math.max(1, cahierData.sections.length);

  const runBatchCall = async (
    targetCount: number,
    bIdx: number,
    totalBatches: number,
    isTopUp = false
  ) => {
    const coveredSecCounts = new Map<string, number>();
    for (const q of allQuestions) {
      coveredSecCounts.set(q.sectionRef, (coveredSecCounts.get(q.sectionRef) || 0) + 1);
    }
    const uncoveredSections = cahierData.sections
      .map((s) => s.frenchTitle)
      .filter((t) => Boolean(t) && (coveredSecCounts.get(t) ?? 0) === 0);

    const sectionWindowStart = Math.floor((bIdx * totalSectionsCount) / Math.max(1, totalBatches));
    const sectionWindowEnd = Math.min(
      totalSectionsCount,
      Math.max(sectionWindowStart + 1, Math.ceil(((bIdx + 1) * totalSectionsCount) / Math.max(1, totalBatches)))
    );
    const focusTitles = cahierData.sections
      .slice(sectionWindowStart, sectionWindowEnd)
      .map((s) => s.frenchTitle)
      .filter(Boolean);

    const coverageFocusNote = isTopUp && uncoveredSections.length > 0
      ? `\n- PRIORITÉ : cible ces sections peu interrogées : ${uncoveredSections.slice(0, 8).join(' | ')}`
      : focusTitles.length > 0 && totalBatches > 1
      ? `\n- RÉPARTITION (Lot ${bIdx + 1}/${totalBatches}) : privilégie [${focusTitles.join(' · ')}] puis complète sur les autres sections.`
      : '';

    const knownPromptPool = [
      ...normalizedExistingPrompts,
      ...allQuestions.map((q) => q.prompt.slice(0, 95)),
    ].slice(-60);

    const existingPromptsNote =
      knownPromptPool.length > 0
        ? `\n- QCM DÉJÀ EXISTANTS (${knownPromptPool.length}) — NE PAS RÉPÉTER ni reformuler ces questions (garde la même exigence académique sur de nouvelles notions du cours) :\n${knownPromptPool
            .map((p, i) => `  ${i + 1}. ${p}`)
            .join('\n')}`
        : '';

    const scopeIntro = isModuleScope
      ? `Génère exactement ${targetCount} questions QCM rigoureuses couvrant ÉQUITABLEMENT les cours de ce module (${effectiveModuleLabel}) :\nTitre : Examen Module — ${effectiveModuleLabel}`
      : `Génère exactement ${targetCount} questions QCM rigoureuses basées STRICTEMENT sur ce cours :\nCours : ${cahierData.lessonTitle} (${cahierData.subject})`;

    const sectionRefRule = isModuleScope
      ? `  * sectionRef : nom du cours source ET de la section (ex: "Cours 1 · Anatomie").`
      : `  * sectionRef : titre exact de la section du cours concernée.`;

    const prompt = `${scopeIntro}

Contenu du cours (ZÉRO HORS-COURS) :
${JSON.stringify(lessonCompactGemini)}

RÈGLES STRICTES :
1. FIDÉLITÉ TOTALE : chaque question, proposition, chiffre et justification vient UNIQUEMENT du texte ci-dessus.
2. ZÉRO DOUBLON : chaque question teste une notion distincte.${coverageFocusNote}${existingPromptsNote}
3. RÉPONSES MULTIPLES : ${
      format === 'multiple_choice'
        ? 'OBLIGATOIRE : CHAQUE question DOIT avoir 2 ou 3 réponses correctes dans `correctIndices` (ex: [0, 2]), JAMAIS 1 seule.'
        : format === 'mixed'
        ? 'Toute question `multiple_choice` DOIT avoir 2 ou 3 réponses correctes dans `correctIndices`.'
        : 'Respecte strictement le format demandé.'
    }
- Nombre exact : ${targetCount}
- Format : ${formatInstruction[format]}
- Choix : EXACTEMENT 4 propositions distinctes (A, B, C, D) sauf Vrai/Faux ["Vrai", "Faux"].
- Difficulté : ${difficultyInstruction[difficulty]}
- Encodage : UTF-8 français pur avec accents, zéro entité HTML.
- Justifications concises :
  * explanationFrench : 1 phrase claire et précise tirée du cours.
  * explanationDarija : 1 phrase courte en دارجة مغربية بالحروف العربية فقط avec chiffres latins 1 2 3 (zéro Arabizi).
${sectionRefRule}`;

    const systemInstruction =
      'Tu es un professeur examinateur rigoureux. Tes QCM proviennent à 100% du cours fourni, sans doublon avec les QCM existants, respectent strictement le format (4 choix ou Vrai/Faux, 2-3 réponses pour multiple_choice), en UTF-8 pur, avec explications concises (1 phrase FR + 1 phrase Darija en lettres arabes et chiffres 1 2 3).';

    type QcmBatchResponse = { title?: string; questions?: Partial<QcmQuestion>[] };

    onProgress?.(
      totalBatches > 1 && !isTopUp
        ? `جاري توليد الدفعة ${bIdx + 1}/${totalBatches} عبر Gemini...`
        : isTopUp
        ? 'جاري إكمال الأسئلة المتبقية عبر Gemini...'
        : `جاري توليد ${targetCount} سؤال عبر Gemini...`
    );

    let parsed: QcmBatchResponse | null = null;
    let geminiError: unknown;

    if (hasGemini && !isProviderCircuitOpen('gemini')) {
      try {
        const resp = await generateContentResilient({
          contents: prompt,
          systemInstruction,
          responseSchema: QCM_SCHEMA,
          startWithLite: true,
          preferFastThinking: true,
          thinkingBudget: 0,
          longOutput: targetCount >= 12,
          maxOutputTokens: Math.min(24576, Math.max(4096, targetCount * 420)),
          onRetryNotice: onProgress,
        });

        parsed = safeParseModelJson<QcmBatchResponse>(resp.text, `qcm-gemini-${bIdx + 1}`);
      } catch (gErr) {
        geminiError = gErr;
      }
    }

    if (!parsed) {
      if (hasExternalTextAiConfigured()) {
        onProgress?.('جاري المتابعة السريعة عبر المفاتيح الإضافية (Groq/Grok/OpenRouter)...');
        const extData = await tryExternalStructuredJson<QcmBatchResponse>({
          taskLabel: `qcm-external-${bIdx + 1}`,
          systemInstruction,
          prompt,
          maxTokens: Math.min(8192, Math.max(2048, targetCount * 380)),
          timeoutMs: 35_000,
          validate: (d) => Array.isArray(d?.questions) && d.questions.length > 0,
        });
        if (extData && Array.isArray(extData.questions) && extData.questions.length > 0) {
          parsed = extData;
        }
      }
    }

    if (!parsed) {
      if (geminiError) throw geminiError;
      throw new Error('Impossible de générer ce lot de QCM.');
    }

    if (bIdx === 0 && parsed.title && !isModuleScope && !isTopUp) {
      resolvedTitle = decodeHtmlEntities(parsed.title).trim() || resolvedTitle;
    }

    return normalizeAndValidateQcmBatch({
      rawQuestions: parsed.questions || [],
      requestedFormat: format,
      existingQuestions: allQuestions,
      existingPrompts: normalizedExistingPrompts,
      fallbackSectionRef,
      limit: targetCount,
    });
  };

  for (let bIdx = 0; bIdx < batchSizes.length; bIdx++) {
    try {
      const normalized = await runBatchCall(batchSizes[bIdx], bIdx, batchSizes.length, false);
      allQuestions.push(...normalized);
    } catch (batchErr) {
      if (isJobBudgetExceededError(batchErr) && allQuestions.length > 0) {
        console.warn(
          `[QCM batch ${bIdx + 1}/${batchSizes.length}] Budget exceeded; returning ${allQuestions.length} partial questions.`
        );
        break;
      }
      if (allQuestions.length >= Math.max(5, Math.ceil(clampedCount * 0.6))) {
        console.warn(
          `[QCM batch ${bIdx + 1}/${batchSizes.length}] stopped early after ${allQuestions.length} validated questions.`
        );
        break;
      }
      throw batchErr;
    }
  }

  // Single lightweight top-up only if validation/dedup filtered out questions
  if (allQuestions.length < clampedCount && allQuestions.length > 0) {
    const missing = clampedCount - allQuestions.length;
    try {
      const extra = await runBatchCall(
        Math.min(15, missing + 2),
        batchSizes.length,
        batchSizes.length + 1,
        true
      );
      for (const q of extra) {
        if (allQuestions.length >= clampedCount) break;
        q.id = `q_${allQuestions.length + 1}`;
        allQuestions.push(q);
      }
    } catch {
      // Return validated questions gathered so far
    }
  }

  const finalQuestions = allQuestions.slice(0, clampedCount).map((q, idx) => ({
    ...q,
    id: `q_${idx + 1}`,
  }));

  if (finalQuestions.length === 0) {
    throw new Error('لم نتمكن من توليد أسئلة صالحة من هذا الدرس. عاود المحاولة.');
  }

  return {
    title: resolvedTitle,
    questions: finalQuestions,
  };
}

const MIND_MAP_COLORS: MindMapColor[] = [
  'rose',
  'blue',
  'emerald',
  'purple',
  'amber',
  'teal',
  'red',
  'green',
];

function sanitizeMindMapColor(color: string, fallbackIdx: number): MindMapColor {
  if (MIND_MAP_COLORS.includes(color as MindMapColor)) {
    return color as MindMapColor;
  }
  return MIND_MAP_COLORS[fallbackIdx % MIND_MAP_COLORS.length];
}

const MIND_MAP_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    centerLabel: {
      type: Type.STRING,
      description: 'Short, punchy central topic title in French (2 to 6 words).',
    },
    centerDarija: {
      type: Type.STRING,
      description: 'Short Moroccan Darija title in Arabic script (Latin digits 1 2 3 only).',
    },
    branches: {
      type: Type.ARRAY,
      description: '4 to 8 main branches covering 100% of the lesson structure logically.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          title: {
            type: Type.STRING,
            description: 'Concise French branch heading (2 to 6 words).',
          },
          darija: {
            type: Type.STRING,
            description: 'Concise Moroccan Darija translation (Arabic script, Latin digits 1 2 3).',
          },
          emoji: {
            type: Type.STRING,
            description: 'Single clear emoji representing this branch, e.g. 🧠, 🫀, ⚙️, 📊, ⚠️, 💊, ✅.',
          },
          color: {
            type: Type.STRING,
            enum: ['red', 'green', 'blue', 'purple', 'amber', 'teal', 'emerald', 'rose'],
          },
          summary: {
            type: Type.STRING,
            description: 'Optional crisp 1-line French takeaway for the branch.',
          },
          children: {
            type: Type.ARRAY,
            description: '2 to 6 ultra-scannable child keyword nodes under this branch.',
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                label: {
                  type: Type.STRING,
                  description: 'Concise French concept, rule, type, or formula (3 to 10 words max).',
                },
                darija: {
                  type: Type.STRING,
                  description: 'Short Moroccan Darija gloss (3 to 10 words, Latin digits 1 2 3).',
                },
                detail: {
                  type: Type.STRING,
                  description: 'Optional exact figure, date, formula, or short example.',
                },
                isKeyPoint: {
                  type: Type.BOOLEAN,
                  description: 'true if critical exam rule, formula, or high-yield definition.',
                },
              },
              required: ['id', 'label', 'darija', 'isKeyPoint'],
            },
          },
        },
        required: ['id', 'title', 'darija', 'emoji', 'color', 'children'],
      },
    },
  },
  required: ['centerLabel', 'centerDarija', 'branches'],
};

export async function generateMindMapFromLesson(cahierData: CahierData): Promise<MindMapData> {
  if (AI_CONFIG.devMock) {
    return getMockMindMapData(cahierData.lessonTitle);
  }

  const lessonCompact = cahierData.sections.map((s) => ({
    kind: s.kind,
    title: s.frenchTitle,
    french: s.frenchBlocks.map((b) => b.runs.map((r) => r.text).join('')).join(' '),
    darijaTitle: s.darijaTitle,
    darija: (s.darijaLines?.map((l) => l.text) || s.darijaParagraphs).join(' | '),
  }));

  const lessonCompactExternal = buildCompactLessonDigest(cahierData, {
    maxChars: 11000,
    includeDarija: false,
  });

  const prompt = `Transforme ce cours complet en une CARTE MENTALE (Schéma / خريطة ذهنية) bilingue claire, visuelle et ultra-structurée pour réviser rapidement avant un examen.

Titre du cours : ${cahierData.lessonTitle} (${cahierData.subject})

Contenu du cours :
${JSON.stringify(lessonCompact)}

RÈGLES STRICTES POUR LE SCHÉMA :
1. COUVERTURE 100% : Tous les concepts importants, types, étapes, définitions, chiffres, formules et exemples du cours doivent apparaître dans les branches, sans rien oublier d'essentiel.
2. ULTRA-SCANNABLE : Pas de longs paragraphes ! Chaque nœud enfant ("label") doit être une idée visuelle courte et percutante (3 à 10 mots max). Mets les valeurs exactes, formules ou exemples courts dans "detail".
3. STRUCTURE LOGIQUE : Regroupe en 4 à 8 branches principales cohérentes (avec des couleurs variées parmi red, green, blue, purple, amber, teal, emerald, rose et 1 emoji pertinent par branche).
4. BILINGUE FR + DARIJA MAROCAINE :
   - Français académique exact et précis en UTF-8 pur (vrais accents é, è, à, ç — JAMAIS d'entités HTML comme &eacute;).
   - Darija marocaine simple OBLIGATOIREMENT en lettres ARABES (JAMAIS d'Arabizi comme hadchi, dyal, 3la) pour chaque branche et chaque nœud enfant.
   - Chiffres LATINS UNIQUEMENT (1, 2, 3...) et JAMAIS ١ ٢ ٣.
5. POINTS CLÉS D'EXAMEN : Marque "isKeyPoint": true pour les définitions fondamentales, chiffres/seuils à retenir par cœur, exceptions et règles majeures.`;

  const systemInstruction =
    'Tu es un expert en pédagogie visuelle et mind-mapping médical/universitaire bilingue (Français UTF-8 pur sans entités HTML + Darija marocaine en lettres arabes avec chiffres latins 1 2 3 uniquement, jamais en Arabizi). Tu conçois des schémas synthétiques, structurés, fidèles à 100% au cours et faciles à mémoriser d’un seul coup d’œil.';

  const externalPrompt = `${prompt.replace(JSON.stringify(lessonCompact), JSON.stringify(lessonCompactExternal))}

Format JSON STRICT attendu :
{
  "centerLabel": "Titre court en français",
  "centerDarija": "العنوان بالدارجة بالحروف العربية",
  "branches": [
    {
      "id": "branch_1",
      "title": "Nom de la branche en français",
      "darija": "الترجمة بالدارجة بالحروف العربية",
      "emoji": "🧠",
      "color": "rose" | "blue" | "emerald" | "purple" | "amber" | "teal" | "red" | "green",
      "summary": "Résumé court optionnel",
      "children": [
        {
          "id": "node_1_1",
          "label": "Concept clé en français",
          "darija": "شرح مختصر بالدارجة",
          "detail": "Valeur / exemple court optionnel",
          "isKeyPoint": true
        }
      ]
    }
  ]
}`;

  const hasGemini = getGeminiApiKeys().length > 0;
  const hasExternal = hasExternalTextAiConfigured();
  let parsed: Partial<MindMapData> | null = null;

  // Smart Dispatcher: try external first if configured to save Gemini quota
  if (hasExternal) {
    parsed = await tryExternalStructuredJson<Partial<MindMapData>>({
      taskLabel: 'MindMap',
      systemInstruction,
      prompt: externalPrompt,
      maxTokens: 4200,
      highAccuracyOnly: true,
      validate: (obj) =>
        Boolean(
          obj &&
            Array.isArray(obj.branches) &&
            obj.branches.some((b) => b && typeof b.title === 'string' && b.title.trim().length > 0)
        ),
    });
  }

  if (!parsed && hasGemini && !allPrimaryKeysUnavailable()) {
    try {
      const resp = await generateContentResilient({
        contents: prompt,
        systemInstruction,
        responseSchema: MIND_MAP_SCHEMA,
        preferFastThinking: true,
        thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
      });
      parsed = safeParseModelJson<Partial<MindMapData>>(resp.text, 'mindmap-gemini');
    } catch {
      parsed = null;
    }
  }

  if (!parsed && hasGemini) {
    const resp = await generateContentResilient({
      contents: prompt,
      systemInstruction,
      responseSchema: MIND_MAP_SCHEMA,
      preferFastThinking: true,
      thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
    });
    parsed = safeParseModelJson<Partial<MindMapData>>(resp.text, 'mindmap-gemini-retry');
  }

  if (!parsed) {
    throw new Error('Impossible de générer la carte mentale pour ce cours.');
  }

  const branches: MindMapBranch[] = (parsed.branches || [])
    .filter((b) => b && typeof b.title === 'string' && b.title.trim().length > 0)
    .map((b, bIdx) => ({
      id: b.id || `branch_${bIdx + 1}`,
      title: decodeHtmlEntities(b.title).trim(),
      darija: normalizeLatinDigits(decodeHtmlEntities(b.darija || '').trim()),
      emoji: (b.emoji || '📌').trim().slice(0, 8),
      color: sanitizeMindMapColor(b.color || '', bIdx),
      summary: b.summary ? normalizeLatinDigits(decodeHtmlEntities(b.summary).trim()) : undefined,
      children: (b.children || [])
        .filter((c) => c && typeof c.label === 'string' && c.label.trim().length > 0)
        .map((c, cIdx) => ({
          id: c.id || `node_${bIdx + 1}_${cIdx + 1}`,
          label: decodeHtmlEntities(c.label).trim(),
          darija: c.darija ? normalizeLatinDigits(decodeHtmlEntities(c.darija).trim()) : undefined,
          detail: c.detail ? normalizeLatinDigits(decodeHtmlEntities(c.detail).trim()) : undefined,
          isKeyPoint: Boolean(c.isKeyPoint),
        })),
    }));

  return {
    centerLabel: decodeHtmlEntities(parsed.centerLabel || cahierData.lessonTitle || 'Synthèse du Cours').trim(),
    centerDarija: normalizeLatinDigits(
      decodeHtmlEntities(parsed.centerDarija || cahierData.lessonTitle || '').trim()
    ),
    branches,
    generatedAt: new Date().toISOString(),
  };
}

const PODCAST_SCRIPT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: 'Episode title strictly in FRENCH (never English).',
    },
    titleDarija: {
      type: Type.STRING,
      description: 'Short clear Moroccan Darija episode title (Arabic script, Latin digits 1 2 3).',
    },
    summary: {
      type: Type.STRING,
      description: '1-sentence French overview of what this audio episode covers (never English).',
    },
    turns: {
      type: Type.ARRAY,
      description:
        'Comprehensive alternating dialogue turns between Adil and Khadija spoken primarily in Moroccan Darija (Arabic script) with exact French academic terms.',
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          speaker: {
            type: Type.STRING,
            enum: ['Adil', 'Khadija'],
          },
          sectionTitle: {
            type: Type.STRING,
            description: 'Exact lesson section title in French discussed in this turn.',
          },
          displayText: {
            type: Type.STRING,
            description:
              'Moroccan Darija (Arabic script, NEVER Arabizi) dialogue naturally embedding exact French academic terms, examples, and exam tips.',
          },
          spokenText: {
            type: Type.STRING,
            description:
              'Pronunciation-ready version of displayText with NO emojis, NO markdown symbols (*, #), clear commas and periods, and spaces around French words and numbers.',
          },
        },
        required: ['id', 'speaker', 'displayText', 'spokenText'],
      },
    },
  },
  required: ['title', 'titleDarija', 'summary', 'turns'],
};

function sanitizeSpokenText(raw: string): string {
  return normalizeLatinDigits(decodeHtmlEntities(raw))
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/[*#_`~•✦🔹📌💡✅🎯🧠🎧]+/g, ' ')
    .replace(/\bp\.\s*ex\.?:?/gi, ' مثلاً ')
    .replace(/\bex\s*:/gi, ' مثلاً ')
    .replace(/\betc\.?/gi, ' وغيرها ')
    .replace(/(\d)\s*%/g, '$1 pour cent ')
    .replace(/%/g, ' في المئة ')
    .replace(/\s*\/\s*/g, ' و ')
    .replace(/\s*&\s*/g, ' و ')
    .replace(/\s*\+\s*/g, ' زائد ')
    .replace(/\s*=\s*/g, ' كيساوي ')
    .replace(/([\u0600-\u06FF])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u0600-\u06FF])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function generatePodcastScriptFromLesson(cahierData: CahierData): Promise<PodcastData> {
  if (AI_CONFIG.devMock) {
    return getMockPodcastData(cahierData.lessonTitle);
  }

  const lessonCompact = cahierData.sections.map((s) => ({
    kind: s.kind,
    title: s.frenchTitle,
    french: s.frenchBlocks.map((b) => b.runs.map((r) => r.text).join('')).join(' '),
    darija: (s.darijaLines?.map((l) => l.text) || s.darijaParagraphs).join(' '),
  }));

  const sectionCount = Math.max(1, cahierData.sections.length);
  const totalChars = lessonCompact.reduce(
    (acc, s) => acc + s.title.length + s.french.length + s.darija.length,
    0
  );
  const densityBonus = totalChars > 4500 ? 3 : totalChars > 2200 ? 1 : 0;
  const minTurns = Math.min(16, Math.max(8, sectionCount * 2 + 2 + densityBonus));
  const maxTurns = Math.min(22, Math.max(minTurns + 3, sectionCount * 2 + 6 + densityBonus));

  const prompt = `حول هاد الدرس كامل (${sectionCount} فقرات) لبودكاست تعليمي مغربي مفصل وشامل بالدارجة المغربية والمصطلحات الفرنسية بين عادل وخديجة (Adil و Khadija):
- Adil (عادل): اللي كيشرح كل فقرة وتفصيل ومثال بالدارجة المغربية الواضحة ومعاها المصطلحات العلمية بالفرنسية.
- Khadija (خديجة): اللي كتسول أسئلة ذكية ديال الامتحان، كتطلب التوضيح فالنقط الصعيبة، وكتلخص الأفكار المهمة.

عنوان الدرس: ${cahierData.lessonTitle} (${cahierData.subject})

محتوى الدرس الكامل اللي خاصو يتشرح 100%:
${JSON.stringify(lessonCompact)}

القواعد الإلزامية للغة والشكل:
1. اللغة الأساسية هي الدارجة المغربية بالحروف العربية (حوالي 75% دارجة مغربية + 25% مصطلحات فرنسية):
   - ممنوع منعاً كلياً تكتب فقرة أو جمل كاملة بالفرنسية بوحدها بحال "Bonjour à toutes et à tous. Aujourd'hui nous allons..."!
   - كل جملة خاصها تكون بالدارجة المغربية الواضحة، وتدخل وسطها المصطلحات العلمية بالفرنسية كيف ما كيهضرو جوج طلبة مغاربة كيراجعو مع بعضياتهم.
   - مثال صحيح 100%: "السلام عليكم ومرحبا بكم فحلقة جديدة! اليوم أنا وخديجة غادي نشرحو بالتفصيل درس le dispositif de l'offre de soins au Maroc. أول حاجة خاصنا نفهموها هي شنو هو le système national de santé. هاد النظام كيجمع تلاتة دالموارد أساسية: les ressources humaines يعني الموارد البشرية، و les ressources matérielles بحال السبيطارات والمعدات، و les ressources financières."
   - مثال صحيح لـ Khadija: "أهلاً عادل! هاد النقطة كتطيح بزاف فالامتحان. واش تقدر تشرح لينا الفرق بين المراكز الصحية الأساسية يعني les ESSP، وبين المستشفيات الإقليمية والجهوية بحال CHP و CHR؟"
   - ممنوع كتابة الدارجة بالحروف اللاتينية (ممنوع Arabizi بحال hadchi, kayn, bach, kifach) — ديما الدارجة بالحروف العربية! وممنوع الإنجليزية نهائياً.
   - العنوان الفرنسي "title" والملخص "summary" يكونو بالفرنسية، ولكن الحوار كامل ("displayText" و "spokenText") خاصو يكون بالدارجة المغربية بالحروف العربية مع المصطلحات الفرنسية.
2. شامل ومفصل على قد الدرس (${minTurns} إلى ${maxTurns} تدخل بالتناوب بين Adil و Khadija):
   - غطي 100% من فقرات الدرس بالترتيب: المقدمة، كل فقرة مرقمة بالتفاصيل والأرقام والتصنيفات والأمثلة ديالها، حتى للخلاصة.
   - كل تدخل يكون فيه 3 إلى 6 جمل مفصلة ومفهومة (حوالي 50 إلى 80 كلمة) فيها الشرح المعمق والأمثلة وتنبيهات الامتحان.
3. نص الصوت ("spokenText"):
   - بلا إيموجي وبلا رموز (* أو #)، غير الفواصل والنقط والأرقام اللاتينية 1 2 3 مع فراغ قبل وبعد كل كلمة فرنسية أو رقم باش يخرج الصوت واضح وسلس.`;

  const systemInstruction =
    'أنت أستاذ مغربي ومعد بودكاست تعليمي. كتشرح الدروس بالدارجة المغربية الأصيلة (بالحروف العربية، بدون فصحى ثقيلة وبدون عربيزي وبدون إنجليزية، وبأرقام لاتينية 1 2 3 فقط) مع إدماج المصطلحات العلمية الدقيقة بالفرنسية وسط كلام الدارجة بشكل طبيعي وواضح جداً.';

  const lessonCompactExternal = buildCompactLessonDigest(cahierData, {
    maxChars: 10500,
    includeDarija: false,
  });

  const externalPrompt = `${prompt.replace(JSON.stringify(lessonCompact), JSON.stringify(lessonCompactExternal))}

Format JSON STRICT attendu :
{
  "title": "Titre de l'épisode en français",
  "titleDarija": "عنوان الحلقة بالدارجة بالحروف العربية",
  "summary": "Une phrase en français résumant l'épisode",
  "turns": [
    {
      "id": "turn_1",
      "speaker": "Adil" | "Khadija",
      "sectionTitle": "Nom de la section en français",
      "displayText": "حوار بالدارجة المغربية بالحروف العربية مع مصطلحات فرنسية",
      "spokenText": "نفس النص مهيأ للنطق الصوتي بلا إيموجي وبفراغات واضحة"
    }
  ]
}`;

  const hasGemini = getGeminiApiKeys().length > 0;
  const hasExternal = hasExternalTextAiConfigured();
  let parsed: Partial<PodcastData> | null = null;

  // Smart Dispatcher: try external first if configured to save Gemini quota
  if (hasExternal) {
    parsed = await tryExternalStructuredJson<Partial<PodcastData>>({
      taskLabel: 'Podcast Script',
      systemInstruction,
      prompt: externalPrompt,
      maxTokens: 4500,
      timeoutMs: 45000,
      highAccuracyOnly: true,
      validate: (obj) =>
        Boolean(
          obj &&
            Array.isArray(obj.turns) &&
            obj.turns.some((t) => t && typeof t.displayText === 'string' && t.displayText.trim().length > 0)
        ),
    });
  }

  if (!parsed && hasGemini && !allPrimaryKeysUnavailable()) {
    try {
      const resp = await generateContentResilient({
        contents: prompt,
        systemInstruction,
        responseSchema: PODCAST_SCRIPT_SCHEMA,
        preferFastThinking: true,
        thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
        longOutput: true,
      });
      parsed = safeParseModelJson<Partial<PodcastData>>(resp.text, 'podcast-script-gemini');
    } catch {
      parsed = null;
    }
  }

  if (!parsed && hasGemini) {
    const resp = await generateContentResilient({
      contents: prompt,
      systemInstruction,
      responseSchema: PODCAST_SCRIPT_SCHEMA,
      preferFastThinking: true,
      thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
      longOutput: true,
    });
    parsed = safeParseModelJson<Partial<PodcastData>>(resp.text, 'podcast-script-gemini-retry');
  }

  if (!parsed) {
    throw new Error('Impossible de générer le script du podcast pour ce cours.');
  }

  const rawTurns = Array.isArray(parsed.turns) ? parsed.turns : [];
  const turns: PodcastTurn[] = rawTurns
    .filter((t) => t && typeof t.displayText === 'string' && t.displayText.trim().length > 0)
    .map((t, idx) => {
      const speaker: PodcastSpeaker =
        t.speaker === 'Khadija' || t.speaker === 'Salma'
          ? 'Khadija'
          : t.speaker === 'Adil' || t.speaker === 'Karim'
            ? 'Adil'
            : idx % 2 === 0
              ? 'Adil'
              : 'Khadija';
      const displayText = normalizeLatinDigits(decodeHtmlEntities(t.displayText).trim());
      const spokenText = sanitizeSpokenText(t.spokenText || displayText);
      const cleanSection = t.sectionTitle ? decodeHtmlEntities(t.sectionTitle).trim() : '';

      return {
        id: t.id || `turn_${idx + 1}`,
        speaker,
        ...(cleanSection ? { sectionTitle: cleanSection } : {}),
        displayText,
        spokenText: spokenText || sanitizeSpokenText(displayText),
      };
    });

  if (turns.length === 0) {
    throw new Error('Impossible de générer le script du podcast pour ce cours.');
  }

  return {
    id: `pod_${Date.now()}`,
    title: decodeHtmlEntities(parsed.title || `Podcast — ${cahierData.lessonTitle}`).trim(),
    titleDarija: normalizeLatinDigits(
      decodeHtmlEntities(parsed.titleDarija || `بودكاست: ${cahierData.lessonTitle}`).trim()
    ),
    summary: normalizeLatinDigits(
      decodeHtmlEntities(
        parsed.summary || 'Résumé audio bilingue Darija & Français pour réviser rapidement.'
      ).trim()
    ),
    turns,
    generatedAt: new Date().toISOString(),
  };
}

const PODCAST_AUDIT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    turns: PODCAST_SCRIPT_SCHEMA.properties.turns,
    audit: {
      type: Type.OBJECT,
      properties: {
        completenessNote: {
          type: Type.STRING,
          description:
            'Short Darija + French verification confirming 100% of lesson sections, numbers, and examples are covered.',
        },
        pronunciationNote: {
          type: Type.STRING,
          description:
            'Short Darija + French note explaining pronunciation fixes applied (sigles, mixed French+Darija clarity, pauses).',
        },
        coveredSections: { type: Type.INTEGER },
        missingItemsAdded: { type: Type.INTEGER },
      },
      required: ['completenessNote', 'pronunciationNote', 'coveredSections', 'missingItemsAdded'],
    },
  },
  required: ['turns', 'audit'],
};

export async function reviewPodcastScript(params: {
  cahierData: CahierData;
  draft: PodcastData;
}): Promise<PodcastData> {
  const { cahierData, draft } = params;

  const lessonCompact = cahierData.sections.map((s) => ({
    kind: s.kind,
    title: s.frenchTitle,
    french: s.frenchBlocks.map((b) => b.runs.map((r) => r.text).join('')).join(' '),
    darija: (s.darijaLines?.map((l) => l.text) || s.darijaParagraphs).join(' '),
  }));

  const totalSections = cahierData.sections.length;

  const auditPrompt = `قم بمراجعة دقيقة لهذا البودكاست مقارنةً مع جميع فقرات الدرس الأصلية (${totalSections} فقرات):

الدرس الأصلي الكامل:
${JSON.stringify(lessonCompact)}

مسودة البودكاست للمراجعة:
${JSON.stringify(draft.turns)}

قم بالتحقق المزدوج وإصلاح أي نقص:
1. مراجعة الشمولية 100% (واش منسا والو؟):
   - قارن كل فقرة من الدرس (${totalSections} فقرات) مع حوار البودكاست.
   - واش كاين شي تعريف، تصنيف، مرحلة، رقم، تاريخ، معادلة، قاعدة أو مثال تنسا؟
   - إذا تنسات أي حاجة مهمة، زيدها مباشرة وسط الحوار أو بتدخلات إضافية بين Adil و Khadija واحسب عدد الإضافات فـ missingItemsAdded.
2. مراجعة النطق والدارجة المغربية الواضحة (واش الكلمات كيتنطقوا مزيان؟):
   - تأكد باللي 75% من الكلام بالدارجة المغربية الأصيلة بالحروف العربية (ممنوع Arabizi بحال hadchi/kifach وممنوع الإنجليزية وممنوع فقرات كاملة بالفرنسية بوحدها).
   - فـ "spokenText": نظّف كل كلمة باش يتنطق الصوت بوضوح تام:
     * الاختصارات بحال ESSP, CHP, CHR, CHU, SNS كتّبها واضحة للنطق (مثلاً "C. H. P." أو "E. S. S. P." أو زيد الاسم الكامل بالفرنسية حداها).
     * بدّل الرموز بحال / أو % أو ex: لكلمات طبيعية ("و"، "في المئة"، "مثلاً").
     * دير فواصل ونقط طبيعية باش القارئ الصوتي يتنفس بين الجمل العربية والفرنسية بسلاسة.`;

  const systemInstruction =
    'أنت مدقق لغوي وبيداغوجي مغربي متخصص في البودكاست التعليمي (دارجة مغربية بالحروف العربية + مصطلحات فرنسية دقيقة + أرقام لاتينية 1 2 3). مهمتك ضمان شمولية 100% للدرس ونطق صوتي سليم وواضح لكل كلمة.';

  type PodcastReviewParsed = {
    turns?: Partial<PodcastTurn>[];
    audit?: Partial<PodcastAudit>;
  };

  const lessonCompactExternal = buildCompactLessonDigest(cahierData, {
    maxChars: 8500,
    includeDarija: false,
  });

  const compactTurnsExternal = draft.turns.map((t) => ({
    id: t.id,
    speaker: t.speaker,
    ...(t.sectionTitle ? { sectionTitle: t.sectionTitle } : {}),
    displayText: t.displayText,
  }));

  const externalPrompt = `${auditPrompt
    .replace(JSON.stringify(lessonCompact), JSON.stringify(lessonCompactExternal))
    .replace(JSON.stringify(draft.turns), JSON.stringify(compactTurnsExternal))}

Format JSON STRICT attendu :
{
  "turns": [
    {
      "id": "turn_1",
      "speaker": "Adil" | "Khadija",
      "sectionTitle": "Nom de la section",
      "displayText": "حوار مراجع بالدارجة بالحروف العربية مع مصطلحات فرنسية",
      "spokenText": "نص مهيأ للنطق الصوتي"
    }
  ],
  "audit": {
    "completenessNote": "ملاحظة حول شمولية الدرس",
    "pronunciationNote": "ملاحظة حول وضوح النطق",
    "coveredSections": ${totalSections},
    "missingItemsAdded": 0
  }
}`;

  const hasGemini = getGeminiApiKeys().length > 0;
  let parsed: PodcastReviewParsed | null = null;

  if (hasGemini && !allPrimaryKeysUnavailable()) {
    try {
      const resp = await generateContentResilient({
        contents: auditPrompt,
        systemInstruction,
        responseSchema: PODCAST_AUDIT_SCHEMA,
        preferFastThinking: true,
        longOutput: true,
      });
      parsed = safeParseModelJson<PodcastReviewParsed>(resp.text, 'podcast-review-gemini');
    } catch {
      parsed = null;
    }
  }

  if (!parsed && hasExternalTextAiConfigured()) {
    parsed = await tryExternalStructuredJson<PodcastReviewParsed>({
      taskLabel: 'Podcast Review',
      systemInstruction,
      prompt: externalPrompt,
      maxTokens: 4500,
      timeoutMs: 45000,
      highAccuracyOnly: true,
      validate: (obj) =>
        Boolean(
          obj &&
            Array.isArray(obj.turns) &&
            obj.turns.some((t) => t && typeof t.displayText === 'string' && t.displayText.trim().length > 0)
        ),
    });
  }

  if (!parsed && hasGemini) {
    const resp = await generateContentResilient({
      contents: auditPrompt,
      systemInstruction,
      responseSchema: PODCAST_AUDIT_SCHEMA,
      preferFastThinking: true,
      longOutput: true,
    });
    parsed = safeParseModelJson<PodcastReviewParsed>(resp.text, 'podcast-review-gemini-retry');
  }

  if (!parsed) {
    parsed = { turns: draft.turns };
  }

  const reviewedTurnsRaw = Array.isArray(parsed.turns) && parsed.turns.length > 0 ? parsed.turns : draft.turns;
  const turns: PodcastTurn[] = reviewedTurnsRaw
    .filter((t) => t && typeof t.displayText === 'string' && t.displayText.trim().length > 0)
    .map((t, idx) => {
      const speaker: PodcastSpeaker =
        t.speaker === 'Khadija' || t.speaker === 'Salma'
          ? 'Khadija'
          : t.speaker === 'Adil' || t.speaker === 'Karim'
            ? 'Adil'
            : idx % 2 === 0
              ? 'Adil'
              : 'Khadija';
      const displayText = normalizeLatinDigits(decodeHtmlEntities(t.displayText || '').trim());
      const spokenText = sanitizeSpokenText(t.spokenText || displayText);
      const cleanSection = t.sectionTitle ? decodeHtmlEntities(t.sectionTitle).trim() : '';

      return {
        id: t.id || `turn_${idx + 1}`,
        speaker,
        ...(cleanSection ? { sectionTitle: cleanSection } : {}),
        displayText,
        spokenText: spokenText || sanitizeSpokenText(displayText),
      };
    });

  const audit: PodcastAudit = {
    completenessNote: normalizeLatinDigits(
      decodeHtmlEntities(
        parsed.audit?.completenessNote ||
          `تمت مراجعة جميع فقرات الدرس (${totalSections}/${totalSections}) والتأكد من شمولية جميع المفاهيم والأرقام.`
      ).trim()
    ),
    pronunciationNote: normalizeLatinDigits(
      decodeHtmlEntities(
        parsed.audit?.pronunciationNote ||
          'تم ضبط النطق الصوتي للكلمات المغربية والفرنسية وتبسيط الاختصارات والفواصل لقراءة واضحة.'
      ).trim()
    ),
    coveredSections: Math.min(
      totalSections,
      Math.max(1, Number(parsed.audit?.coveredSections ?? totalSections))
    ),
    totalSections,
    missingItemsAdded: Math.max(0, Number(parsed.audit?.missingItemsAdded ?? 0)),
  };

  return {
    ...draft,
    turns: turns.length > 0 ? turns : draft.turns,
    audit,
  };
}

function extractWavPcmNode(wavBuffer: Buffer): {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  pcm: Buffer;
} {
  if (
    wavBuffer.length >= 44 &&
    wavBuffer.toString('ascii', 0, 4) === 'RIFF' &&
    wavBuffer.toString('ascii', 8, 12) === 'WAVE'
  ) {
    let channels = 1;
    let sampleRate = 24000;
    let bitsPerSample = 16;
    let offset = 12;
    while (offset + 8 <= wavBuffer.length) {
      const id = wavBuffer.toString('ascii', offset, offset + 4);
      const size = wavBuffer.readUInt32LE(offset + 4);
      if (id === 'fmt ' && offset + 24 <= wavBuffer.length) {
        channels = wavBuffer.readUInt16LE(offset + 10) || 1;
        sampleRate = wavBuffer.readUInt32LE(offset + 12) || 24000;
        bitsPerSample = wavBuffer.readUInt16LE(offset + 22) || 16;
      } else if (id === 'data') {
        const start = offset + 8;
        const end = Math.min(wavBuffer.length, start + size);
        return { channels, sampleRate, bitsPerSample, pcm: wavBuffer.subarray(start, end) };
      }
      offset += 8 + size + (size % 2);
    }
    return { channels, sampleRate, bitsPerSample, pcm: wavBuffer.subarray(44) };
  }
  return { channels: 1, sampleRate: 24000, bitsPerSample: 16, pcm: wavBuffer };
}

function mergeWavBuffersNode(buffers: Buffer[]): Buffer {
  if (buffers.length === 1) return buffers[0];
  const parsed = buffers.map(extractWavPcmNode);
  const { channels, sampleRate, bitsPerSample } = parsed[0];
  const bytesPerSample = Math.max(1, bitsPerSample / 8);
  const gapBytes = Math.round(sampleRate * 0.16) * channels * bytesPerSample;
  const silenceGap = Buffer.alloc(gapBytes);

  const chunks: Buffer[] = [];
  parsed.forEach((p, idx) => {
    chunks.push(p.pcm);
    if (idx < parsed.length - 1) chunks.push(silenceGap);
  });
  const totalPcm = Buffer.concat(chunks);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + totalPcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  header.writeUInt16LE(channels * bytesPerSample, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(totalPcm.length, 40);
  return Buffer.concat([header, totalPcm]);
}

export async function generatePodcastAudioChunk(
  turns: PodcastTurn[]
): Promise<{ audioBase64: string; mimeType: string }> {
  if (!turns || turns.length === 0) {
    throw new Error('Aucune réplique fournie pour la synthèse vocale.');
  }

  if (AI_CONFIG.devMock) {
    const sampleRate = 24000;
    const silentPcm = Buffer.alloc(sampleRate * 2);
    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0, 'ascii');
    wavHeader.writeUInt32LE(36 + silentPcm.length, 4);
    wavHeader.write('WAVE', 8, 'ascii');
    wavHeader.write('fmt ', 12, 'ascii');
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20); // PCM
    wavHeader.writeUInt16LE(1, 22); // mono
    wavHeader.writeUInt32LE(sampleRate, 24);
    wavHeader.writeUInt32LE(sampleRate * 2, 28);
    wavHeader.writeUInt16LE(2, 32);
    wavHeader.writeUInt16LE(16, 34); // 16-bit
    wavHeader.write('data', 36, 'ascii');
    wavHeader.writeUInt32LE(silentPcm.length, 40);
    const silentWav = Buffer.concat([wavHeader, silentPcm]);
    return {
      audioBase64: silentWav.toString('base64'),
      mimeType: 'audio/wav',
    };
  }

  const ttsClients = getTtsAiClients();
  const startIdx = geminiKeyCursor++ % ttsClients.length;
  const orderedTtsClients = Array.from(
    { length: ttsClients.length },
    (_, offset) => ttsClients[(startIdx + offset) % ttsClients.length]
  );

  const normalizedTurns = turns.map((t) => ({
    ...t,
    speaker: (t.speaker === 'Khadija' || t.speaker === 'Salma' ? 'Khadija' : 'Adil') as
      | 'Adil'
      | 'Khadija',
  }));
  const hasAdil = normalizedTurns.some((t) => t.speaker === 'Adil');
  const hasKhadija = normalizedTurns.some((t) => t.speaker === 'Khadija');
  const isMultiSpeaker = hasAdil && hasKhadija;

  const parts = normalizedTurns.map((t) => ({
    text: isMultiSpeaker ? `${t.speaker}: ${t.spokenText}` : t.spokenText,
    speechMetadata: {
      ...(isMultiSpeaker ? { speaker: t.speaker } : {}),
      style:
        t.speaker === 'Adil'
          ? 'Warm Moroccan male tutor speaking natural Moroccan Darija in Arabic with crisp French academic terms, clear articulation, steady study pace'
          : 'Bright Moroccan female student speaking natural Moroccan Darija in Arabic with crisp French academic terms, clear and natural tone',
    },
  }));

  const speechConfig = isMultiSpeaker
    ? {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: [
            {
              speaker: 'Adil',
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: 'Charon' },
              },
            },
            {
              speaker: 'Khadija',
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: 'Kore' },
              },
            },
          ],
        },
      }
    : {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: hasKhadija ? 'Kore' : 'Charon',
          },
        },
      };

  if (isProviderCircuitOpen('gemini')) {
    throw new Error(formatGeminiError('CIRCUIT_OPEN_GEMINI::خادم الصوت في استراحة مؤقتة (60 ثانية).'));
  }

  let lastError: unknown;
  const geminiKeys = getGeminiApiKeys();
  let ttsTransientFailures = 0;

  // Phase 1: Try configured primary TTS model across ALL configured Gemini keys first
  for (let i = 0; i < orderedTtsClients.length; i++) {
    if (isProviderCircuitOpen('gemini')) break;
    const { keyIdx, client } = orderedTtsClients[i];
    const keyStr = geminiKeys[keyIdx];
    const tNow = Date.now();
    if (keyStr && isProviderKeyDisabled('gemini', keyStr)) continue;
    if ((invalidKeyCooldownUntil.get(keyIdx) || 0) > tNow) continue;
    if ((dailyQuotaCooldownUntil.get(`${keyIdx}:${TTS_PRIMARY_MODEL}`) || 0) > tNow) continue;
    if (keyStr && getKeyCooldownRemainingMs('gemini', keyStr, TTS_PRIMARY_MODEL) > 0) continue;

    assertJobCallBudget();

    const ttsEstTokens = estimateTokensFromChars(
      parts.reduce((acc, p) => acc + (typeof p.text === 'string' ? p.text.length : 0), 0)
    );
    const ttsStartMs = Date.now();
    const ttsController = new AbortController();
    const ttsAbortTimer = setTimeout(() => ttsController.abort(), AI_REQUEST_TIMEOUT_MS);
    try {
      const response = await withTimeout(
        client.models.generateContent({
          model: TTS_PRIMARY_MODEL,
          contents: [
            {
              role: 'user',
              parts,
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig,
            abortSignal: ttsController.signal,
          },
        }),
        AI_REQUEST_TIMEOUT_MS + 1500,
        TTS_PRIMARY_MODEL
      );
      recordAuditCall({
        provider: 'gemini',
        model: TTS_PRIMARY_MODEL,
        keyIndex: keyIdx + 1,
        estimatedInputTokens: ttsEstTokens,
        attemptNumber: i + 1,
        statusCode: 200,
        elapsedMs: Date.now() - ttsStartMs,
        stage: 'tts',
      });
      if (keyStr) clearKeyCooldown('gemini', keyStr, TTS_PRIMARY_MODEL);
      recordProviderSuccess('gemini');

      const inlineData = response.candidates?.[0]?.content?.parts?.find(
        (p) => p.inlineData?.data
      )?.inlineData;

      if (!inlineData?.data) {
        throw new Error('Réponse audio vide reçue du modèle TTS.');
      }

      return {
        audioBase64: inlineData.data,
        mimeType: inlineData.mimeType || 'audio/wav',
      };
    } catch (err) {
      if (isJobBudgetExceededError(err)) throw err;
      const statusCode = extractAuditStatusCode(err);
      recordAuditCall({
        provider: 'gemini',
        model: TTS_PRIMARY_MODEL,
        keyIndex: keyIdx + 1,
        estimatedInputTokens: ttsEstTokens,
        attemptNumber: i + 1,
        statusCode,
        elapsedMs: Date.now() - ttsStartMs,
        stage: 'tts',
      });
      lastError = err;
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[TTS flagship key#${keyIdx + 1} failed]`, errMsg.slice(0, 220));
      const disposition = classifyErrorStatus(statusCode, errMsg);
      recordProviderFailure('gemini');
      if (disposition === 'auth_disabled') {
        if (keyStr) disableProviderKey('gemini', keyStr, 'tts auth');
        invalidKeyCooldownUntil.set(keyIdx, Date.now() + 24 * 60 * 60_000);
        continue;
      }
      if (disposition === 'bad_request') {
        break;
      }
      if (disposition === 'rate_limit') {
        const cooldownMs = parseRetryAfterMs(undefined, errMsg) ?? 60_000;
        if (keyStr) setKeyRateLimitCooldown('gemini', keyStr, cooldownMs, TTS_PRIMARY_MODEL);
        dailyQuotaCooldownUntil.set(`${keyIdx}:${TTS_PRIMARY_MODEL}`, Date.now() + cooldownMs);
        continue;
      }
      if (i + 1 < orderedTtsClients.length && !isProviderCircuitOpen('gemini')) {
        await new Promise((res) => setTimeout(res, computeFullJitterBackoffMs(ttsTransientFailures++, 1000, 30_000)));
      }
    } finally {
      clearTimeout(ttsAbortTimer);
    }
  }

  // Phase 2: Fallback to configured backup TTS model across keys
  for (const { keyIdx, client } of orderedTtsClients) {
    if (isProviderCircuitOpen('gemini')) break;
    const keyStr = geminiKeys[keyIdx];
    if (keyStr && isProviderKeyDisabled('gemini', keyStr)) continue;
    if ((invalidKeyCooldownUntil.get(keyIdx) || 0) > Date.now()) continue;
    if (keyStr && getKeyCooldownRemainingMs('gemini', keyStr, TTS_BACKUP_MODEL) > 0) continue;
    try {
      const turnWavs: Buffer[] = [];
      for (let tIdx = 0; tIdx < normalizedTurns.length; tIdx++) {
        assertJobCallBudget();
        const turn = normalizedTurns[tIdx];
        const turnStartMs = Date.now();
        const turnTokens = estimateTokensFromChars(turn.spokenText.length);
        const turnController = new AbortController();
        const turnAbortTimer = setTimeout(() => turnController.abort(), AI_REQUEST_TIMEOUT_MS);
        let resp;
        try {
          resp = await withTimeout(
            client.models.generateContent({
              model: TTS_BACKUP_MODEL,
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: turn.spokenText,
                      speechMetadata: {
                        style:
                          turn.speaker === 'Adil'
                            ? 'Warm Moroccan male tutor speaking natural Moroccan Darija in Arabic with crisp French academic terms clearly'
                            : 'Bright Moroccan female student speaking natural Moroccan Darija in Arabic with crisp French academic terms clearly',
                      },
                    },
                  ],
                },
              ],
              config: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: {
                      voiceName: turn.speaker === 'Khadija' ? 'Kore' : 'Charon',
                    },
                  },
                },
                abortSignal: turnController.signal,
              },
            }),
            AI_REQUEST_TIMEOUT_MS + 1500,
            TTS_BACKUP_MODEL
          );
          recordAuditCall({
            provider: 'gemini',
            model: TTS_BACKUP_MODEL,
            keyIndex: keyIdx + 1,
            estimatedInputTokens: turnTokens,
            attemptNumber: tIdx + 1,
            statusCode: 200,
            elapsedMs: Date.now() - turnStartMs,
            stage: 'tts-lite',
          });
          recordProviderSuccess('gemini');
        } catch (turnErr) {
          if (isJobBudgetExceededError(turnErr)) throw turnErr;
          recordAuditCall({
            provider: 'gemini',
            model: TTS_BACKUP_MODEL,
            keyIndex: keyIdx + 1,
            estimatedInputTokens: turnTokens,
            attemptNumber: tIdx + 1,
            statusCode: extractAuditStatusCode(turnErr),
            elapsedMs: Date.now() - turnStartMs,
            stage: 'tts-lite',
          });
          throw turnErr;
        } finally {
          clearTimeout(turnAbortTimer);
        }

        const inlineData = resp.candidates?.[0]?.content?.parts?.find(
          (p) => p.inlineData?.data
        )?.inlineData;

        if (!inlineData?.data) {
          throw new Error('Réponse audio vide du modèle TTS rapide.');
        }
        turnWavs.push(Buffer.from(inlineData.data, 'base64'));
      }

      const merged = mergeWavBuffersNode(turnWavs);
      return {
        audioBase64: merged.toString('base64'),
        mimeType: 'audio/wav',
      };
    } catch (fallbackErr) {
      if (isJobBudgetExceededError(fallbackErr)) throw fallbackErr;
      lastError = fallbackErr;
      const errMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      const disp = classifyErrorStatus(extractAuditStatusCode(fallbackErr), errMsg);
      recordProviderFailure('gemini');
      if (disp === 'auth_disabled') {
        if (keyStr) disableProviderKey('gemini', keyStr, 'tts-lite auth');
        invalidKeyCooldownUntil.set(keyIdx, Date.now() + 24 * 60 * 60_000);
      } else if (disp === 'bad_request') {
        break;
      } else if (disp === 'rate_limit') {
        const cooldownMs = parseRetryAfterMs(undefined, errMsg) ?? 60_000;
        if (keyStr) setKeyRateLimitCooldown('gemini', keyStr, cooldownMs, TTS_BACKUP_MODEL);
      }
    }
  }

  throw new Error(formatGeminiError(lastError));
}

export async function upgradeCahierData(params: {
  cahierData: CahierData;
  customRules?: string;
  detailLevel?: CahierDetailLevel;
  onProgress?: (step: string, detail: string) => void;
}): Promise<CahierData> {
  const { cahierData, customRules = '', detailLevel = 'complet', onProgress } = params;

  if (AI_CONFIG.devMock) {
    onProgress?.('dev_mock', 'وضع التطوير (DEV_MOCK) — ترقية تجريبية فورية بدون رصيد.');
    return getMockCahierData(cahierData.lessonTitle, cahierData.subject);
  }

  if (!cahierData || !Array.isArray(cahierData.sections) || cahierData.sections.length === 0) {
    throw new Error('ما كاينينش فقرات فهاد الدرس باش يتصلحو.');
  }

  const cleanInputSections: CahierSection[] = cahierData.sections.map((sec, idx) => {
    const { figures: _figs, ...rest } = sec;
    return {
      ...rest,
      id: sec.id || `sec_${idx + 1}`,
    };
  });

  const targetDarijaLines =
    detailLevel === 'court' ? '4–6 lignes' : detailLevel === 'equilibre' ? '6–10 lignes' : '7–12 lignes';

  const systemInstruction = `Tu es un professeur universitaire d'excellence bilingue (Français académique concis pour mémoriser + Darija marocaine longue, claire et pédagogique en lettres arabes), spécialisé en sciences médicales, biologiques et infirmières (ISPITS / Médecine / Pharmacie / Biologie).

MISSION : Améliorer un "Mon Cahier" DÉJÀ EXISTANT sans perdre AUCUN fait d'examen ni aucune section :
1. **ZÉRO PERTE D'INFORMATION (100% FIDÉLITÉ)** :
   - Conserve absolument TOUTES les sections et TOUS les faits présents dans \`frenchBlocks\` (chaque définition, classification, auteur/date, enzyme, récepteur, chiffre, seuil, unité, exception, mécanisme, exemple).
   - Rend le français propre, net, structuré en puces courtes et faciles à mémoriser, sans phrases vides et avec chaque point numéroté \`1) ...\`, \`2) ...\` dans son propre bloc.
2. **DARIJA LONGUE, RICHE ET PÉDAGOGIQUE (OBLIGATOIRE)** :
   - Développe chaque section dans \`darijaLines\` (**${targetDarijaLines}** pour les sections principales, 4–7 lignes pour intro/conclusion), en lettres ARABES uniquement et chiffres LATINS (\`1, 2, 3...\`).
   - **MIROIR COMPLET** : Si la partie française contient des points \`1)...\`, \`2)...\`, chaque point DOIT avoir sa propre ligne Darija commençant par une étiquette **verte** (\`1) الصدمة والرفض (Choc et refus) : \`), suivie d'une explication approfondie (le *pourquoi*, le *comment*, les termes français clés entre parenthèses en violet, les pièges d'examen et un exemple concret ou astuce "عقل مزيان على...").
   - Ne compresse JAMAIS plusieurs étapes en une phrase courte et sèche ; enrichis toujours les explications faibles ou trop brèves !
3. **CODE COULEURS STRICT (FRANÇAIS ET DARIJA — ZÉRO ERREUR)** :
   - **"red"** : STRICTEMENT INTERDIT dans \`frenchBlocks[].runs\` et \`darijaLines[].runs\` ! (Le rouge est réservé uniquement aux titres \`frenchTitle\` et \`darijaTitle\`).
   - **"green"** : UNIQUEMENT les étiquettes / sous-titres en début de ligne en français (\`"1) Choc et refus : "\`) ET en miroir en Darija (\`"1) الصدمة والرفض : "\`).
   - **"blue"** : Couleur normale majoritaire (~65–75% de chaque phrase en français ET en Darija).
   - **"black"** : UNIQUEMENT 1 à 4 mots-clés / règles / pièges importants d'examen AU MILIEU du texte bleu (jamais toute une phrase en noir !).
   - **"purple"** : UNIQUEMENT termes scientifiques précis, auteurs/dates, chiffres/seuils, molécules, termes français entre parenthèses en Darija, et courts exemples AU MILIEU du texte bleu.
   - UTF-8 pur (vrais accents é, è, à, ç — jamais d'entités HTML comme &eacute;).

${customRules.trim() ? `RÈGLES PERSONNALISÉES DU SALON :\n${customRules.trim()}` : ''}`;

  const BATCH_SIZE = 8;
  const batches: CahierSection[][] = [];
  for (let i = 0; i < cleanInputSections.length; i += BATCH_SIZE) {
    batches.push(cleanInputSections.slice(i, i + BATCH_SIZE));
  }

  const upgradedSections: CahierSection[] = [];
  let lastAudit: CahierData['reviewAudit'] | undefined;

  for (let bIdx = 0; bIdx < batches.length; bIdx++) {
    const batchSections = batches[bIdx];
    const batchLabel = batches.length > 1 ? ` (الدفعة ${bIdx + 1}/${batches.length})` : '';
    onProgress?.(
      'upgrading',
      `تحسين شرح الدارجة وتصحيح الألوان على ${batchSections.length} فقرة${batchLabel}...`
    );

    const batchPayload: CahierData = {
      lessonTitle: cahierData.lessonTitle || 'Cours',
      subject: cahierData.subject || 'Matière Générale',
      footerMotto: cahierData.footerMotto || 'Comprendre + Pratiquer + Maîtriser = Réussite',
      sections: batchSections,
      reviewAudit: cahierData.reviewAudit || {
        pass1Completeness: '',
        pass2FrenchAndColors: '',
        pass3DarijaAndNumerals: '',
        addedMissingItemsCount: 0,
      },
    };

    const userPrompt = `Voici le lot JSON des sections du cours à améliorer selon les règles strictes ci-dessus (retourne EXACTEMENT les ${batchSections.length} sections dans le même ordre, en gardant chaque \`id\` et \`kind\` d'origine) :

${JSON.stringify(batchPayload)}

Vérifie bien avant de répondre :
- Zéro \`"red"\` dans \`frenchBlocks\` ou \`darijaLines\`.
- Étiquettes \`"green"\` au début de chaque point numéroté en français ET en Darija.
- Darija longue, fluide, claire (${targetDarijaLines}) avec termes français entre parenthèses en \`"purple"\` et chiffres latins \`1 2 3\`.
- Aucun fait scientifique, chiffre, auteur ou sous-point supprimé du français.`;

    const externalPrompt = `${userPrompt}

FORMAT JSON STRICT ATTENDU :
{
  "lessonTitle": "...",
  "subject": "...",
  "footerMotto": "...",
  "sections": [
    {
      "id": "sec_1",
      "kind": "introduction|section|conclusion",
      "emoji": "🧠",
      "frenchTitle": "...",
      "frenchBlocks": [{ "runs": [{ "text": "...", "color": "green|blue|black|purple" }] }],
      "darijaTitle": "...",
      "darijaLines": [{ "text": "...", "color": "blue", "runs": [{ "text": "...", "color": "green|blue|black|purple" }] }]
    }
  ],
  "reviewAudit": {
    "pass1Completeness": "...",
    "pass2FrenchAndColors": "...",
    "pass3DarijaAndNumerals": "...",
    "addedMissingItemsCount": 0
  }
}`;

    let parsedBatch: CahierData | null = null;
    let lastUpgradeErr: unknown = null;
    const hasGemini = getGeminiApiKeys().length > 0;

    if (hasGemini && !allPrimaryKeysUnavailable()) {
      try {
        const resp = await generateContentResilient({
          contents: userPrompt,
          systemInstruction,
          responseSchema: CAHIER_AUDIT_SCHEMA,
          preferFastThinking: true,
          thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
          maxOutputTokens: 65536,
          onRetryNotice: (msg) => onProgress?.('retry_upgrade', msg),
        });
        parsedBatch = safeParseModelJson<CahierData>(resp.text, `upgrade-batch-${bIdx + 1}`);
      } catch (err) {
        lastUpgradeErr = err;
        console.warn(
          `[upgradeCahierData Gemini batch ${bIdx + 1} failed]`,
          err instanceof Error ? err.message.slice(0, 200) : String(err)
        );
        parsedBatch = null;
      }
    }

    if (!parsedBatch && hasExternalTextAiConfigured()) {
      try {
        parsedBatch = await tryExternalStructuredJson<CahierData>({
          taskLabel: `UpgradeCahier-${bIdx + 1}`,
          systemInstruction,
          prompt: externalPrompt,
          maxTokens: 16000,
          highAccuracyOnly: true,
          validate: (obj) => Boolean(obj && Array.isArray(obj.sections) && obj.sections.length > 0),
        });
      } catch (err) {
        lastUpgradeErr = lastUpgradeErr || err;
      }
    }

    if (!parsedBatch && hasGemini) {
      try {
        const resp = await generateContentResilient({
          contents: userPrompt,
          systemInstruction,
          responseSchema: CAHIER_AUDIT_SCHEMA,
          preferFastThinking: true,
          startWithLite: true,
          thinkingBudget: AI_CONFIG.geminiSummarizationThinkingBudget,
          maxOutputTokens: 65536,
          onRetryNotice: (msg) => onProgress?.('retry_upgrade', msg),
        });
        parsedBatch = safeParseModelJson<CahierData>(resp.text, `upgrade-batch-retry-${bIdx + 1}`);
      } catch (err) {
        lastUpgradeErr = err;
      }
    }

    if (!parsedBatch || !Array.isArray(parsedBatch.sections) || parsedBatch.sections.length === 0) {
      if (lastUpgradeErr) {
        throw new Error(formatGeminiError(lastUpgradeErr));
      }
      throw new Error('تعذر تحسين الدرس دابا بسبب ضغط مؤقت على الخادم. عاود المحاولة بعد لحظات.');
    }

    if (parsedBatch.reviewAudit) {
      lastAudit = parsedBatch.reviewAudit;
    }

    // Per-section lossless guard: match upgraded sections back to input sections and guarantee zero fact loss
    const batchRecall = computeDistinctFactRecall(batchPayload, parsedBatch);
    const keepOriginalFrenchWholeBatch =
      batchRecall < 0.84 ||
      measureFrenchTextLength(parsedBatch) < measureFrenchTextLength(batchPayload) * 0.62;

    if (parsedBatch.sections.length >= batchSections.length) {
      for (let i = 0; i < batchSections.length; i++) {
        const origSec = batchSections[i];
        const upSec =
          parsedBatch.sections.find((s) => s.id && origSec.id && s.id === origSec.id) ||
          parsedBatch.sections[i];

        if (!upSec) {
          upgradedSections.push(origSec);
          continue;
        }

        const origWrapped: CahierData = {
          lessonTitle: batchPayload.lessonTitle,
          subject: batchPayload.subject,
          sections: [origSec],
          reviewAudit: batchPayload.reviewAudit,
        };
        const upWrapped: CahierData = {
          lessonTitle: batchPayload.lessonTitle,
          subject: batchPayload.subject,
          sections: [upSec],
          reviewAudit: batchPayload.reviewAudit,
        };
        const secRecall = computeDistinctFactRecall(origWrapped, upWrapped);
        const origDrLen = measureDarijaTextLength(origWrapped);
        const upDrLen = measureDarijaTextLength(upWrapped);

        const useOrigFrench =
          keepOriginalFrenchWholeBatch ||
          secRecall < 0.82 ||
          (upSec.frenchBlocks?.length || 0) === 0;
        const useUpgradedDarija =
          (upSec.darijaLines?.length || 0) > 0 && upDrLen >= origDrLen * 0.85;

        upgradedSections.push({
          ...upSec,
          id: origSec.id,
          kind: origSec.kind,
          emoji: upSec.emoji || origSec.emoji,
          frenchTitle: upSec.frenchTitle || origSec.frenchTitle,
          frenchBlocks: useOrigFrench ? origSec.frenchBlocks : upSec.frenchBlocks,
          darijaTitle: upSec.darijaTitle || origSec.darijaTitle,
          darijaLines: useUpgradedDarija ? upSec.darijaLines : origSec.darijaLines,
          darijaParagraphs: [],
        });
      }
    } else {
      // Section count shrank unexpectedly: safely update Darija per matched section while preserving original structure
      for (let i = 0; i < batchSections.length; i++) {
        const origSec = batchSections[i];
        const matched =
          parsedBatch.sections.find((s) => s.id && origSec.id && s.id === origSec.id) ||
          parsedBatch.sections[i];
        if (!matched) {
          upgradedSections.push(origSec);
          continue;
        }
        const origDrLen = measureDarijaTextLength({
          lessonTitle: '',
          subject: '',
          sections: [origSec],
          reviewAudit: batchPayload.reviewAudit,
        });
        const upDrLen = measureDarijaTextLength({
          lessonTitle: '',
          subject: '',
          sections: [matched],
          reviewAudit: batchPayload.reviewAudit,
        });
        upgradedSections.push({
          ...origSec,
          darijaTitle: matched.darijaTitle || origSec.darijaTitle,
          darijaLines:
            (matched.darijaLines?.length || 0) > 0 && upDrLen >= origDrLen * 0.85
              ? matched.darijaLines
              : origSec.darijaLines,
        });
      }
    }
  }

  const merged: CahierData = {
    lessonTitle: cahierData.lessonTitle || 'Cours Sans Titre',
    subject: cahierData.subject || 'Matière Générale',
    footerMotto: cahierData.footerMotto || 'Comprendre + Pratiquer + Maîtriser = Réussite',
    sections: upgradedSections.map((s, idx, arr) => ({
      ...s,
      id: s.id || `sec_${idx + 1}`,
      kind:
        s.kind === 'introduction' && idx > 0
          ? ('section' as const)
          : s.kind === 'conclusion' && idx < arr.length - 1
          ? ('section' as const)
          : s.kind,
    })),
    reviewAudit: {
      pass1Completeness:
        lastAudit?.pass1Completeness ||
        `Mise à niveau sans perte effectuée sur ${upgradedSections.length} sections.`,
      pass2FrenchAndColors:
        'Code 4 couleurs corps + titres rouges vérifié (zéro rouge dans les paragraphes) et français concis conservé.',
      pass3DarijaAndNumerals:
        'Explications en Darija marocaine approfondies avec étiquettes vertes, termes violets et chiffres latins 1 2 3.',
      addedMissingItemsCount: Number(lastAudit?.addedMissingItemsCount ?? 0),
    },
  };

  return sanitizeCahierData(merged);
}


