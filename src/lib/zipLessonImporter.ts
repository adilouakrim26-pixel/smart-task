import type JSZip from 'jszip';
import { splitModuleTitle } from '../constants/moduleCovers';
import type { ModuleItem } from '../types/cahier';
import type {
  StoredZipLesson,
  ZipManifest,
  ZipQuestion,
  ZipQuestionDifficulty,
  ZipSchemaItem,
} from '../types/zipLesson';

const BLOCKED_SVG_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'audio',
  'video',
  'canvas',
  'base',
  'meta',
  'link',
]);

const DANGEROUS_URL_RE = /^\s*(javascript|vbscript|data\s*:\s*text\/html)/i;

function normalizeZipPath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .trim();
}

function findZipEntry(zip: JSZip, prefix: string, relativePath: string): JSZip.JSZipObject | null {
  const cleanRel = normalizeZipPath(relativePath);
  if (!cleanRel) return null;

  const candidates = [
    prefix ? `${prefix}${cleanRel}` : cleanRel,
    cleanRel,
  ];

  for (const cand of candidates) {
    const exact = zip.file(cand);
    if (exact && !exact.dir) return exact;
  }

  const targetLower = (prefix ? `${prefix}${cleanRel}` : cleanRel).toLowerCase();
  const relLower = cleanRel.toLowerCase();

  for (const [key, obj] of Object.entries(zip.files)) {
    if (obj.dir) continue;
    const normKey = normalizeZipPath(key).toLowerCase();
    if (normKey === targetLower || normKey === relLower) {
      return obj;
    }
  }

  return null;
}

function locateManifestEntry(zip: JSZip): { entry: JSZip.JSZipObject; prefix: string } | null {
  const direct = zip.file('manifest.json');
  if (direct && !direct.dir) {
    return { entry: direct, prefix: '' };
  }

  const candidates: { entry: JSZip.JSZipObject; prefix: string; depth: number }[] = [];
  for (const [rawKey, obj] of Object.entries(zip.files)) {
    if (obj.dir) continue;
    const norm = normalizeZipPath(rawKey);
    if (norm.toLowerCase() === 'manifest.json') {
      return { entry: obj, prefix: '' };
    }
    if (norm.toLowerCase().endsWith('/manifest.json')) {
      const idx = norm.lastIndexOf('/');
      const prefix = norm.slice(0, idx + 1);
      const depth = prefix.split('/').filter(Boolean).length;
      candidates.push({ entry: obj, prefix, depth });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.depth - b.depth);
  return { entry: candidates[0].entry, prefix: candidates[0].prefix };
}

export function sanitizeSvgString(rawSvg: string, fileLabel = 'schema.svg'): string {
  const trimmed = rawSvg.trim();
  if (!trimmed) {
    throw new Error(`Le schéma « ${fileLabel} » est vide.`);
  }

  // Strip XML processing instructions / DOCTYPE safely before parsing
  const cleanedSource = trimmed
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .trim();

  if (typeof DOMParser === 'undefined') {
    throw new Error('Analyseur SVG indisponible dans cet environnement.');
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(cleanedSource, 'image/svg+xml');
  const parserError = doc.querySelector('parsererror');
  if (parserError) {
    throw new Error(`Le schéma « ${fileLabel} » n'est pas un fichier SVG valide.`);
  }

  const root = doc.documentElement;
  if (!root || root.localName.toLowerCase() !== 'svg') {
    throw new Error(`Le fichier « ${fileLabel} » doit contenir une racine <svg>.`);
  }

  const sanitizeNode = (el: Element) => {
    const children = Array.from(el.children);
    for (const child of children) {
      const tag = child.localName.toLowerCase();
      if (BLOCKED_SVG_TAGS.has(tag)) {
        child.remove();
        continue;
      }
      sanitizeNode(child);
    }

    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value || '';
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (name === 'href' || name === 'xlink:href' || name === 'src') &&
        (DANGEROUS_URL_RE.test(val) || (!val.trim().startsWith('#') && /^https?:/i.test(val.trim())))
      ) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'style' && /url\s*\(\s*['"]?\s*(javascript|data:text\/html)/i.test(val)) {
        el.removeAttribute(attr.name);
      }
    }
  };

  sanitizeNode(root);

  if (!root.getAttribute('xmlns')) {
    root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  }

  if (!root.getAttribute('viewBox')) {
    const wAttr = parseFloat(root.getAttribute('width') || '');
    const hAttr = parseFloat(root.getAttribute('height') || '');
    if (Number.isFinite(wAttr) && wAttr > 0 && Number.isFinite(hAttr) && hAttr > 0) {
      root.setAttribute('viewBox', `0 0 ${wAttr} ${hAttr}`);
    }
  }

  const serializer = new XMLSerializer();
  return serializer.serializeToString(root);
}

function normalizeDifficulty(raw: unknown): ZipQuestionDifficulty {
  const val = String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();

  if (val === 'facile' || val === 'easy') return 'facile';
  if (val === 'difficile' || val === 'hard' || val === 'examen') return 'difficile';
  return 'moyen';
}

function validatePdfBytes(bytes: ArrayBuffer, fileName: string): void {
  if (bytes.byteLength < 16) {
    throw new Error(`Le fichier PDF « ${fileName} » est vide ou corrompu.`);
  }
  const headSlice = new Uint8Array(bytes, 0, Math.min(1024, bytes.byteLength));
  let headStr = '';
  for (let i = 0; i < headSlice.length; i++) {
    headStr += String.fromCharCode(headSlice[i]);
  }
  if (!headStr.includes('%PDF-')) {
    throw new Error(`Le fichier « ${fileName} » n'est pas un PDF valide (signature %PDF absente).`);
  }
}

export function toSafeFirestoreZipId(rawId: string): string {
  const trimmed = (rawId || '').trim();
  if (/^[a-zA-Z0-9_-]{1,120}$/.test(trimmed)) {
    return trimmed;
  }
  const slug = trimmed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);

  let h1 = 0x811c9dc5;
  let h2 = 0xdeadbeef;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const suffix = ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')).slice(0, 10);
  return `${slug || 'zip'}_${suffix}`.slice(0, 120);
}

function parseAndValidateManifest(rawText: string): ZipManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Le fichier « manifest.json » contient du JSON invalide.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Le fichier « manifest.json » doit être un objet JSON.');
  }

  const obj = parsed as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const titre = typeof obj.titre === 'string' ? obj.titre.trim() : '';
  const matiere = typeof obj.matiere === 'string' ? obj.matiere.trim() : '';
  const moduleName = typeof obj.module === 'string' ? obj.module.trim() : '';
  const lessonFile = typeof obj.lessonFile === 'string' ? obj.lessonFile.trim() : '';
  const questionsFile = typeof obj.questionsFile === 'string' ? obj.questionsFile.trim() : '';

  if (!id) throw new Error('Champ obligatoire manquant dans manifest.json : « id ».');
  if (!titre) throw new Error('Champ obligatoire manquant dans manifest.json : « titre ».');
  if (!matiere) throw new Error('Champ obligatoire manquant dans manifest.json : « matiere ».');
  if (!lessonFile) {
    throw new Error('Champ obligatoire manquant dans manifest.json : « lessonFile ».');
  }
  if (!questionsFile) {
    throw new Error('Champ obligatoire manquant dans manifest.json : « questionsFile ».');
  }

  if (
    !Array.isArray(obj.schemas) ||
    obj.schemas.length === 0 ||
    obj.schemas.some((s) => typeof s !== 'string' || !s.trim())
  ) {
    throw new Error(
      'Champ obligatoire manquant dans manifest.json : « schemas » (au moins un schéma SVG requis).'
    );
  }
  const schemas = obj.schemas.map((s) => s.trim());

  return {
    id: toSafeFirestoreZipId(id),
    titre: titre.slice(0, 200),
    matiere: matiere.slice(0, 120),
    ...(moduleName ? { module: moduleName.slice(0, 120) } : {}),
    lessonFile,
    schemas,
    questionsFile,
  };
}

export function parseAndValidateQuestions(rawText: string, fileName = 'questions.json'): ZipQuestion[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Le fichier « ${fileName} » contient du JSON invalide.`);
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { questions?: unknown }).questions)
    ? (parsed as { questions: unknown[] }).questions
    : null;

  if (!rawList || rawList.length === 0) {
    throw new Error(`Le fichier « ${fileName} » ne contient aucune question valide.`);
  }

  const validated: ZipQuestion[] = [];
  rawList.forEach((item, index) => {
    const label = `Question ${index + 1} (${fileName})`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${label} : format invalide.`);
    }
    const qObj = item as Record<string, unknown>;
    const rawPrompt = qObj.q ?? qObj.prompt ?? qObj.question;
    const qText = typeof rawPrompt === 'string' ? rawPrompt.trim() : '';
    if (!qText) {
      throw new Error(`${label} : le texte de la question est manquant.`);
    }

    const rawOpts = qObj.options ?? qObj.choices ?? qObj.propositions;
    if (!Array.isArray(rawOpts) || rawOpts.length < 2) {
      throw new Error(`${label} : au moins 2 choix sont requis.`);
    }
    const options = rawOpts.map((opt, optIdx) => {
      const optStr = typeof opt === 'string' ? opt.trim() : String(opt || '').trim();
      if (!optStr) {
        throw new Error(`${label} : l'option ${optIdx + 1} est vide.`);
      }
      return optStr;
    });

    let correctNum = -1;
    if (typeof qObj.correct === 'number' && Number.isInteger(qObj.correct)) {
      correctNum = qObj.correct;
    } else if (typeof qObj.correct === 'string' && /^\d+$/.test(qObj.correct.trim())) {
      correctNum = parseInt(qObj.correct.trim(), 10);
    } else if (Array.isArray(qObj.correctIndices) && typeof qObj.correctIndices[0] === 'number') {
      correctNum = qObj.correctIndices[0];
    } else if (typeof qObj.answer === 'number') {
      correctNum = qObj.answer;
    } else if (typeof qObj.answer === 'string') {
      const rawAnsStr: string = qObj.answer;
      const trimmedAns = rawAnsStr.trim().toUpperCase();
      if (trimmedAns.length === 1 && trimmedAns >= 'A' && trimmedAns <= 'Z') {
        correctNum = trimmedAns.charCodeAt(0) - 65;
      } else {
        const foundIdx = options.findIndex((o) => o.toLowerCase() === rawAnsStr.trim().toLowerCase());
        if (foundIdx >= 0) correctNum = foundIdx;
      }
    }

    if (correctNum < 0 || correctNum >= options.length) {
      throw new Error(
        `${label} : l'index de la réponse correcte (${String(qObj.correct ?? qObj.correctIndices ?? qObj.answer)}) est invalide.`
      );
    }

    const explication =
      typeof qObj.explication === 'string'
        ? qObj.explication.trim()
        : typeof qObj.explanationFrench === 'string'
        ? qObj.explanationFrench.trim()
        : typeof qObj.explanation === 'string'
        ? qObj.explanation.trim()
        : '';

    validated.push({
      q: qText,
      options,
      correct: correctNum,
      difficulty: normalizeDifficulty(qObj.difficulty),
      explication,
    });
  });

  return validated;
}

export function zipQuestionsToQcmQuestions(questions: ZipQuestion[]): Array<{
  id: string;
  type: 'single_choice' | 'multiple_choice';
  prompt: string;
  options: string[];
  correctIndices: number[];
  explanationFrench: string;
  explanationDarija: string;
  sectionRef: string;
}> {
  return questions.map((q, idx) => ({
    id: `q_${idx + 1}_${Math.random().toString(36).slice(2, 7)}`,
    type: 'single_choice',
    prompt: q.q,
    options: q.options,
    correctIndices: [q.correct],
    explanationFrench: q.explication || '',
    explanationDarija: '',
    sectionRef: '',
  }));
}

function normalizeLabel(raw: string): string {
  return (raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripGenericProgramPrefix(raw: string): string {
  const split = splitModuleTitle(raw);
  if (split.kicker) return split.title;
  return (raw || '').replace(/^(?:ips|ifsi|issp|ispits)\s*\d*[a-z]?\s*[-–—:]\s*/i, '').trim();
}

const MODULE_STOP_WORDS = new Set([
  'de',
  'du',
  'des',
  'la',
  'le',
  'les',
  'et',
  'en',
  'au',
  'aux',
  'ips',
  'ips1',
  'ips2',
  'ifsi',
  'issp',
  'ispits',
  'um6ss',
  'cours',
  'seance',
  'module',
]);

function extractModuleTokens(raw: string): string[] {
  return normalizeLabel(stripGenericProgramPrefix(raw))
    .split(' ')
    .filter((w) => w.length >= 4 && !MODULE_STOP_WORDS.has(w));
}

function matchCandidateAgainstModules(
  candidateRaw: string,
  modules: ModuleItem[]
): string | null {
  const target = normalizeLabel(candidateRaw);
  const targetShort = normalizeLabel(stripGenericProgramPrefix(candidateRaw));
  if (!target) return null;

  // 1. Exact full name or exact split title match
  for (const mod of modules) {
    const full = normalizeLabel(mod.name);
    const short = normalizeLabel(splitModuleTitle(mod.name).title);
    if (full === target || short === target) {
      return mod.id;
    }
    if (targetShort && (full === targetShort || short === targetShort)) {
      return mod.id;
    }
  }

  // 2. Inclusion match strictly against the module's descriptive title (ignoring IPS/IPS1 kickers)
  const searchTerms = [targetShort, target].filter((t) => t.length >= 4);
  for (const term of searchTerms) {
    for (const mod of modules) {
      const short = normalizeLabel(stripGenericProgramPrefix(mod.name));
      if (!short) continue;
      if (short.includes(term) || (short.length >= 4 && term.includes(short))) {
        return mod.id;
      }
    }
  }

  // 3. Token overlap fallback (e.g. "Sémiologie urinaire" -> "Terminologie et sémiologie Médicale")
  const candidateTokens = extractModuleTokens(candidateRaw);
  if (candidateTokens.length > 0) {
    let bestModId: string | null = null;
    let bestHits = 0;
    for (const mod of modules) {
      const modTokens = new Set(extractModuleTokens(mod.name));
      let hits = 0;
      for (const tok of candidateTokens) {
        if (modTokens.has(tok)) hits += 1;
      }
      if (hits > bestHits) {
        bestHits = hits;
        bestModId = mod.id;
      }
    }
    if (bestModId && bestHits >= 1) {
      return bestModId;
    }
  }

  return null;
}

export function findMatchingZipModuleId(
  zipLesson: Pick<StoredZipLesson, 'matiere' | 'module' | 'moduleId'> & { titre?: string },
  modules: ModuleItem[]
): string | null {
  if (zipLesson.moduleId && modules.some((m) => m.id === zipLesson.moduleId)) {
    return zipLesson.moduleId;
  }

  // Primary: try "module" from manifest.json (only return if a real module matched)
  if (zipLesson.module && zipLesson.module.trim()) {
    const byModule = matchCandidateAgainstModules(zipLesson.module, modules);
    if (byModule) return byModule;
  }

  // Fallback 1: match "matiere"
  if (zipLesson.matiere && zipLesson.matiere.trim()) {
    const byMatiere = matchCandidateAgainstModules(zipLesson.matiere, modules);
    if (byMatiere) return byMatiere;
  }

  // Fallback 2: match "titre"
  if (zipLesson.titre && zipLesson.titre.trim()) {
    const byTitre = matchCandidateAgainstModules(zipLesson.titre, modules);
    if (byTitre) return byTitre;
  }

  return null;
}

export function resolveZipLessonModuleId(
  zipLesson: Pick<StoredZipLesson, 'matiere' | 'module' | 'moduleId'> & { titre?: string },
  modules: ModuleItem[]
): string {
  return findMatchingZipModuleId(zipLesson, modules) || '__other__';
}

export async function parseZipLessonFile(
  file: File,
  options?: { moduleIdOverride?: string }
): Promise<StoredZipLesson> {
  if (!file) {
    throw new Error('Aucun fichier sélectionné.');
  }

  if (!file.name.toLowerCase().endsWith('.zip') && file.type && !file.type.includes('zip')) {
    throw new Error('Veuillez sélectionner un fichier au format .zip.');
  }

  let zip: JSZip;
  try {
    const [{ default: JSZipRuntime }, buffer] = await Promise.all([
      import('jszip'),
      file.arrayBuffer(),
    ]);
    zip = await JSZipRuntime.loadAsync(buffer);
  } catch {
    throw new Error('Fichier ZIP invalide ou corrompu. Impossible de lire l’archive.');
  }

  const manifestMatch = locateManifestEntry(zip);
  if (!manifestMatch) {
    throw new Error('Fichier manquant dans le ZIP : « manifest.json » est introuvable.');
  }

  const manifestText = await manifestMatch.entry.async('string');
  const manifest = parseAndValidateManifest(manifestText);

  const pdfEntry = findZipEntry(zip, manifestMatch.prefix, manifest.lessonFile);
  if (!pdfEntry) {
    throw new Error(
      `Fichier PDF manquant dans le ZIP : « ${manifest.lessonFile} » est introuvable.`
    );
  }
  const pdfData = await pdfEntry.async('arraybuffer');
  validatePdfBytes(pdfData, manifest.lessonFile);

  const schemas: ZipSchemaItem[] = [];
  for (const schemaPath of manifest.schemas) {
    const schemaEntry = findZipEntry(zip, manifestMatch.prefix, schemaPath);
    if (!schemaEntry) {
      throw new Error(`Schéma manquant dans le ZIP : « ${schemaPath} » est introuvable.`);
    }
    const rawSvg = await schemaEntry.async('string');
    const cleanName = schemaPath.split('/').pop() || schemaPath;
    const svgContent = sanitizeSvgString(rawSvg, cleanName);
    schemas.push({
      path: schemaPath,
      name: cleanName,
      svgContent,
    });
  }

  const questionsEntry = findZipEntry(zip, manifestMatch.prefix, manifest.questionsFile);
  if (!questionsEntry) {
    throw new Error(
      `Fichier de questions manquant dans le ZIP : « ${manifest.questionsFile} » est introuvable.`
    );
  }
  const questionsText = await questionsEntry.async('string');
  const questions = parseAndValidateQuestions(questionsText, manifest.questionsFile);

  const now = Date.now();
  return {
    id: manifest.id,
    titre: manifest.titre,
    matiere: manifest.matiere,
    ...(manifest.module ? { module: manifest.module } : {}),
    ...(options?.moduleIdOverride ? { moduleId: options.moduleIdOverride } : {}),
    lessonFileName: manifest.lessonFile.split('/').pop() || 'lesson.pdf',
    pdfData,
    schemas,
    questions,
    fileSizeBytes: file.size,
    importedAt: now,
    updatedAt: now,
  };
}
