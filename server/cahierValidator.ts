import type { CahierData, CahierSection, InkColor } from '../src/types/cahier.ts';

/**
 * Compact, complete few-shot example of the exact expected Mon Cahier JSON output format.
 * Demonstrates:
 * - Red titles tier (frenchTitle / darijaTitle — never "red" inside runs)
 * - 4 body ink colors ("green" sub-labels, ~70% "blue" prose, short "black" exam rules, "purple" terms/numbers/examples)
 * - Mirrored Moroccan Darija in Arabic script with Latin digits (1, 2, 3)
 */
export const CAHIER_FEW_SHOT_EXAMPLE: Pick<
  CahierData,
  'lessonTitle' | 'subject' | 'footerMotto' | 'sections'
> = {
  lessonTitle: 'Régulation de la pression artérielle',
  subject: 'Physiologie Cardiovasculaire',
  footerMotto: 'Chercher + Trier + Organiser = Réussite',
  sections: [
    {
      id: 'sec_1',
      kind: 'section',
      emoji: '❤️',
      frenchTitle: 'Définition et facteurs de la pression artérielle',
      frenchBlocks: [
        {
          runs: [
            { text: '1) Définition : ', color: 'green' },
            { text: 'La ', color: 'blue' },
            { text: 'pression artérielle (PA)', color: 'purple' },
            { text: ' est la force exercée par le sang sur la paroi des artères ; valeur normale = ', color: 'blue' },
            { text: '120/80 mmHg', color: 'purple' },
            { text: ' et ', color: 'blue' },
            { text: 'seuil HTA >= 140/90 mmHg', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
        {
          runs: [
            { text: '2) Formule clé : ', color: 'green' },
            { text: 'Elle dépend directement du ', color: 'blue' },
            { text: 'débit cardiaque (DC)', color: 'purple' },
            { text: ' et des ', color: 'blue' },
            { text: 'résistances périphériques totales (RPT)', color: 'purple' },
            { text: ' selon la relation ', color: 'blue' },
            { text: 'PA = DC x RPT', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
      ],
      darijaTitle: '1 تعريف الضغط الشرياني والعوامل المتحكمة فيه',
      darijaLines: [
        {
          text: '1) التعريف (Définition) : الضغط الشرياني (Pression artérielle) هو القوة اللي كيدفع بها الدم الجدار ديال الشرايين، القيمة العادية هي 120/80 mmHg وخاصنا نحفظو هاد القاعدة: إلا فات 140/90 mmHg كيتسمى ارتفاع الضغط (HTA).',
          color: 'blue',
          runs: [
            { text: '1) التعريف (Définition) : ', color: 'green' },
            { text: 'الضغط الشرياني ', color: 'blue' },
            { text: '(Pression artérielle)', color: 'purple' },
            { text: ' هو القوة اللي كيدفع بها الدم الجدار ديال الشرايين، القيمة العادية هي ', color: 'blue' },
            { text: '120/80 mmHg', color: 'purple' },
            { text: ' وخاصنا نعقلو على هاد القاعدة فالامتحان: ', color: 'blue' },
            { text: 'إلا فات 140/90 mmHg كيتسمى HTA', color: 'black' },
            { text: '.', color: 'blue' },
          ],
        },
        {
          text: '2) العلاقة الأساسية (Formule clé) : الضغط الشرياني كيتعلق بجوج حوايج أساسيين هما ضخ القلب (Débit cardiaque) والمقاومة ديال العروق (RPT)، يعني القاعدة هي PA = DC x RPT، وكلما تضيقو العروق كلما طلع الضغط.',
          color: 'blue',
          runs: [
            { text: '2) العلاقة الأساسية (Formule clé) : ', color: 'green' },
            { text: 'الضغط الشرياني كيتعلق بجوج حوايج أساسيين هما ضخ القلب ', color: 'blue' },
            { text: '(Débit cardiaque)', color: 'purple' },
            { text: ' والمقاومة ديال العروق ', color: 'blue' },
            { text: '(RPT)', color: 'purple' },
            { text: '، يعني القاعدة المهمة هي ', color: 'blue' },
            { text: 'PA = DC x RPT', color: 'black' },
            { text: '، مثلا فاش كيتضيقو العروق كيتزاد الضغط دغيا.', color: 'blue' },
          ],
        },
      ],
      darijaParagraphs: [],
    },
  ],
};

export function buildCahierFewShotPromptSnippet(): string {
  return `EXEMPLE COMPLET DU FORMAT JSON EXACT ATTENDU (1 section modèle — respecte strictement cette structure, les 5 couleurs et le miroir Darija) :
${JSON.stringify(CAHIER_FEW_SHOT_EXAMPLE)}`;
}

/**
 * Ultra-compact few-shot example (~320 tokens) for small-context fallback providers (Groq 8k TPM)
 * so total input tokens (system + few-shot + context card + chunk) remain strictly under 2,800 tokens.
 */
export function buildCompactCahierFewShotPromptSnippet(): string {
  const firstSec = CAHIER_FEW_SHOT_EXAMPLE.sections[0];
  const compactExample = {
    lessonTitle: CAHIER_FEW_SHOT_EXAMPLE.lessonTitle,
    subject: CAHIER_FEW_SHOT_EXAMPLE.subject,
    footerMotto: CAHIER_FEW_SHOT_EXAMPLE.footerMotto,
    sections: [
      {
        id: firstSec.id,
        kind: firstSec.kind,
        emoji: firstSec.emoji,
        frenchTitle: firstSec.frenchTitle,
        frenchBlocks: [firstSec.frenchBlocks[0]],
        darijaTitle: firstSec.darijaTitle,
        darijaLines: firstSec.darijaLines ? [firstSec.darijaLines[0]] : [],
      },
    ],
  };
  return `EXEMPLE JSON EXACT :\n${JSON.stringify(compactExample)}`;
}

export interface CahierChunkValidationOptions {
  sourceText?: string;
  sourceChars?: number;
  pageOrSlideCount?: number;
  expectedMinSections?: number;
}

export interface CahierValidationResult {
  valid: boolean;
  issues: string[];
  stats: {
    sectionCount: number;
    colorsUsed: InkColor[];
    hasRedTitleTier: boolean;
    redFoundInBody: boolean;
    hasArabicDarija: boolean;
    hasEasternArabicDigits: boolean;
    frenchNumberedPoints: number;
    darijaLinesCount: number;
  };
}

const ARABIC_SCRIPT_RE = /[\u0600-\u06FF]/;
const EASTERN_DIGIT_RE = /[\u0660-\u0669\u06F0-\u06F9]/;

function extractSectionFrenchText(sec: Partial<CahierSection>): string {
  return (sec.frenchBlocks || [])
    .map((b) => (b?.runs || []).map((r) => String(r?.text || '')).join(''))
    .join('\n')
    .trim();
}

function extractSectionDarijaLinesText(sec: Partial<CahierSection>): string[] {
  if (Array.isArray(sec.darijaLines) && sec.darijaLines.length > 0) {
    return sec.darijaLines
      .map((l) => {
        const fromRuns = Array.isArray(l?.runs)
          ? l.runs.map((r) => String(r?.text || '')).join('')
          : '';
        return (fromRuns || String(l?.text || '')).trim();
      })
      .filter(Boolean);
  }
  if (Array.isArray(sec.darijaParagraphs) && sec.darijaParagraphs.length > 0) {
    return sec.darijaParagraphs.map((p) => String(p || '').trim()).filter(Boolean);
  }
  return [];
}

function extractFrenchSubPointNumbers(sec: Partial<CahierSection>): string[] {
  const nums: string[] = [];
  const seen = new Set<string>();
  for (const blk of sec.frenchBlocks || []) {
    const line = (blk?.runs || []).map((r) => String(r?.text || '')).join('').trim();
    if (!line) continue;
    const m = line.match(/^(\d{1,2})\s*[\)\.\-:]/);
    if (m && !seen.has(m[1])) {
      seen.add(m[1]);
      nums.push(m[1]);
    }
    // Also detect inline numbered subpoints on a line (e.g. "1) ... 2) ...")
    for (const im of line.matchAll(/(?:^|\s)(\d{1,2})\)\s+/g)) {
      if (!seen.has(im[1])) {
        seen.add(im[1]);
        nums.push(im[1]);
      }
    }
  }
  return nums;
}

function estimateDistinctHeadingCount(sourceText: string): number {
  if (!sourceText) return 0;
  const headingLines = new Set<string>();
  const lines = sourceText.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length < 4 || line.length > 90) continue;
    if (
      /^(?:I|II|III|IV|V|VI|VII|VIII|IX|X)[\.\-\)\s]+/.test(line) ||
      /^(?:Chapitre|Partie|Section|Module|Axe)\s+\d+/i.test(line) ||
      /^##?\s+\S+/.test(line) ||
      /^(?:\d{1,2})\s*[\.\-]\s+[A-ZÀ-Ö][a-zà-ö\s]{4,}/.test(line)
    ) {
      headingLines.add(line.toLowerCase());
    }
  }
  return headingLines.size;
}

/**
 * Deterministic (zero-AI) validator for a single generated Mon Cahier chunk.
 * Checks:
 * 1. Non-empty sections (no empty frenchTitle, frenchBlocks, darijaTitle, darijaLines)
 * 2. 5-color discipline (red reserved for titles only, never inside body runs; green/blue/black/purple body tags present)
 * 3. Darija section & sub-point mirroring in Arabic script for every French numbered point
 * 4. Section count vs source structure (prevents multi-page collapse into 1 tiny section)
 * 5. Latin digits (1, 2, 3) used exclusively (no Eastern Arabic-Indic ٠١٢٣)
 */
export function validateCahierChunk(
  data: CahierData | null | undefined,
  opts: CahierChunkValidationOptions = {}
): CahierValidationResult {
  const issues: string[] = [];
  const colorsSet = new Set<InkColor>();
  let redFoundInBody = false;
  let hasArabicDarija = false;
  let hasEasternArabicDigits = false;
  let totalFrNumbered = 0;
  let totalDrLines = 0;

  if (!data || !Array.isArray(data.sections) || data.sections.length === 0) {
    return {
      valid: false,
      issues: ['Aucune section générée (le tableau "sections" est vide ou manquant).'],
      stats: {
        sectionCount: 0,
        colorsUsed: [],
        hasRedTitleTier: false,
        redFoundInBody: false,
        hasArabicDarija: false,
        hasEasternArabicDigits: false,
        frenchNumberedPoints: 0,
        darijaLinesCount: 0,
      },
    };
  }

  const sections = data.sections;
  const hasRedTitleTier = sections.some(
    (s) => Boolean(s?.frenchTitle?.trim()) || Boolean(s?.darijaTitle?.trim())
  );
  if (hasRedTitleTier) {
    colorsSet.add('red');
  }

  const emptySections: string[] = [];
  const missingMirrorSections: string[] = [];
  const nonArabicDarijaSections: string[] = [];

  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    const label = sec?.frenchTitle?.trim() || `Section ${i + 1}`;
    const frTitle = String(sec?.frenchTitle || '').trim();
    const drTitle = String(sec?.darijaTitle || '').trim();
    const frBody = extractSectionFrenchText(sec);
    const drLines = extractSectionDarijaLinesText(sec);
    const drJoined = drLines.join('\n');

    if (
      EASTERN_DIGIT_RE.test(frTitle) ||
      EASTERN_DIGIT_RE.test(drTitle) ||
      EASTERN_DIGIT_RE.test(frBody) ||
      EASTERN_DIGIT_RE.test(drJoined)
    ) {
      hasEasternArabicDigits = true;
    }

    if (!frTitle || !frBody || !drTitle || drLines.length === 0) {
      const missingParts: string[] = [];
      if (!frTitle) missingParts.push('frenchTitle');
      if (!frBody) missingParts.push('frenchBlocks');
      if (!drTitle) missingParts.push('darijaTitle');
      if (drLines.length === 0) missingParts.push('darijaLines');
      emptySections.push(`"${label}" (manque: ${missingParts.join(', ')})`);
    }

    if (ARABIC_SCRIPT_RE.test(drJoined)) {
      hasArabicDarija = true;
    } else if (drLines.length > 0) {
      nonArabicDarijaSections.push(`"${label}"`);
    }

    // Inspect French runs colors
    for (const blk of sec?.frenchBlocks || []) {
      for (const run of blk?.runs || []) {
        if (!run?.text) continue;
        if ((run.color as string) === 'red') {
          redFoundInBody = true;
        } else if (
          run.color === 'green' ||
          run.color === 'blue' ||
          run.color === 'black' ||
          run.color === 'purple'
        ) {
          colorsSet.add(run.color);
        }
      }
    }

    // Inspect Darija runs colors
    for (const dl of sec?.darijaLines || []) {
      if (Array.isArray(dl?.runs) && dl.runs.length > 0) {
        for (const run of dl.runs) {
          if (!run?.text) continue;
          if ((run.color as string) === 'red') {
            redFoundInBody = true;
          } else if (
            run.color === 'green' ||
            run.color === 'blue' ||
            run.color === 'black' ||
            run.color === 'purple'
          ) {
            colorsSet.add(run.color);
          }
        }
      } else if (dl?.color) {
        if ((dl.color as string) === 'red') {
          redFoundInBody = true;
        } else if (
          dl.color === 'green' ||
          dl.color === 'blue' ||
          dl.color === 'black' ||
          dl.color === 'purple'
        ) {
          colorsSet.add(dl.color);
        }
      }
    }

    const frNums = extractFrenchSubPointNumbers(sec);
    totalFrNumbered += frNums.length;
    totalDrLines += drLines.length;

    // Check Darija mirroring for French numbered sub-points
    if (frNums.length >= 2) {
      const missingNumbers = frNums.filter((num) => {
        const re = new RegExp(`(?:^|\\s|\\n)${num}\\s*[\\)\\.\\-:]`);
        return !re.test(drJoined);
      });
      // Allow if darijaLines count matches or exceeds sub-point count OR numbered mirrors exist
      if (drLines.length < frNums.length && missingNumbers.length > 0) {
        missingMirrorSections.push(
          `"${label}" (${frNums.length} sous-points FR [${frNums.join(', ')}] vs ${drLines.length} lignes Darija)`
        );
      }
    }
  }

  if (emptySections.length > 0) {
    issues.push(
      `Sections vides ou incomplètes détectées : ${emptySections.slice(0, 3).join(' ; ')}.`
    );
  }

  if (nonArabicDarijaSections.length > 0) {
    issues.push(
      `La Darija doit être écrite en lettres arabes (pas d'Arabizi ni français uniquement) dans : ${nonArabicDarijaSections
        .slice(0, 3)
        .join(', ')}.`
    );
  }

  if (missingMirrorSections.length > 0) {
    issues.push(
      `Chaque sous-point français numéroté doit avoir son explication miroir en Darija : ${missingMirrorSections
        .slice(0, 3)
        .join(' ; ')}.`
    );
  }

  if (redFoundInBody) {
    issues.push(
      'Couleur "red" détectée dans frenchBlocks ou darijaLines (interdit : "red" est réservé uniquement aux titres ; utilise uniquement green, blue, black, purple dans runs).'
    );
  }

  const requiredBodyColors: InkColor[] = ['green', 'blue', 'black', 'purple'];
  const sourceChars = opts.sourceChars ?? opts.sourceText?.length ?? 0;
  const missingBodyColors = requiredBodyColors.filter((c) => !colorsSet.has(c));
  // Require at least blue + green when structured/multi-block, and all 4 body colors on rich chunks (>800 source chars)
  if (!colorsSet.has('blue')) {
    issues.push('Couleur "blue" manquante dans le texte normal (~70% du corps doit être en "blue").');
  }
  if (totalFrNumbered > 0 && !colorsSet.has('green')) {
    issues.push(
      'Couleur "green" manquante sur les sous-étiquettes numérotées ("1) ... : ") en français et Darija.'
    );
  }
  if (sourceChars >= 900 && missingBodyColors.length >= 2) {
    issues.push(
      `Palette 5 couleurs incomplète — couleurs manquantes dans runs : ${missingBodyColors.join(', ')} (il faut green pour sous-titres, blue majoritaire, black pour mots-clés d'examen, purple pour termes scientifiques/chiffres/parenthèses).`
    );
  }

  if (hasEasternArabicDigits) {
    issues.push(
      'Chiffres arabes orientaux (٠١٢٣...) détectés — utilise UNIQUEMENT les chiffres latins (1, 2, 3...).'
    );
  }

  // Structural completeness check (no AI): prevent multi-page chunks from collapsing into 1 section
  const pageCount = opts.pageOrSlideCount ?? 0;
  const headingCount = opts.sourceText ? estimateDistinctHeadingCount(opts.sourceText) : 0;
  const expectedMin =
    opts.expectedMinSections ??
    (pageCount >= 6 && sourceChars >= 3500
      ? 2
      : headingCount >= 5 && sourceChars >= 4500
      ? 2
      : 1);

  if (sections.length < expectedMin) {
    issues.push(
      `Structure trop compressée : seulement ${sections.length} section(s) générée(s) pour ce bloc (${pageCount || 'plusieurs'} pages/slides). Découpe selon les vrais chapitres/titres du texte source (au moins ${expectedMin} sections).`
    );
  }

  return {
    valid: issues.length === 0,
    issues,
    stats: {
      sectionCount: sections.length,
      colorsUsed: Array.from(colorsSet),
      hasRedTitleTier,
      redFoundInBody,
      hasArabicDarija,
      hasEasternArabicDigits,
      frenchNumberedPoints: totalFrNumbered,
      darijaLinesCount: totalDrLines,
    },
  };
}

export function buildCorrectiveRetryInstruction(issues: string[]): string {
  const list = issues.slice(0, 6).map((item) => `- ${item}`).join('\n');
  return `CORRECTION OBLIGATOIRE SUR CE BLOC UNIQUEMENT (ne perds aucun fait déjà extrait et corrige exactement ces points) :
${list}
Retourne le JSON complet et valide uniquement pour ce bloc.`;
}

export function scoreCahierChunk(data: CahierData | null | undefined, opts: CahierChunkValidationOptions = {}): number {
  if (!data || !Array.isArray(data.sections) || data.sections.length === 0) return -1;
  const check = validateCahierChunk(data, opts);
  const textLen = data.sections.reduce((acc, s) => {
    const fr = extractSectionFrenchText(s).length;
    const dr = extractSectionDarijaLinesText(s).join('').length;
    return acc + fr + dr;
  }, 0);
  const issuePenalty = check.issues.length * 10_000;
  return (check.valid ? 100_000 : 0) + data.sections.length * 500 + Math.min(textLen, 50_000) - issuePenalty;
}

function normalizeSectionTitleKey(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^\s*(?:\d{1,2}|[ivx]{1,5})[\.\-\)\s:]+/i, '')
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
    .trim();
}

/**
 * Deterministic cross-chunk section merger (ZERO AI calls).
 * Merges consecutive sections spanning batch boundaries with identical normalized titles,
 * ensures at most 1 introduction (first) and 1 conclusion (last), and renumbers IDs cleanly.
 */
export function mergeChunkSectionsDeterministically(sections: CahierSection[]): CahierSection[] {
  if (!Array.isArray(sections) || sections.length === 0) return [];

  const merged: CahierSection[] = [];
  for (let i = 0; i < sections.length; i++) {
    const raw = sections[i];
    if (!raw) continue;
    const isFirstOverall = merged.length === 0;
    const isLastInput = i === sections.length - 1;
    const kind: CahierSection['kind'] =
      raw.kind === 'introduction' && isFirstOverall
        ? 'introduction'
        : raw.kind === 'conclusion' && isLastInput
        ? 'conclusion'
        : 'section';

    const curTitleKey = normalizeSectionTitleKey(raw.frenchTitle || '');
    const prev = merged[merged.length - 1];
    const prevTitleKey = prev ? normalizeSectionTitleKey(prev.frenchTitle || '') : '';

    if (
      prev &&
      curTitleKey.length >= 5 &&
      curTitleKey === prevTitleKey &&
      prev.kind === kind
    ) {
      prev.frenchBlocks = [...(prev.frenchBlocks || []), ...(raw.frenchBlocks || [])];
      prev.darijaLines = [...(prev.darijaLines || []), ...(raw.darijaLines || [])];
      if (!prev.emoji && raw.emoji) prev.emoji = raw.emoji;
      if (raw.figures && raw.figures.length > 0) {
        prev.figures = [...(prev.figures || []), ...raw.figures];
      }
      continue;
    }

    merged.push({
      ...raw,
      kind,
    });
  }

  return merged.map((sec, idx, arr) => ({
    ...sec,
    id: `sec_${idx + 1}`,
    kind:
      sec.kind === 'introduction' && idx > 0
        ? 'section'
        : sec.kind === 'conclusion' && idx < arr.length - 1
        ? 'section'
        : sec.kind,
  }));
}
