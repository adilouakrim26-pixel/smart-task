import type { LessonDocument } from '../types/cahier';

export type LessonSortMode = 'auto' | 'recent' | 'alpha';

const SORT_STORAGE_KEY = 'mon-cahier-lesson-sort';

export function getStoredLessonSortMode(): LessonSortMode {
  if (typeof window === 'undefined') return 'auto';
  try {
    const raw = window.localStorage.getItem(SORT_STORAGE_KEY);
    if (raw === 'auto' || raw === 'recent' || raw === 'alpha') {
      return raw;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return 'auto';
}

export function saveLessonSortMode(mode: LessonSortMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SORT_STORAGE_KEY, mode);
  } catch {
    // Ignore storage write errors
  }
}

export function getLessonTimestampSeconds(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000);
  }
  if (typeof val === 'object') {
    const v = val as { seconds?: number; _seconds?: number; toMillis?: () => number };
    if (typeof v.seconds === 'number') return v.seconds;
    if (typeof v._seconds === 'number') return v._seconds;
    if (typeof v.toMillis === 'function') return Math.floor(v.toMillis() / 1000);
  }
  return 0;
}

/** Convert Eastern Arabic / Persian digits to ASCII 0-9 */
function toAsciiDigits(text: string): string {
  return text
    .replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0));
}

/** Normalize Arabic letters (remove diacritics/tatweel, unify hamza/ta-marbuta/alif-maqsura) */
function normalizeArabic(text: string): string {
  return text
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

/** Strip Latin diacritics while keeping Arabic intact */
function normalizeForParsing(raw: string): string {
  return normalizeArabic(toAsciiDigits(raw))
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[_]+/g, ' ')
    .replace(/\.(pdf|pptx|ppt|docx|doc)$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const ROMAN_MAP: Record<string, number> = {
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
  ix: 9,
  x: 10,
  xi: 11,
  xii: 12,
  xiii: 13,
  xiv: 14,
  xv: 15,
  xvi: 16,
  xvii: 17,
  xviii: 18,
  xix: 19,
  xx: 20,
  xxi: 21,
  xxii: 22,
  xxiii: 23,
  xxiv: 24,
  xxv: 25,
};

function parseRoman(token: string): number | null {
  const key = token.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ROMAN_MAP, key) ? ROMAN_MAP[key] : null;
}

const FRENCH_ORDINALS: Array<[RegExp, number]> = [
  [/\bvingt[\s-]*cinquieme\b/, 25],
  [/\bvingt[\s-]*quatrieme\b/, 24],
  [/\bvingt[\s-]*troisieme\b/, 23],
  [/\bvingt[\s-]*deuxieme\b/, 22],
  [/\bvingt[\s-]*et[\s-]*unieme\b/, 21],
  [/\bvingtieme\b/, 20],
  [/\bdix[\s-]*neuvieme\b/, 19],
  [/\bdix[\s-]*huitieme\b/, 18],
  [/\bdix[\s-]*septieme\b/, 17],
  [/\bseizieme\b/, 16],
  [/\bquinzieme\b/, 15],
  [/\bquatorzieme\b/, 14],
  [/\btreizieme\b/, 13],
  [/\bdouzieme\b/, 12],
  [/\bonzieme\b/, 11],
  [/\bdixieme\b/, 10],
  [/\bneuvieme\b/, 9],
  [/\bhuitieme\b/, 8],
  [/\bseptieme\b/, 7],
  [/\bsixieme\b/, 6],
  [/\bcinquieme\b/, 5],
  [/\bquatrieme\b/, 4],
  [/\btroisieme\b/, 3],
  [/\b(deuxieme|seconde?)\b/, 2],
  [/\bpremiere?\b/, 1],
];

// Already normalized via normalizeArabic (أ/إ/آ -> ا, ة -> ه, ى -> ي)
const ARABIC_ORDINALS: Array<[string, number]> = [
  ['العشرون', 20],
  ['العشرين', 20],
  ['التاسع عشر', 19],
  ['التاسعه عشره', 19],
  ['التاسعه عشر', 19],
  ['الثامن عشر', 18],
  ['الثامنه عشره', 18],
  ['الثامنه عشر', 18],
  ['السابع عشر', 17],
  ['السابعه عشره', 17],
  ['السابعه عشر', 17],
  ['السادس عشر', 16],
  ['السادسه عشره', 16],
  ['السادسه عشر', 16],
  ['الخامس عشر', 15],
  ['الخامسه عشره', 15],
  ['الخامسه عشر', 15],
  ['الرابع عشر', 14],
  ['الرابعه عشره', 14],
  ['الرابعه عشر', 14],
  ['الثالث عشر', 13],
  ['الثالثه عشره', 13],
  ['الثالثه عشر', 13],
  ['الثاني عشر', 12],
  ['الثانيه عشره', 12],
  ['الثانيه عشر', 12],
  ['الحادي عشر', 11],
  ['الحاديه عشره', 11],
  ['الحاديه عشر', 11],
  ['العاشره', 10],
  ['العاشر', 10],
  ['عاشره', 10],
  ['عاشر', 10],
  ['التاسعه', 9],
  ['التاسع', 9],
  ['تاسعه', 9],
  ['تاسع', 9],
  ['الثامنه', 8],
  ['الثامن', 8],
  ['التامنه', 8],
  ['التامن', 8],
  ['ثامنه', 8],
  ['ثامن', 8],
  ['تامنه', 8],
  ['تامن', 8],
  ['السابعه', 7],
  ['السابع', 7],
  ['سابعه', 7],
  ['سابع', 7],
  ['السادسه', 6],
  ['السادس', 6],
  ['سادسه', 6],
  ['سادس', 6],
  ['الخامسه', 5],
  ['الخامس', 5],
  ['خامسه', 5],
  ['خامس', 5],
  ['الرابعه', 4],
  ['الرابع', 4],
  ['رابعه', 4],
  ['رابع', 4],
  ['الثالثه', 3],
  ['الثالث', 3],
  ['التالته', 3],
  ['التالت', 3],
  ['ثالثه', 3],
  ['ثالث', 3],
  ['تالته', 3],
  ['تالت', 3],
  ['الثانيه', 2],
  ['الثاني', 2],
  ['التانيه', 2],
  ['التاني', 2],
  ['ثانيه', 2],
  ['ثاني', 2],
  ['تانيه', 2],
  ['تاني', 2],
  ['الاولي', 1],
  ['الاول', 1],
  ['اللوله', 1],
  ['اللول', 1],
  ['اولي', 1],
  ['اول', 1],
  ['لوله', 1],
  ['لوول', 1],
  ['لول', 1],
];

const ARABIC_SESSION_KEYWORDS_REGEX =
  '(?:الحصه|حصه|الدرس|درس|المحاضره|محاضره|الفصل|فصل|المحور|محور|الحلقه|حلقه|المبحث|مبحث|السلسله|سلسله|التمرين|تمرين)';

const ARABIC_CONTAINER_KEYWORDS_REGEX = '(?:الوحده|وحده|الجزء|جزء|رقم)';

const ARABIC_SUB_KEYWORDS_REGEX = '(?:الجزء|جزء|القسم|قسم|الفقره|فقره|الشطر|شطر)';

const LATIN_SESSION_KEYWORDS_REGEX =
  '(?:seances?|cours|chapitres?|chap\\.?|ch\\.?|lecons?|sequences?|axes?|dossiers?|fiches?|series?|exercices?|ex\\.?|hissas?|7issas?|l7issas?|lhissas?|dars|ldars|dourous|tp|td|cm|ep)';

const LATIN_CONTAINER_KEYWORDS_REGEX =
  '(?:unites?|themes?|modules?|mod\\.?|tomes?|vol\\.?|numero|num\\.?|n°|no\\.?)';

const LATIN_SUB_KEYWORDS_REGEX = '(?:parties?|part\\.?|pt\\.?|p\\.|sous[\\s-]*partie|joz2|joz|juz|volet|section|sec\\.?)';

/** Remove noise numbers (years, program codes like IPS1, measurements, vitamins, etc.) */
function stripNoiseNumbers(text: string): string {
  return text
    .replace(/\b(?:ips|ispits|ifcs|bac\+?|promo|semestre|annee|an)\s*\d+\b/gi, ' ')
    .replace(/\b(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])\b/g, ' ')
    .replace(/\b(?:0?[1-9]|[12]\d|3[01])[-/.](?:0?[1-9]|1[0-2])[-/.](?:19|20)\d{2}\b/g, ' ')
    .replace(/\b(?:19|20)\d{2}\s*[-/]\s*(?:19|20)?\d{2}\b/g, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/\bcovid[\s-]*19\b/gi, ' ')
    .replace(/\bvitamine?\s*[a-z]\d*\b/gi, ' ')
    .replace(/\bomega[\s-]*\d+\b/gi, ' ')
    .replace(/\b(?:a[3-5])\b/gi, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:%|mg|mcg|ug|ml|dl|cl|kg|cm|mm|um|g|l|h|min|sec|pages?|p\.|slides?|diapos?|questions?|qcm|pts?|points?|ans?|mois|jours?|semaines?)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDateTimestamp(text: string): number | null {
  // YYYY-MM-DD or YYYY/MM/DD
  const iso = text.match(/\b((?:19|20)\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/);
  if (iso) {
    return Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  }
  // DD-MM-YYYY or DD/MM/YYYY
  const dmy = text.match(/\b(0?[1-9]|[12]\d|3[01])[-/.](0?[1-9]|1[0-2])[-/.]((?:19|20)\d{2})\b/);
  if (dmy) {
    return Date.UTC(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
  }
  return null;
}

function detectTypeWeight(text: string): number {
  if (/\b(corrig[e]|correction|solutions?)\b/.test(text) || text.includes('تصحيح')) return 3;
  if (/\b(tp|travaux\s+pratiques)\b/.test(text)) return 2;
  if (/\b(td|travaux\s+diriges|exercices?|serie)\b/.test(text) || text.includes('تمرين') || text.includes('تمارين')) {
    return 1;
  }
  return 0;
}

function detectContinuationWeight(text: string): { subOverride: number | null; cont: number } {
  if (/\bter\b/.test(text)) return { subOverride: null, cont: 2 };
  if (/\bbis\b/.test(text)) return { subOverride: null, cont: 1 };
  if (
    /\b(suite|fin|continuation|complement)\b/.test(text) ||
    text.includes('تتمه') ||
    text.includes('تكمله') ||
    text.includes('تابع')
  ) {
    return { subOverride: 100, cont: 1 };
  }
  return { subOverride: null, cont: 0 };
}

function letterSuffixToSub(suffix: string | undefined): number {
  if (!suffix) return 0;
  const ch = suffix.toLowerCase().charCodeAt(0);
  if (ch >= 97 && ch <= 122) return ch - 96; // a=1, b=2...
  return 0;
}

function extractSubPart(text: string): number {
  // Latin sub-part: Partie 2, Part 1, Pt 3, Volet II
  const latNum = text.match(new RegExp(`\\b${LATIN_SUB_KEYWORDS_REGEX}\\s*[:\\-#°.]?\\s*(\\d{1,3})\\b`, 'i'));
  if (latNum) return Number(latNum[1]);

  const latRom = text.match(
    new RegExp(`\\b${LATIN_SUB_KEYWORDS_REGEX}\\s*[:\\-.]?\\s*(xxv|xxiv|xxiii|xxii|xxi|xx|xix|xviii|xvii|xvi|xv|xiv|xiii|xii|xi|x|ix|viii|vii|vi|v|iv|iii|ii|i)\\b`, 'i')
  );
  if (latRom) {
    const val = parseRoman(latRom[1]);
    if (val !== null) return val;
  }

  // Arabic sub-part: الجزء 2 / الجزء الثاني
  const arNum = text.match(new RegExp(`${ARABIC_SUB_KEYWORDS_REGEX}\\s*[:\\-#.]?\\s*(\\d{1,3})`));
  if (arNum) return Number(arNum[1]);

  const arOrdHost = text.match(new RegExp(`${ARABIC_SUB_KEYWORDS_REGEX}\\s+([^\\d\\-:|/]{2,24})`));
  if (arOrdHost) {
    const tail = arOrdHost[1].trim();
    for (const [word, num] of ARABIC_ORDINALS) {
      if (tail.startsWith(word)) return num;
    }
  }

  // French ordinal before "partie": 2eme partie, deuxieme partie
  const frOrdNum = text.match(/\b(\d{1,2})\s*(?:er|ere|eme|e)\s+(?:partie|volet|section)\b/i);
  if (frOrdNum) return Number(frOrdNum[1]);

  for (const [rx, num] of FRENCH_ORDINALS) {
    if (new RegExp(`${rx.source}\\s+(?:partie|volet|section)\\b`, 'i').test(text)) {
      return num;
    }
  }

  return 0;
}

interface ExtractedNumber {
  primary: number;
  secondary: number;
  tertiary: number;
  confidence: 'explicit' | 'leading' | 'trailing' | 'short';
}

function extractSequenceFromText(raw: string, sharedTokens: Set<string>): ExtractedNumber | null {
  if (!raw || !raw.trim()) return null;
  let norm = normalizeForParsing(raw);
  if (!norm) return null;

  // Strip tokens shared across ALL lessons in the same module (e.g. "m4", "s1")
  if (sharedTokens.size > 0) {
    for (const tok of sharedTokens) {
      const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      norm = norm.replace(new RegExp(`(^|[\\s\\-_/|:(])${escaped}(?=$|[\\s\\-_/|:).])`, 'g'), ' ');
    }
    norm = norm.replace(/\s+/g, ' ').trim();
  }

  const cleaned = stripNoiseNumbers(norm);
  const subFromLabel = extractSubPart(cleaned);

  const matchArabicByKeywords = (kwRegex: string): ExtractedNumber | null => {
    const arNumMatch = cleaned.match(
      new RegExp(`${kwRegex}\\s*[:\\-#°.]?\\s*(\\d{1,3})(?:\\s*[.,/-]\\s*(\\d{1,3}))?`)
    );
    if (arNumMatch) {
      const primary = Number(arNumMatch[1]);
      if (primary >= 0 && primary <= 300) {
        const secondary = arNumMatch[2] ? Number(arNumMatch[2]) : subFromLabel;
        return { primary, secondary, tertiary: 0, confidence: 'explicit' };
      }
    }

    const arKeywordRegex = new RegExp(`${kwRegex}\\s+([^\\d\\-:|/]{2,26})`, 'g');
    let arMatch: RegExpExecArray | null;
    while ((arMatch = arKeywordRegex.exec(cleaned)) !== null) {
      const tail = arMatch[1].trim();
      for (const [word, num] of ARABIC_ORDINALS) {
        if (tail.startsWith(word)) {
          return { primary: num, secondary: subFromLabel, tertiary: 0, confidence: 'explicit' };
        }
      }
    }
    return null;
  };

  const matchLatinByKeywords = (kwRegex: string): ExtractedNumber | null => {
    const latNumMatch = cleaned.match(
      new RegExp(
        `(?:^|[\\s\\-(/\\[])${kwRegex}\\s*[:\\-#°.]?\\s*(\\d{1,3})(?:\\s*[.]\\s*(\\d{1,3}))?([a-d])?(?=$|[\\s\\-_:.,/)\\]])`,
        'i'
      )
    );
    if (latNumMatch) {
      const primary = Number(latNumMatch[1]);
      if (primary >= 0 && primary <= 300) {
        const subDot = latNumMatch[2] ? Number(latNumMatch[2]) : 0;
        const subLetter = letterSuffixToSub(latNumMatch[3]);
        const secondary = subDot || subFromLabel || subLetter;
        const tertiary = subDot && subFromLabel ? subFromLabel : subDot && subLetter ? subLetter : 0;
        return { primary, secondary, tertiary, confidence: 'explicit' };
      }
    }

    const latRomMatch = cleaned.match(
      new RegExp(
        `(?:^|[\\s\\-(/\\[])${kwRegex}\\s*[:\\-.]?\\s*(xxv|xxiv|xxiii|xxii|xxi|xx|xix|xviii|xvii|xvi|xv|xiv|xiii|xii|xi|x|ix|viii|vii|vi|v|iv|iii|ii|i)(?=$|[\\s\\-_:.,/)\\]])`,
        'i'
      )
    );
    if (latRomMatch) {
      const primary = parseRoman(latRomMatch[1]);
      if (primary !== null) {
        return { primary, secondary: subFromLabel, tertiary: 0, confidence: 'explicit' };
      }
    }
    return null;
  };

  // 1. Arabic/Darija & Latin/Arabizi lesson-level keywords FIRST (beats container prefixes like "Module 1 - Séance 3")
  const arSession = matchArabicByKeywords(ARABIC_SESSION_KEYWORDS_REGEX);
  if (arSession) return arSession;

  const latSession = matchLatinByKeywords(LATIN_SESSION_KEYWORDS_REGEX);
  if (latSession) return latSession;

  // 2. Explicit French ordinal before lesson keyword (e.g. "1ère séance", "2ème cours", "Troisième chapitre")
  const frNumOrd = cleaned.match(
    /\b(\d{1,2})\s*(?:er|ere|eme|e)\s+(?:seance|cours|chapitre|lecon|sequence|axe|dossier|fiche|unite|theme|module|partie)\b/i
  );
  if (frNumOrd) {
    return { primary: Number(frNumOrd[1]), secondary: subFromLabel, tertiary: 0, confidence: 'explicit' };
  }
  for (const [rx, num] of FRENCH_ORDINALS) {
    if (
      new RegExp(
        `${rx.source}\\s+(?:seance|cours|chapitre|lecon|sequence|axe|dossier|fiche|unite|theme|module|partie)\\b`,
        'i'
      ).test(cleaned)
    ) {
      return { primary: num, secondary: subFromLabel, tertiary: 0, confidence: 'explicit' };
    }
  }

  // 3. Container-level keywords fallback (Unité, Thème, Module, Tome, N°, الوحدة, الجزء, رقم)
  const arContainer = matchArabicByKeywords(ARABIC_CONTAINER_KEYWORDS_REGEX);
  if (arContainer) return arContainer;

  const latContainer = matchLatinByKeywords(LATIN_CONTAINER_KEYWORDS_REGEX);
  if (latContainer) return latContainer;

  // 4. Explicit standalone "Partie X" / "الجزء X" when no primary keyword exists
  if (subFromLabel > 0) {
    return { primary: subFromLabel, secondary: 0, tertiary: 0, confidence: 'explicit' };
  }

  // 7. Short prefix codes: S1, S2, C1, C2, L1, H1, ح1 (already stripped if shared across whole module)
  const shortMatch = cleaned.match(
    /(?:^|[\s\-([/])([sclph]|ح)\s*\.?\s*(\d{1,2})(?:\.(\d{1,2}))?(?=$|[\s\-_.:,)\]/])/i
  );
  if (shortMatch) {
    const primary = Number(shortMatch[2]);
    if (primary >= 1 && primary <= 60) {
      return {
        primary,
        secondary: shortMatch[3] ? Number(shortMatch[3]) : 0,
        tertiary: 0,
        confidence: 'short',
      };
    }
  }

  // 8. Leading number with separator (e.g. "1 - Intro", "02. Anatomie", "3) Soins", "1.2 Cellule", "04 Anatomie")
  const leadingMatch = cleaned.match(/^#?\s*(\d{1,3})(?:\.(\d{1,2}))?([a-d])?(?:\s*[-–—.):/]\s*|\s+)/);
  if (leadingMatch) {
    const primary = Number(leadingMatch[1]);
    if (primary >= 0 && primary <= 300) {
      const subDot = leadingMatch[2] ? Number(leadingMatch[2]) : 0;
      const subLetter = letterSuffixToSub(leadingMatch[3]);
      return { primary, secondary: subDot || subLetter, tertiary: 0, confidence: 'leading' };
    }
  }

  // 9. Exact pure number title ("1", "02", "3")
  const pureNum = cleaned.match(/^#?\s*(\d{1,3})$/);
  if (pureNum) {
    return { primary: Number(pureNum[1]), secondary: 0, tertiary: 0, confidence: 'leading' };
  }

  // 10. Leading Roman numeral with explicit separator (e.g. "I - Introduction", "II. Anatomie", "IV : Soins")
  const leadingRoman = cleaned.match(
    /^(xxv|xxiv|xxiii|xxii|xxi|xx|xix|xviii|xvii|xvi|xv|xiv|xiii|xii|xi|x|ix|viii|vii|vi|v|iv|iii|ii|i)\s*[-–—.):/]\s+/i
  );
  if (leadingRoman) {
    const primary = parseRoman(leadingRoman[1]);
    if (primary !== null) {
      return { primary, secondary: 0, tertiary: 0, confidence: 'leading' };
    }
  }

  // 11. Trailing number (e.g. "Anatomie 2", "Cardio_03", "Soins (1)", "التمريض 4")
  const trailingMatch = cleaned.match(/(?:[\s\-_(])(\d{1,3})(?:\.(\d{1,2}))?\)?$/);
  if (trailingMatch) {
    const primary = Number(trailingMatch[1]);
    if (primary >= 0 && primary <= 200) {
      return {
        primary,
        secondary: trailingMatch[2] ? Number(trailingMatch[2]) : 0,
        tertiary: 0,
        confidence: 'trailing',
      };
    }
  }

  // 12. Leading French ordinal alone ("1er ...", "2eme ...")
  const leadingFrOrd = cleaned.match(/^(\d{1,2})\s*(?:er|ere|eme|e)\b/i);
  if (leadingFrOrd) {
    return { primary: Number(leadingFrOrd[1]), secondary: 0, tertiary: 0, confidence: 'leading' };
  }

  return null;
}

/** Detect bookend / pedagogical stage for unnumbered medical & academic lessons */
function detectPedagogicalStage(raw: string): { band: number; stage: number } {
  const norm = normalizeForParsing(raw);

  // Band 0: clear course intro / syllabus / overview
  if (
    /\b(introduction|intro|avant[\s-]*propos|presentation|programme|syllabus|plan\s+du\s+cours|preambule|objectifs?\s+du\s+module)\b/.test(
      norm
    ) ||
    /(?:^|\s)(مقدمه|تقديم|تمهيد|مدخل|برنامج)(?:$|\s)/.test(norm)
  ) {
    return { band: 0, stage: 0 };
  }

  // Band 3: closing / revision / exams
  if (
    /\b(conclusion|synthese|resume\s+global|bilan\s+final)\b/.test(norm) ||
    /(?:^|\s)(خاتمه|خلاصه)(?:$|\s)/.test(norm)
  ) {
    return { band: 3, stage: 1 };
  }
  if (
    /\b(revision|revisions|fiche\s+de\s+revision|recapitulatif|recap)\b/.test(norm) ||
    /(?:^|\s)(مراجعه|ملخص\s+شامل)(?:$|\s)/.test(norm)
  ) {
    return { band: 3, stage: 2 };
  }
  if (
    /\b(examen|examens|evaluation|controle|annales?|devoir|rattrapage|qcm\s+final)\b/.test(norm) ||
    /(?:^|\s)(امتحان|امتحانات|فرض|تقييم|استدراكيه)(?:$|\s)/.test(norm)
  ) {
    return { band: 3, stage: 3 };
  }

  // Band 2: unnumbered body — gentle clinical/medical pedagogical sequence
  if (/\b(generalites?|definitions?|concepts?|terminologie|historique|bases?|notions?|principes?)\b/.test(norm) || norm.includes('عموميات') || norm.includes('تعريف') || norm.includes('مفاهيم')) {
    return { band: 2, stage: 1 };
  }
  if (/\b(anatomie|physiologie|histologie|structure|rappel|embryologie|organisation)\b/.test(norm) || norm.includes('تشريح') || norm.includes('فيزيولوجيا')) {
    return { band: 2, stage: 2 };
  }
  if (/\b(etiologie|causes?|facteurs?\s+de\s+risque|physiopathologie|mecanismes?|epidemiologie)\b/.test(norm) || norm.includes('اسباب')) {
    return { band: 2, stage: 3 };
  }
  if (/\b(semiologie|clinique|symptomes?|signes?|manifestations?|tableaux?\s+cliniques?)\b/.test(norm) || norm.includes('اعراض')) {
    return { band: 2, stage: 4 };
  }
  if (/\b(diagnostic|examens?\s+complementaires?|paraclinique|bilan|exploration|depistage)\b/.test(norm) || norm.includes('تشخيص')) {
    return { band: 2, stage: 5 };
  }
  if (/\b(evolution|complications?|pronostic|sequelles?)\b/.test(norm) || norm.includes('مضاعفات')) {
    return { band: 2, stage: 6 };
  }
  if (/\b(traitement|therapeutique|prise\s+en\s+charge|soins?\s+infirmiers?|conduite\s+a\s+tenir|cat|role\s+infirmier|pharmacologie|medicaments?)\b/.test(norm) || norm.includes('علاج') || norm.includes('رعايه')) {
    return { band: 2, stage: 7 };
  }
  if (/\b(prevention|prophylaxie|education\s+therapeutique|hygiene|vaccination|surveillance)\b/.test(norm) || norm.includes('وقايه')) {
    return { band: 2, stage: 8 };
  }

  // Neutral unnumbered lesson (stays ordered by upload date ascending)
  return { band: 2, stage: 50 };
}

/** Find short code tokens like "m4" or "s1" that appear on EVERY lesson in the set (>= 2 lessons) */
function findSharedPrefixTokens(lessons: LessonDocument[]): Set<string> {
  const shared = new Set<string>();
  if (lessons.length < 2) return shared;

  const tokenSets = lessons.map((l) => {
    const norm = normalizeForParsing(`${l.title || ''} ${l.fileName || ''}`);
    const matches = norm.match(/\b(?:[msl]\d{1,2}|mod\d{1,2}|sem\d{1,2})\b/gi) || [];
    return new Set(matches.map((m) => m.toLowerCase()));
  });

  const first = tokenSets[0];
  for (const tok of first) {
    if (tokenSets.every((set) => set.has(tok))) {
      shared.add(tok);
    }
  }
  return shared;
}

export interface SmartLessonKey {
  band: number; // 0 = intro, 1 = numbered/dated, 2 = unnumbered body, 3 = conclusion/revision/exam
  isDate: number; // 0 = sequence number, 1 = calendar date
  primary: number;
  secondary: number;
  tertiary: number;
  continuation: number;
  typeWeight: number;
  stage: number;
  createdAt: number;
  hasExplicitSequence: boolean;
  displayBadge: string | null;
  titleNorm: string;
}

function buildSmartKey(lesson: LessonDocument, sharedTokens: Set<string>): SmartLessonKey {
  const title = lesson.title || '';
  const fileName = lesson.fileName || '';
  const cahierTitle = lesson.cahierData?.lessonTitle || '';
  const firstSection = lesson.cahierData?.sections?.[0]?.frenchTitle || '';

  const fullTextNorm = normalizeForParsing(`${title} ${fileName}`);
  const typeWeight = detectTypeWeight(fullTextNorm);
  const { subOverride, cont } = detectContinuationWeight(fullTextNorm);
  const createdAt = getLessonTimestampSeconds(lesson.createdAt);

  // Try title first, then fileName, then inner cahierTitle, then firstSection (explicit only)
  let seq = extractSequenceFromText(title, sharedTokens);
  if (!seq && fileName) {
    seq = extractSequenceFromText(fileName, sharedTokens);
  }
  if (!seq && cahierTitle && cahierTitle !== title) {
    seq = extractSequenceFromText(cahierTitle, sharedTokens);
  }
  if (!seq && firstSection) {
    const secSeq = extractSequenceFromText(firstSection, sharedTokens);
    if (secSeq && secSeq.confidence === 'explicit') {
      seq = secSeq;
    }
  }

  if (seq) {
    const secondary = subOverride !== null && seq.secondary === 0 ? subOverride : seq.secondary;
    const badge =
      seq.secondary > 0 && seq.secondary < 100
        ? `${seq.primary}.${seq.secondary}`
        : String(seq.primary);
    return {
      band: 1,
      isDate: 0,
      primary: seq.primary,
      secondary,
      tertiary: seq.tertiary,
      continuation: cont,
      typeWeight,
      stage: 0,
      createdAt,
      hasExplicitSequence: true,
      displayBadge: badge,
      titleNorm: normalizeForParsing(title),
    };
  }

  // Fallback to explicit calendar date in title or filename
  const dateTs =
    parseDateTimestamp(toAsciiDigits(title)) ?? parseDateTimestamp(toAsciiDigits(fileName));
  if (dateTs !== null) {
    return {
      band: 1,
      isDate: 1,
      primary: dateTs,
      secondary: 0,
      tertiary: 0,
      continuation: cont,
      typeWeight,
      stage: 0,
      createdAt,
      hasExplicitSequence: true,
      displayBadge: null,
      titleNorm: normalizeForParsing(title),
    };
  }

  const ped = detectPedagogicalStage(title || fileName);
  return {
    band: ped.band,
    isDate: 0,
    primary: 0,
    secondary: 0,
    tertiary: 0,
    continuation: cont,
    typeWeight,
    stage: ped.stage,
    createdAt,
    hasExplicitSequence: false,
    displayBadge: null,
    titleNorm: normalizeForParsing(title),
  };
}

function compareSmartKeys(a: SmartLessonKey, b: SmartLessonKey): number {
  if (a.band !== b.band) return a.band - b.band;
  if (a.band === 1) {
    if (a.isDate !== b.isDate) return a.isDate - b.isDate;
    if (a.primary !== b.primary) return a.primary - b.primary;
    if (a.typeWeight !== b.typeWeight) return a.typeWeight - b.typeWeight;
    if (a.secondary !== b.secondary) return a.secondary - b.secondary;
    if (a.tertiary !== b.tertiary) return a.tertiary - b.tertiary;
    if (a.continuation !== b.continuation) return a.continuation - b.continuation;
  } else {
    if (a.stage !== b.stage) return a.stage - b.stage;
    if (a.typeWeight !== b.typeWeight) return a.typeWeight - b.typeWeight;
    if (a.continuation !== b.continuation) return a.continuation - b.continuation;
  }
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.titleNorm.localeCompare(b.titleNorm, undefined, { numeric: true, sensitivity: 'base' });
}

export interface SmartSortResult {
  lessons: LessonDocument[];
  detectedSequenceCount: number;
  detectedPedagogicalCount: number;
}

/**
 * Intelligently sorts lessons in natural academic progression:
 *  - Understands French (Séance, Cours, Chapitre, Partie, 1ère, Deuxième, Roman I–XXV, TD/TP)
 *  - Understands Arabic & Moroccan Darija (الحصة ١/٢/٣, الأولى/الثانية, حصة لولة/تانية, تتمة)
 *  - Understands Arabizi (7issa 1, hissa 2, l7issa 3, dars 4)
 *  - Inspects title, original filename, and inner title while ignoring years/IPS1/shared prefixes
 *  - Orders unnumbered medical/nursing topics logically (Intro → Définition → Anatomie → Clinique → Diagnostic → Complications → Traitement → Prévention → Conclusion/Examen)
 */
export function sortLessonsSmartWithMeta(lessons: LessonDocument[]): SmartSortResult {
  if (lessons.length <= 1) {
    return {
      lessons: [...lessons],
      detectedSequenceCount: 0,
      detectedPedagogicalCount: 0,
    };
  }

  const sharedTokens = findSharedPrefixTokens(lessons);
  const keyed = lessons.map((lesson) => ({
    lesson,
    key: buildSmartKey(lesson, sharedTokens),
  }));

  let detectedSequenceCount = 0;
  let detectedPedagogicalCount = 0;
  for (const item of keyed) {
    if (item.key.hasExplicitSequence) detectedSequenceCount += 1;
    else if (item.key.band === 0 || item.key.band === 3 || item.key.stage !== 50) {
      detectedPedagogicalCount += 1;
    }
  }

  keyed.sort((a, b) => compareSmartKeys(a.key, b.key));
  return {
    lessons: keyed.map((k) => k.lesson),
    detectedSequenceCount,
    detectedPedagogicalCount,
  };
}

export function sortLessonsSmart(lessons: LessonDocument[]): LessonDocument[] {
  return sortLessonsSmartWithMeta(lessons).lessons;
}

export function sortLessonsByMode(
  lessons: LessonDocument[],
  mode: LessonSortMode
): SmartSortResult {
  if (mode === 'recent') {
    const sorted = [...lessons].sort(
      (a, b) => getLessonTimestampSeconds(b.createdAt) - getLessonTimestampSeconds(a.createdAt)
    );
    return { lessons: sorted, detectedSequenceCount: 0, detectedPedagogicalCount: 0 };
  }
  if (mode === 'alpha') {
    const sorted = [...lessons].sort((a, b) =>
      toAsciiDigits(a.title || '').localeCompare(toAsciiDigits(b.title || ''), undefined, {
        numeric: true,
        sensitivity: 'base',
      })
    );
    return { lessons: sorted, detectedSequenceCount: 0, detectedPedagogicalCount: 0 };
  }
  return sortLessonsSmartWithMeta(lessons);
}

/** Sort lessons across multiple modules (grouped by module subject, smartly ordered inside each group) */
export function sortLessonsGroupedSmart(lessons: LessonDocument[]): LessonDocument[] {
  if (lessons.length <= 1) return [...lessons];
  const groups = new Map<string, LessonDocument[]>();
  for (const lesson of lessons) {
    const key = (lesson.moduleId || lesson.subject || '__other__').trim().toLowerCase();
    const arr = groups.get(key);
    if (arr) arr.push(lesson);
    else groups.set(key, [lesson]);
  }
  const result: LessonDocument[] = [];
  for (const group of groups.values()) {
    result.push(...sortLessonsSmart(group));
  }
  return result;
}

export interface MixedModuleCourseEntry {
  kind: 'lesson' | 'zip';
  id: string;
  sortItem: LessonDocument;
}

export function zipToSortLessonProxy(zip: {
  id: string;
  titre: string;
  matiere: string;
  moduleId?: string;
  lessonFileName: string;
  importedAt: number;
}): LessonDocument {
  return {
    id: zip.id,
    roomId: '',
    createdBy: '',
    creatorName: '',
    title: zip.titre,
    subject: zip.matiere,
    moduleId: zip.moduleId,
    fileName: zip.lessonFileName,
    fileType: 'pdf',
    sourceStats: { pagesOrSlides: 0, extractedImages: 0, reviewPasses: 0 },
    cahierData: {
      lessonTitle: zip.titre,
      subject: zip.matiere,
      footerMotto: '',
      sections: [],
      reviewAudit: {
        pass1Completeness: '',
        pass2FrenchAndColors: '',
        pass3DarijaAndNumerals: '',
        addedMissingItemsCount: 0,
      },
    },
    createdAt: Math.floor((zip.importedAt || Date.now()) / 1000),
  };
}

export function sortZipLessonsSmart<
  T extends {
    id: string;
    titre: string;
    matiere: string;
    moduleId?: string;
    lessonFileName: string;
    importedAt: number;
  },
>(zips: T[]): T[] {
  if (zips.length <= 1) return [...zips];
  const byId = new Map<string, T>();
  const proxies: LessonDocument[] = zips.map((z) => {
    byId.set(`__zip__${z.id}`, z);
    return { ...zipToSortLessonProxy(z), id: `__zip__${z.id}` };
  });
  const sorted = sortLessonsSmart(proxies);
  return sorted.map((p) => byId.get(p.id)!).filter(Boolean);
}
