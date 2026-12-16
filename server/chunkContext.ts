import type { CahierData } from '../src/types/cahier.ts';
import { estimateTokensFromChars } from './aiAudit.ts';
import { AI_CONFIG } from './aiConfig.ts';

export interface ChunkContextCard {
  courseTitle: string;
  lastHeading: string;
  coveredTitles: string[]; // last 15 max
  glossaryTerms: string[]; // up to 10 max
}

export function createInitialContextCard(initialTitle: string): ChunkContextCard {
  return {
    courseTitle: (initialTitle || '').trim().slice(0, 90),
    lastHeading: '',
    coveredTitles: [],
    glossaryTerms: [],
  };
}

function extractGlossaryCandidatesFromData(data: Partial<CahierData>): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const sec of data.sections || []) {
    for (const blk of sec.frenchBlocks || []) {
      for (const run of blk.runs || []) {
        if (run.color !== 'purple') continue;
        const clean = String(run.text || '')
          .replace(/[()[\]{}.,;:!?]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (clean.length < 3 || clean.length > 36) continue;
        // Prefer actual technical terms over plain standalone numbers
        if (/^\d+(?:[.,/]\d+)?$/.test(clean)) continue;
        const key = clean.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push(clean);
        }
      }
    }
  }
  return candidates;
}

export function updateContextCard(
  prev: ChunkContextCard,
  chunkData: Partial<CahierData>
): ChunkContextCard {
  const courseTitle =
    chunkData.lessonTitle?.trim() && !prev.courseTitle
      ? chunkData.lessonTitle.trim().slice(0, 90)
      : prev.courseTitle || chunkData.lessonTitle?.trim().slice(0, 90) || '';

  const coveredSet = new Set(prev.coveredTitles.map((t) => t.toLowerCase()));
  const nextCovered = [...prev.coveredTitles];
  let lastHeading = prev.lastHeading;

  for (const sec of chunkData.sections || []) {
    const title = String(sec.frenchTitle || '').trim().slice(0, 64);
    if (!title) continue;
    lastHeading = title;
    const key = title.toLowerCase();
    if (!coveredSet.has(key)) {
      coveredSet.add(key);
      nextCovered.push(title);
    }
  }

  const trimmedCovered = nextCovered.slice(-15);

  const termSet = new Set(prev.glossaryTerms.map((t) => t.toLowerCase()));
  const nextTerms = [...prev.glossaryTerms];
  for (const term of extractGlossaryCandidatesFromData(chunkData)) {
    if (nextTerms.length >= 10) break;
    const key = term.toLowerCase();
    if (!termSet.has(key)) {
      termSet.add(key);
      nextTerms.push(term);
    }
  }

  return {
    courseTitle,
    lastHeading,
    coveredTitles: trimmedCovered,
    glossaryTerms: nextTerms.slice(0, 10),
  };
}

/**
 * Formats the carryover context card strictly under ~150 tokens (<= 480 chars).
 * Never carries previous raw text or full prior sections.
 */
export function formatContextCardForPrompt(card: ChunkContextCard): string {
  if (
    !card.lastHeading &&
    card.coveredTitles.length === 0 &&
    card.glossaryTerms.length === 0
  ) {
    return '';
  }

  const maxChars = Math.max(180, Math.floor(AI_CONFIG.contextCardMaxTokens * 3.2));
  const lines: string[] = ['CARTE CONTEXTE (NE PAS RÉPÉTER) :'];
  if (card.courseTitle) {
    lines.push(`Cours: ${card.courseTitle}`);
  }
  if (card.lastHeading) {
    lines.push(`Dernier titre: ${card.lastHeading}`);
  }

  let base = lines.join('\n');
  if (card.coveredTitles.length > 0 && base.length < maxChars - 30) {
    const items: string[] = [];
    for (const t of card.coveredTitles.slice(-15)) {
      const candidate = `Déjà traités: ${[...items, t].join(' | ')}`;
      if (base.length + 1 + candidate.length > maxChars - 45) break;
      items.push(t);
    }
    if (items.length > 0) {
      base += `\nDéjà traités: ${items.join(' | ')}`;
    }
  }

  if (card.glossaryTerms.length > 0 && base.length < maxChars - 25) {
    const terms: string[] = [];
    for (const g of card.glossaryTerms.slice(0, 10)) {
      const candidate = `Glossaire: ${[...terms, g].join(', ')}`;
      if (base.length + 1 + candidate.length > maxChars) break;
      terms.push(g);
    }
    if (terms.length > 0) {
      base += `\nGlossaire: ${terms.join(', ')}`;
    }
  }

  return base.slice(0, maxChars);
}

export interface TextBoundaryBatch {
  batchIndex: number;
  startPage: number;
  endPage: number;
  pageCount: number;
  text: string;
  estimatedTokens: number;
}

/**
 * Splits ONLY an oversized single page/slide by paragraph boundaries (never mid-sentence unless
 * a single unbroken block exceeds maxChars). Normal pages are never split mid-page.
 */
export function splitOversizedPageByParagraph(
  pageNumber: number,
  unitPrefix: 'Page' | 'Slide',
  rawText: string,
  maxChars: number
): string[] {
  const clean = (rawText || '').trim();
  const fullFormatted = `--- ${unitPrefix} ${pageNumber} ---\n${clean}\n\n`;
  if (fullFormatted.length <= maxChars) {
    return [fullFormatted];
  }

  const headerReserve = 48;
  const bodyLimit = Math.max(400, maxChars - headerReserve);
  const paragraphs = clean
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const pieces: string[] = [];
  let cur = '';

  const flushCur = () => {
    if (cur.trim()) {
      pieces.push(cur.trim());
      cur = '';
    }
  };

  for (const para of paragraphs) {
    if (para.length > bodyLimit) {
      // Single giant paragraph -> split at single newlines first, then safe whitespace
      const subLines = para.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const line of subLines) {
        if (line.length > bodyLimit) {
          flushCur();
          for (let offset = 0; offset < line.length; offset += bodyLimit) {
            let cut = Math.min(line.length, offset + bodyLimit);
            if (cut < line.length) {
              const lastSpace = line.lastIndexOf(' ', cut);
              if (lastSpace > offset + Math.floor(bodyLimit * 0.6)) {
                cut = lastSpace;
              }
            }
            pieces.push(line.slice(offset, cut).trim());
          }
          continue;
        }
        if (cur && cur.length + line.length + 1 > bodyLimit) {
          flushCur();
        }
        cur = cur ? `${cur}\n${line}` : line;
      }
      continue;
    }

    if (cur && cur.length + para.length + 2 > bodyLimit) {
      flushCur();
    }
    cur = cur ? `${cur}\n\n${para}` : para;
  }
  flushCur();

  if (pieces.length <= 1) {
    return [fullFormatted];
  }

  return pieces.map(
    (part, idx) =>
      `--- ${unitPrefix} ${pageNumber} (partie ${idx + 1}/${pieces.length}) ---\n${part}\n\n`
  );
}

function buildBoundaryChunks(params: {
  entries: Array<{ unitNumber: number; text: string }>;
  unitPrefix: 'Page' | 'Slide';
  maxUnitsPerChunk: number;
  maxCharsPerChunk: number;
}): TextBoundaryBatch[] {
  const { entries, unitPrefix, maxUnitsPerChunk, maxCharsPerChunk } = params;
  if (entries.length === 0) return [];

  const batches: TextBoundaryBatch[] = [];
  let currentPieces: string[] = [];
  let currentUnits = 0;
  let currentStart = entries[0].unitNumber;
  let currentEnd = entries[0].unitNumber;
  let currentChars = 0;

  const flush = () => {
    if (currentPieces.length === 0) return;
    const text = currentPieces.join('');
    batches.push({
      batchIndex: batches.length,
      startPage: currentStart,
      endPage: currentEnd,
      pageCount: Math.max(1, currentUnits),
      text,
      estimatedTokens: estimateTokensFromChars(text.length),
    });
    currentPieces = [];
    currentUnits = 0;
    currentChars = 0;
  };

  for (const entry of entries) {
    const unitParts = splitOversizedPageByParagraph(
      entry.unitNumber,
      unitPrefix,
      entry.text,
      maxCharsPerChunk
    );

    if (unitParts.length > 1) {
      // Oversized single page split by paragraph -> each paragraph group gets its own safe chunk
      flush();
      for (const part of unitParts) {
        batches.push({
          batchIndex: batches.length,
          startPage: entry.unitNumber,
          endPage: entry.unitNumber,
          pageCount: 1,
          text: part,
          estimatedTokens: estimateTokensFromChars(part.length),
        });
      }
      continue;
    }

    const formatted = unitParts[0];
    const wouldOverflow =
      currentPieces.length > 0 &&
      (currentUnits >= maxUnitsPerChunk ||
        currentChars + formatted.length > maxCharsPerChunk);

    if (wouldOverflow) {
      flush();
    }

    if (currentPieces.length === 0) {
      currentStart = entry.unitNumber;
    }
    currentPieces.push(formatted);
    currentUnits += 1;
    currentEnd = entry.unitNumber;
    currentChars += formatted.length;
  }

  flush();
  return batches;
}

/**
 * Gemini chunking: 8–10 pages per chunk (configurable via GEMINI_CHUNK_PAGES / GEMINI_CHUNK_MAX_PAGES).
 * Balanced automatically so a 14-page PDF splits into 2 chunks (~7+7) and a 34-page PDF splits into 4 chunks (~9 pages each).
 */
export function buildGeminiPdfBatches(pages: string[]): TextBoundaryBatch[] {
  const entries = pages.map((text, idx) => ({ unitNumber: idx + 1, text: text || '' }));
  if (entries.length === 0) return [];

  const target = Math.max(4, AI_CONFIG.geminiChunkTargetPages);
  const hardMax = Math.max(target, AI_CONFIG.geminiChunkMaxPages);
  const chunkCount = Math.max(1, Math.ceil(entries.length / target));
  const balancedCap = Math.min(hardMax, Math.ceil(entries.length / chunkCount));

  return buildBoundaryChunks({
    entries,
    unitPrefix: 'Page',
    maxUnitsPerChunk: entries.length <= hardMax ? entries.length : balancedCap,
    maxCharsPerChunk: AI_CONFIG.geminiChunkMaxChars,
  });
}

/**
 * Fallback chunking (Groq 8k TPM): strictly keeps total prompt input under 2,800 input tokens.
 * Splits strictly on page/slide boundaries (only splitting an oversized page by paragraph).
 */
export function buildFallbackPageChunks(params: {
  entries: Array<{ unitNumber: number; text: string }>;
  unitPrefix: 'Page' | 'Slide';
  overheadTokens?: number;
}): TextBoundaryBatch[] {
  const { entries, unitPrefix, overheadTokens = 650 } = params;
  // Reserve system + few-shot + context card tokens so ENTIRE API call stays < 2,800 input tokens
  const maxContentTokens = Math.max(
    1100,
    Math.min(2650, AI_CONFIG.fallbackChunkMaxInputTokens - overheadTokens)
  );
  const maxCharsPerChunk = Math.floor(maxContentTokens * 3.1);

  return buildBoundaryChunks({
    entries,
    unitPrefix,
    maxUnitsPerChunk: 8,
    maxCharsPerChunk,
  });
}
