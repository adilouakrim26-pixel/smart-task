import { compressFigureToDataUrl } from './figureExtractor.ts';

const ALLOWED_WIKI_HOSTS = new Set([
  'fr.wikipedia.org',
  'en.wikipedia.org',
  'commons.wikimedia.org',
  'upload.wikimedia.org',
  'thumb.wikimedia.org',
]);

const WIKI_USER_AGENT =
  'MonCahierStudyApp/1.0 (https://moncahier.edu; free nursing and medical study notebook)';

const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024;
const API_TIMEOUT_MS = 7500;
const IMG_TIMEOUT_MS = 9000;
const THUMB_WIDTH = 480;

/** Reject icons, logos, maps, flags, book covers, portraits, audio/video placeholders, etc. */
const JUNK_FILENAME_RE =
  /(?:flag[_\s-]?of|coat[_\s-]?of[_\s-]?arms|blason|emblem|seal[_\s-]?of|logo|commons-logo|wikipedia-logo|wikimedia-logo|wikisource|wikibooks|wiktionary|ambox|crystal[_\s-]?clear|nuvola|gnome-|oxygen|pictogram|disambig|question[_\s-]?book|edit-clear|padlock|stub|icon|button|arrow[_\s-]|symbol[_\s-]?of|locator|blank[_\s-]?map|world[_\s-]?map|carte[_\s-]|map[_\s-]?of|signature|autograph|stamp[_\s-]|postage|medal|grave|tomb|statue|bust[_\s-]?of|plaque|building|facade|exterior|hospital[_\s-]?front|book[_\s-]?cover|title[_\s-]?page|frontispiece|manuscript|journal|newspaper|portrait|headshot|self-portrait|collage|qr[_\s-]?code|barcode|star[_\s-]?of[_\s-]?life|rod[_\s-]?of[_\s-]?asclepius|caduceus|red[_\s-]?cross|blue[_\s-]?pencil|folder|document|sound|audio|speaker|loudspeaker|missing|placeholder|no[_\s-]?image)/i;

const BLOCKED_EXTENSIONS_RE =
  /\.(?:pdf|djvu|ogg|ogv|oga|webm|mp4|mp3|wav|flac|mid|midi|xcf|stl|tiff?|gif)$/i;

export interface WebFigureQuery {
  sectionIndex: number;
  wikiTitleFr?: string;
  wikiTitleEn?: string;
  commonsQuery?: string;
  preferDiagram?: boolean;
  caption: string;
}

export interface WebFigureCandidate {
  candidateId: string;
  sectionIndex: number;
  sourceKey: string;
  title: string;
  origin: 'frwiki' | 'enwiki' | 'commons';
  exactMatch: boolean;
  caption: string;
  dataUrl: string;
  base64: string;
}

function isAllowedWikiUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    return ALLOWED_WIKI_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isBadImageName(nameOrUrl: string): boolean {
  let decoded = nameOrUrl;
  try {
    decoded = decodeURIComponent(nameOrUrl);
  } catch {
    // keep raw
  }
  const clean = decoded.split('?')[0];
  const fileName = clean.split('/').pop() || clean;
  if (BLOCKED_EXTENSIONS_RE.test(fileName) && !/\.svg\.png$/i.test(fileName)) {
    return true;
  }
  return JUNK_FILENAME_RE.test(fileName);
}

function canonicalImageKey(url: string): string {
  const clean = url.split('?')[0];
  const thumbMatch = clean.match(/\/thumb\/[^/]+\/[^/]+\/([^/]+)\//i);
  if (thumbMatch) return thumbMatch[1].toLowerCase();
  const tail = clean.split('/').pop() || clean;
  return tail.toLowerCase();
}

async function fetchWithRetry(
  url: string,
  accept: string,
  timeoutMs: number
): Promise<Response | null> {
  if (!isAllowedWikiUrl(url)) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 650));
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          'User-Agent': WIKI_USER_AGENT,
          Accept: accept,
        },
        redirect: 'follow',
        signal: ctrl.signal,
      });
      if (res.url && !isAllowedWikiUrl(res.url)) return null;
      if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
        continue;
      }
      if (!res.ok) return null;
      return res;
    } catch {
      if (attempt === 1) return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function fetchJsonSafe(url: string): Promise<Record<string, unknown> | null> {
  const res = await fetchWithRetry(url, 'application/json', API_TIMEOUT_MS);
  if (!res) return null;
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function downloadAndCompressWikiImage(rawUrl: string): Promise<string | null> {
  const res = await fetchWithRetry(
    rawUrl,
    'image/jpeg,image/png,image/webp,*/*;q=0.5',
    IMG_TIMEOUT_MS
  );
  if (!res) return null;
  try {
    const ct = (res.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
    const mime =
      ct === 'image/png' || ct === 'image/jpeg' || ct === 'image/jpg' || ct === 'image/webp'
        ? ct
        : rawUrl.toLowerCase().includes('.png')
        ? 'image/png'
        : rawUrl.toLowerCase().includes('.webp')
        ? 'image/webp'
        : 'image/jpeg';

    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > MAX_DOWNLOAD_BYTES) return null;

    const arrBuf = await res.arrayBuffer();
    if (arrBuf.byteLength < 600 || arrBuf.byteLength > MAX_DOWNLOAD_BYTES) return null;

    const buf = Buffer.from(arrBuf);
    return await compressFigureToDataUrl(buf, mime);
  } catch {
    return null;
  }
}

interface RawWikiThumb {
  url: string;
  title: string;
  origin: 'frwiki' | 'enwiki' | 'commons';
  exactMatch: boolean;
}

async function lookupWikipediaPageImage(
  lang: 'fr' | 'en',
  rawTitle: string
): Promise<RawWikiThumb | null> {
  const title = rawTitle.trim().slice(0, 120);
  if (!title) return null;

  // 1) Direct title lookup (follows redirects)
  const directUrl =
    `https://${lang}.wikipedia.org/w/api.php?action=query` +
    `&titles=${encodeURIComponent(title)}` +
    `&prop=pageimages&piprop=thumbnail&pithumbsize=${THUMB_WIDTH}&redirects=1&format=json`;
  const direct = await fetchJsonSafe(directUrl);
  const directPages = (direct?.query as { pages?: Record<string, unknown> } | undefined)?.pages;
  if (directPages) {
    for (const val of Object.values(directPages)) {
      const p = val as {
        missing?: unknown;
        title?: string;
        thumbnail?: { source?: string; width?: number; height?: number };
      };
      if (p.missing !== undefined) continue;
      const src = p.thumbnail?.source;
      const w = Number(p.thumbnail?.width || 0);
      const h = Number(p.thumbnail?.height || 0);
      if (src && w >= 95 && h >= 75 && !isBadImageName(src)) {
        return {
          url: src,
          title: p.title || title,
          origin: lang === 'fr' ? 'frwiki' : 'enwiki',
          exactMatch: true,
        };
      }
    }
  }

  // 2) Wikipedia REST summary fallback (often includes thumbnail when Action API pilicense skips)
  const slug = title.replace(/\s+/g, '_');
  const restUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(slug)}`;
  const restData = await fetchJsonSafe(restUrl);
  if (restData && restData.type !== 'disambiguation') {
    const thumb = restData.thumbnail as { source?: string; width?: number; height?: number } | undefined;
    const orig = restData.originalimage as { source?: string; width?: number; height?: number } | undefined;
    const src = thumb?.source || orig?.source;
    const w = Number(thumb?.width || orig?.width || 0);
    const h = Number(thumb?.height || orig?.height || 0);
    if (src && w >= 95 && h >= 75 && !isBadImageName(src)) {
      return {
        url: src,
        title: String(restData.title || title),
        origin: lang === 'fr' ? 'frwiki' : 'enwiki',
        exactMatch: true,
      };
    }
  }

  // 3) Fuzzy search lookup (handles slight accent / plural / phrasing variation)
  const searchUrl =
    `https://${lang}.wikipedia.org/w/api.php?action=query` +
    `&generator=search&gsrsearch=${encodeURIComponent(title)}&gsrlimit=3` +
    `&prop=pageimages&piprop=thumbnail&pithumbsize=${THUMB_WIDTH}&format=json`;
  const searched = await fetchJsonSafe(searchUrl);
  const searchPages = (searched?.query as { pages?: Record<string, unknown> } | undefined)?.pages;
  if (searchPages) {
    const ordered = Object.values(searchPages).sort(
      (a, b) =>
        Number((a as { index?: number }).index ?? 99) -
        Number((b as { index?: number }).index ?? 99)
    );
    for (const val of ordered) {
      const p = val as {
        title?: string;
        thumbnail?: { source?: string; width?: number; height?: number };
      };
      const src = p.thumbnail?.source;
      const w = Number(p.thumbnail?.width || 0);
      const h = Number(p.thumbnail?.height || 0);
      if (src && w >= 95 && h >= 75 && !isBadImageName(src)) {
        return {
          url: src,
          title: p.title || title,
          origin: lang === 'fr' ? 'frwiki' : 'enwiki',
          exactMatch: false,
        };
      }
    }
  }

  return null;
}

function simplifyQueryWords(raw: string): string {
  const stop = new Set([
    'le', 'la', 'les', 'l', 'un', 'une', 'des', 'du', 'de', 'd', 'et', 'ou', 'en', 'au', 'aux',
    'pour', 'par', 'sur', 'dans', 'avec', 'sans', 'the', 'a', 'an', 'of', 'and', 'or', 'in', 'on',
    'for', 'with', 'schematic', 'diagram', 'schema', 'schéma', 'anatomie', 'anatomy', 'photo', 'fr',
  ]);
  const words = raw
    .replace(/['’"(),.;:!?/\\-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()));
  return words.slice(0, 3).join(' ');
}

async function searchWikimediaCommons(rawQuery: string, limit = 4): Promise<RawWikiThumb[]> {
  const query = rawQuery.trim().slice(0, 140);
  if (!query) return [];

  const apiUrl =
    `https://commons.wikimedia.org/w/api.php?action=query` +
    `&generator=search&gsrnamespace=6` +
    `&gsrsearch=${encodeURIComponent(query)}` +
    `&gsrlimit=${Math.min(8, Math.max(1, limit))}` +
    `&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=${THUMB_WIDTH}&format=json`;

  const data = await fetchJsonSafe(apiUrl);
  const pages = (data?.query as { pages?: Record<string, unknown> } | undefined)?.pages;
  if (!pages) return [];

  const ordered = Object.values(pages).sort(
    (a, b) =>
      Number((a as { index?: number }).index ?? 99) -
      Number((b as { index?: number }).index ?? 99)
  );

  const out: RawWikiThumb[] = [];
  for (const val of ordered) {
    const p = val as {
      title?: string;
      imageinfo?: Array<{
        thumburl?: string;
        url?: string;
        mime?: string;
        width?: number;
        height?: number;
        thumbwidth?: number;
        thumbheight?: number;
      }>;
    };
    const fileTitle = p.title || '';
    if (!fileTitle || isBadImageName(fileTitle)) continue;

    const info = p.imageinfo?.[0];
    if (!info) continue;
    const mime = (info.mime || '').toLowerCase();
    // Accept bitmap images AND SVG (Wikimedia automatically renders crisp PNG thumburl for SVGs!)
    const allowedMime =
      mime === 'image/jpeg' ||
      mime === 'image/png' ||
      mime === 'image/webp' ||
      mime === 'image/gif' ||
      mime === 'image/svg+xml';
    if (!allowedMime) continue;

    const thumbUrl = info.thumburl || (mime !== 'image/svg+xml' ? info.url : undefined);
    if (!thumbUrl || isBadImageName(thumbUrl)) continue;

    const w = Number(info.thumbwidth || info.width || 0);
    const h = Number(info.thumbheight || info.height || 0);
    if (w < 95 || h < 75) continue;
    const aspect = Math.max(w, h) / Math.max(1, Math.min(w, h));
    if (aspect > 4.5) continue;

    out.push({
      url: thumbUrl,
      title: fileTitle.replace(/^File:/i, ''),
      origin: 'commons',
      exactMatch: false,
    });
  }

  return out;
}

/**
 * Fetches up to `maxCandidatesPerQuery` (default 2) compressed JPEG reference images per
 * query from French Wikipedia, English Wikipedia, and Wikimedia Commons (100% free open-license).
 * When `preferDiagram` is true, prioritizes including a labeled Wikimedia Commons diagram
 * alongside the best Wikipedia pageimage so anatomical component sections get crisp schemas.
 */
export async function fetchWebFigureCandidates(
  queries: WebFigureQuery[],
  options?: { maxCandidatesPerQuery?: number; concurrency?: number }
): Promise<WebFigureCandidate[]> {
  const maxPerQuery = Math.min(3, Math.max(1, options?.maxCandidatesPerQuery ?? 2));
  const concurrency = Math.min(3, Math.max(1, options?.concurrency ?? 3));
  const reservedKeys = new Set<string>();
  const allCandidates: WebFigureCandidate[] = [];
  let seq = 1;

  const processOne = async (q: WebFigureQuery): Promise<WebFigureCandidate[]> => {
    const rawHits: RawWikiThumb[] = [];
    const localSeen = new Set<string>();
    const pushUnique = (hit: RawWikiThumb | null) => {
      if (!hit) return;
      const key = canonicalImageKey(hit.url);
      if (localSeen.has(key) || reservedKeys.has(key)) return;
      localSeen.add(key);
      rawHits.push(hit);
    };

    const commonsSearch = (q.commonsQuery || q.wikiTitleEn || q.wikiTitleFr || '').trim();
    const shouldQueryCommonsUpfront = Boolean(q.preferDiagram && commonsSearch);

    const [frHit, enHit, upfrontCommons] = await Promise.all([
      q.wikiTitleFr ? lookupWikipediaPageImage('fr', q.wikiTitleFr) : Promise.resolve(null),
      q.wikiTitleEn ? lookupWikipediaPageImage('en', q.wikiTitleEn) : Promise.resolve(null),
      shouldQueryCommonsUpfront ? searchWikimediaCommons(commonsSearch, 4) : Promise.resolve([]),
    ]);

    if (q.preferDiagram && upfrontCommons.length > 0) {
      // Mix French Wikipedia + labeled Commons diagram + English Wikipedia so vision judge picks the cleanest schema
      pushUnique(frHit);
      pushUnique(upfrontCommons[0]);
      pushUnique(enHit);
      for (const h of upfrontCommons.slice(1)) pushUnique(h);
    } else {
      pushUnique(frHit);
      pushUnique(enHit);
      for (const h of upfrontCommons) pushUnique(h);
    }

    // Supplement from Wikimedia Commons if we still don't have enough distinct hits
    if (rawHits.length < maxPerQuery && !shouldQueryCommonsUpfront && commonsSearch) {
      const hits = await searchWikimediaCommons(commonsSearch, 5);
      for (const h of hits) {
        pushUnique(h);
        if (rawHits.length >= maxPerQuery + 2) break;
      }
    }

    // Simplified keyword retry on Commons if primary queries returned 0 hits
    if (rawHits.length === 0) {
      const fallbackTerms = simplifyQueryWords(
        `${q.wikiTitleEn || ''} ${q.wikiTitleFr || ''} ${q.commonsQuery || ''}`
      );
      if (fallbackTerms) {
        const hits = await searchWikimediaCommons(fallbackTerms, 5);
        for (const h of hits) {
          pushUnique(h);
          if (rawHits.length >= maxPerQuery + 2) break;
        }
      }
    }

    const picked: WebFigureCandidate[] = [];
    for (const hit of rawHits) {
      if (picked.length >= maxPerQuery) break;
      const key = canonicalImageKey(hit.url);
      if (reservedKeys.has(key)) continue;
      // Reserve synchronously before awaiting network to prevent concurrent duplicate downloads
      reservedKeys.add(key);
      const dataUrl = await downloadAndCompressWikiImage(hit.url);
      if (!dataUrl) {
        reservedKeys.delete(key);
        continue;
      }
      const base64 = dataUrl.replace(/^data:image\/jpeg;base64,/, '');
      picked.push({
        candidateId: `cand_${seq++}`,
        sectionIndex: q.sectionIndex,
        sourceKey: key,
        title: hit.title,
        origin: hit.origin,
        exactMatch: hit.exactMatch,
        caption: q.caption,
        dataUrl,
        base64,
      });
    }
    return picked;
  };

  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, queries.length) }, async () => {
    while (cursor < queries.length) {
      const idx = cursor++;
      const res = await processOne(queries[idx]);
      allCandidates.push(...res);
    }
  });

  await Promise.all(workers);
  return allCandidates;
}
