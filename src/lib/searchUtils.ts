import type { LessonDocument, ModuleItem } from '../types/cahier';

function toAsciiDigits(text: string): string {
  return text
    .replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0));
}

function normalizeArabicText(text: string): string {
  return text
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

/**
 * Case-insensitive, French accent/ligature-insensitive, and Arabic tashkeel/hamza-insensitive normalizer.
 */
export function normalizeSearchText(raw: string): string {
  return normalizeArabicText(toAsciiDigits(raw || ''))
    .replace(/œ/gi, 'oe')
    .replace(/æ/gi, 'ae')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function splitSearchTerms(rawQuery: string): string[] {
  const norm = normalizeSearchText(rawQuery);
  if (!norm) return [];
  return norm.split(' ').filter(Boolean);
}

export function textMatchesAllTerms(rawText: string, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = normalizeSearchText(rawText);
  return terms.every((t) => haystack.includes(t));
}

export interface SearchSnippet {
  sectionTitle: string;
  text: string;
  isDarija: boolean;
}

export interface LessonSearchHit {
  lesson: LessonDocument;
  moduleId: string;
  moduleName: string;
  score: number;
  snippets: SearchSnippet[];
}

function makeSnippet(rawText: string, terms: string[]): string {
  const compact = rawText.replace(/\s+/g, ' ').trim();
  if (compact.length <= 155) return compact;

  const normCompact = normalizeSearchText(compact);
  let hitPos = -1;
  for (const term of terms) {
    const idx = normCompact.indexOf(term);
    if (idx !== -1) {
      hitPos = idx;
      break;
    }
  }

  if (hitPos <= 0) return `${compact.slice(0, 150).trim()}…`;
  const approxRatio = hitPos / Math.max(1, normCompact.length);
  const rawCenter = Math.floor(approxRatio * compact.length);
  const start = Math.max(0, rawCenter - 55);
  const end = Math.min(compact.length, start + 155);
  return `${start > 0 ? '…' : ''}${compact.slice(start, end).trim()}${end < compact.length ? '…' : ''}`;
}

export function searchModulesAndLessons(params: {
  query: string;
  modules: ModuleItem[];
  lessons: LessonDocument[];
}): {
  matchingModules: ModuleItem[];
  lessonHits: LessonSearchHit[];
} {
  const terms = splitSearchTerms(params.query);
  if (terms.length === 0) {
    return { matchingModules: [], lessonHits: [] };
  }

  const matchingModules = params.modules.filter((mod) => textMatchesAllTerms(mod.name, terms));

  const lessonHits: LessonSearchHit[] = [];
  for (const lesson of params.lessons) {
    const matchedMod = params.modules.find(
      (m) =>
        lesson.moduleId === m.id ||
        (!lesson.moduleId &&
          (lesson.subject || '').trim().toLowerCase() === m.name.trim().toLowerCase())
    );
    const moduleId = matchedMod?.id || '__other__';
    const moduleName = matchedMod?.name || lesson.subject || 'Autres cours';

    let score = 0;
    if (textMatchesAllTerms(lesson.title || '', terms)) score += 100;
    else if (textMatchesAllTerms(`${lesson.title} ${lesson.subject} ${moduleName}`, terms)) score += 60;

    const snippets: SearchSnippet[] = [];
    for (const sec of lesson.cahierData?.sections || []) {
      const frTitle = sec.frenchTitle || '';
      const arTitle = sec.darijaTitle || '';
      const frBody = (sec.frenchBlocks || [])
        .map((b) => (b.runs || []).map((r) => r.text || '').join(''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const arBody = (
        sec.darijaLines && sec.darijaLines.length > 0
          ? sec.darijaLines.map((l) =>
              l.runs && l.runs.length > 0
                ? l.runs.map((r) => r.text || '').join('')
                : l.text || ''
            )
          : sec.darijaParagraphs || []
      )
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();

      const frCombined = `${frTitle} ${frBody}`;
      const arCombined = `${arTitle} ${arBody}`;

      const frTitleHit = textMatchesAllTerms(frTitle, terms);
      const arTitleHit = textMatchesAllTerms(arTitle, terms);
      const frBodyHit = !frTitleHit && textMatchesAllTerms(frCombined, terms);
      const arBodyHit = !arTitleHit && textMatchesAllTerms(arCombined, terms);

      if (frTitleHit || arTitleHit) score += 35;
      if (frBodyHit || arBodyHit) score += 18;

      if (snippets.length < 2) {
        if (arTitleHit || arBodyHit) {
          snippets.push({
            sectionTitle: arTitle || frTitle,
            text: makeSnippet(arBody || arTitle, terms),
            isDarija: true,
          });
        } else if (frTitleHit || frBodyHit) {
          snippets.push({
            sectionTitle: frTitle || arTitle,
            text: makeSnippet(frBody || frTitle, terms),
            isDarija: false,
          });
        }
      }
    }

    // Fallback: match when terms span across multiple sections of the same lesson
    if (score === 0) {
      const fullText = [
        lesson.title,
        lesson.subject,
        moduleName,
        ...(lesson.cahierData?.sections || []).map((s) =>
          [
            s.frenchTitle,
            s.darijaTitle,
            ...(s.frenchBlocks || []).map((b) => (b.runs || []).map((r) => r.text || '').join('')),
            ...(s.darijaLines?.map((l) => l.text) || s.darijaParagraphs || []),
          ].join(' ')
        ),
      ].join(' ');
      if (textMatchesAllTerms(fullText, terms)) {
        score = 10;
      }
    }

    if (score > 0) {
      lessonHits.push({
        lesson,
        moduleId,
        moduleName,
        score,
        snippets,
      });
    }
  }

  lessonHits.sort((a, b) => b.score - a.score);
  return { matchingModules, lessonHits };
}
