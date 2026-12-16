import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type { CahierData, SourceStats } from '../src/types/cahier.ts';
import { FIRESTORE_CACHE_ENABLED, PROMPT_VERSION } from './aiConfig.ts';
import { recordCacheHit } from './aiAudit.ts';
import {
  firestoreCreateWithServerTimestamps,
  firestoreGetDoc,
  isFirestoreRestConfigured,
} from './firestoreRest.ts';

export interface CacheAuthContext {
  uid: string;
  idToken: string;
  getToken?: () => string;
}

const cacheAuthStorage = new AsyncLocalStorage<CacheAuthContext>();

/** Safe cap under Firestore's 1 MiB document limit */
const MAX_CACHE_DOCUMENT_BYTES = 840_000;

export function runWithCacheAuth<T>(
  auth: CacheAuthContext,
  fn: () => Promise<T>
): Promise<T> {
  return cacheAuthStorage.run(auth, fn);
}

export function getCurrentCacheAuth(): CacheAuthContext | undefined {
  return cacheAuthStorage.getStore();
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Combines PROMPT_VERSION with generation parameters so bumping PROMPT_VERSION
 * or switching detailLevel / customRules immediately invalidates prior cache keys.
 */
export function buildEffectivePromptVersion(params: {
  detailLevel: string;
  customRules?: string;
  subjectHint?: string;
  baseVersion?: string;
}): string {
  const base = (params.baseVersion || PROMPT_VERSION).trim() || 'v1';
  const parts = [base, params.detailLevel];
  const rulesTrimmed = (params.customRules || '').trim();
  if (rulesTrimmed) {
    parts.push(`r_${sha256Hex(rulesTrimmed).slice(0, 10)}`);
  }
  const subjTrimmed = (params.subjectHint || '').trim();
  if (subjTrimmed) {
    parts.push(`s_${sha256Hex(subjTrimmed.toLowerCase()).slice(0, 8)}`);
  }
  return parts.join(':').slice(0, 128);
}

export function computeFileTextHash(params: {
  extractedText: string;
  buffer: Buffer;
}): string {
  const normalizedText = (params.extractedText || '').replace(/\r\n/g, '\n').trim();
  if (normalizedText.replace(/\s+/g, '').length >= 80) {
    return sha256Hex(normalizedText);
  }
  return sha256Hex(params.buffer);
}

export function buildChunkCacheKey(params: {
  chunkText: string;
  promptVersion: string;
  modelId: string;
}): string {
  return sha256Hex(`${params.chunkText}${params.promptVersion}${params.modelId}`);
}

export function buildNotebookCacheKey(params: {
  fileTextHash: string;
  promptVersion: string;
  fileType: 'pdf' | 'pptx';
}): string {
  return sha256Hex(`${params.fileTextHash}${params.promptVersion}${params.fileType}`);
}

function utf8ByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function fitCahierForFirestoreCache(cahierData: CahierData): CahierData | null {
  if (!cahierData || !Array.isArray(cahierData.sections) || cahierData.sections.length === 0) {
    return null;
  }

  // Strip transient derived media if oversized, keeping full text + structure intact
  if (utf8ByteLength(cahierData) <= MAX_CACHE_DOCUMENT_BYTES) {
    return cahierData;
  }

  const sections = cahierData.sections.map((s) =>
    s.figures ? { ...s, figures: [...s.figures] } : { ...s }
  );
  let candidate: CahierData = { ...cahierData, sections };

  while (utf8ByteLength(candidate) > MAX_CACHE_DOCUMENT_BYTES) {
    let largestSecIdx = -1;
    let largestFigIdx = -1;
    let largestLen = 0;

    for (let si = 0; si < sections.length; si++) {
      const figs = sections[si].figures;
      if (!figs || figs.length === 0) continue;
      for (let fi = 0; fi < figs.length; fi++) {
        const len = (figs[fi].dataUrl || '').length;
        if (len > largestLen) {
          largestLen = len;
          largestSecIdx = si;
          largestFigIdx = fi;
        }
      }
    }

    if (largestSecIdx < 0 || largestFigIdx < 0) {
      break;
    }

    const targetFigs = sections[largestSecIdx].figures!;
    targetFigs.splice(largestFigIdx, 1);
    if (targetFigs.length === 0) {
      delete sections[largestSecIdx].figures;
    }
    candidate = { ...cahierData, sections };
  }

  if (utf8ByteLength(candidate) > MAX_CACHE_DOCUMENT_BYTES) {
    return null;
  }
  return candidate;
}

function canUseCache(): CacheAuthContext | null {
  if (!FIRESTORE_CACHE_ENABLED) return null;
  if (!isFirestoreRestConfigured()) return null;
  const ctx = getCurrentCacheAuth();
  if (!ctx || !ctx.uid) return null;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(ctx.uid)) return null;
  const freshToken = (ctx.getToken?.() || ctx.idToken || '').trim();
  if (!freshToken) return null;
  return { uid: ctx.uid, idToken: freshToken };
}

interface StoredChunkCacheDoc {
  ownerId: string;
  cacheKey: string;
  chunkTextHash: string;
  promptVersion: string;
  modelId: string;
  cahierData: CahierData;
}

interface StoredNotebookCacheDoc {
  ownerId: string;
  cacheKey: string;
  fileTextHash: string;
  promptVersion: string;
  detailLevel: string;
  fileType: 'pdf' | 'pptx';
  cahierData: CahierData;
  sourceStats: SourceStats;
}

export async function getCachedChunkResult(params: {
  chunkText: string;
  promptVersion: string;
  modelIds: string[];
}): Promise<{ cahierData: CahierData; modelId: string; cacheKey: string } | null> {
  const auth = canUseCache();
  if (!auth || !params.chunkText) return null;

  const uniqueModels = Array.from(
    new Set(params.modelIds.map((m) => m.trim()).filter(Boolean))
  );

  for (const modelId of uniqueModels) {
    const cacheKey = buildChunkCacheKey({
      chunkText: params.chunkText,
      promptVersion: params.promptVersion,
      modelId,
    });
    const docPath = `users/${auth.uid}/chunkCache/${cacheKey}`;
    const stored = await firestoreGetDoc<StoredChunkCacheDoc>({
      idToken: auth.idToken,
      docPath,
    });
    if (
      stored &&
      stored.cacheKey === cacheKey &&
      stored.promptVersion === params.promptVersion &&
      stored.cahierData &&
      Array.isArray(stored.cahierData.sections) &&
      stored.cahierData.sections.length > 0
    ) {
      recordCacheHit('chunk');
      console.log(
        `[CACHE HIT: chunk] key=${cacheKey.slice(0, 12)} model=${modelId} promptVersion=${params.promptVersion}`
      );
      return {
        cahierData: stored.cahierData,
        modelId,
        cacheKey,
      };
    }
  }
  return null;
}

export async function saveCachedChunkResult(params: {
  chunkText: string;
  promptVersion: string;
  modelId: string;
  cahierData: CahierData;
}): Promise<boolean> {
  const auth = canUseCache();
  if (!auth || !params.chunkText) return false;

  const trimmedCahier = fitCahierForFirestoreCache(params.cahierData);
  if (!trimmedCahier) return false;

  const modelId = params.modelId.trim().slice(0, 128) || 'unknown';
  const promptVersion = params.promptVersion.trim().slice(0, 128) || 'v1';
  const cacheKey = buildChunkCacheKey({
    chunkText: params.chunkText,
    promptVersion,
    modelId,
  });
  const chunkTextHash = sha256Hex(params.chunkText);
  const docPath = `users/${auth.uid}/chunkCache/${cacheKey}`;

  const saved = await firestoreCreateWithServerTimestamps({
    idToken: auth.idToken,
    docPath,
    fields: {
      ownerId: auth.uid,
      cacheKey,
      chunkTextHash,
      promptVersion,
      modelId,
      cahierData: trimmedCahier,
    },
  });
  if (saved) {
    console.log(
      `[CACHE WRITE: chunk] key=${cacheKey.slice(0, 12)} model=${modelId} promptVersion=${promptVersion}`
    );
  }
  return saved;
}

export async function getCachedNotebookResult(params: {
  fileTextHash: string;
  promptVersion: string;
  fileType: 'pdf' | 'pptx';
}): Promise<{ cahierData: CahierData; sourceStats: SourceStats; cacheKey: string } | null> {
  const auth = canUseCache();
  if (!auth || !params.fileTextHash) return null;

  const cacheKey = buildNotebookCacheKey(params);
  const docPath = `users/${auth.uid}/notebookCache/${cacheKey}`;
  const stored = await firestoreGetDoc<StoredNotebookCacheDoc>({
    idToken: auth.idToken,
    docPath,
  });

  if (
    stored &&
    stored.cacheKey === cacheKey &&
    stored.promptVersion === params.promptVersion &&
    stored.cahierData &&
    Array.isArray(stored.cahierData.sections) &&
    stored.cahierData.sections.length > 0 &&
    stored.sourceStats
  ) {
    recordCacheHit('notebook');
    console.log(
      `[CACHE HIT: notebook] key=${cacheKey.slice(0, 12)} fileHash=${params.fileTextHash.slice(0, 12)} promptVersion=${params.promptVersion}`
    );
    return {
      cahierData: stored.cahierData,
      sourceStats: stored.sourceStats,
      cacheKey,
    };
  }
  return null;
}

export async function saveCachedNotebookResult(params: {
  fileTextHash: string;
  promptVersion: string;
  detailLevel: string;
  fileType: 'pdf' | 'pptx';
  cahierData: CahierData;
  sourceStats: SourceStats;
}): Promise<boolean> {
  const auth = canUseCache();
  if (!auth || !params.fileTextHash) return false;

  const trimmedCahier = fitCahierForFirestoreCache(params.cahierData);
  if (!trimmedCahier) return false;

  const promptVersion = params.promptVersion.trim().slice(0, 128) || 'v1';
  const cacheKey = buildNotebookCacheKey({
    fileTextHash: params.fileTextHash,
    promptVersion,
    fileType: params.fileType,
  });
  const docPath = `users/${auth.uid}/notebookCache/${cacheKey}`;

  const saved = await firestoreCreateWithServerTimestamps({
    idToken: auth.idToken,
    docPath,
    fields: {
      ownerId: auth.uid,
      cacheKey,
      fileTextHash: params.fileTextHash,
      promptVersion,
      detailLevel: params.detailLevel,
      fileType: params.fileType,
      cahierData: trimmedCahier,
      sourceStats: params.sourceStats,
    },
  });
  if (saved) {
    console.log(
      `[CACHE WRITE: notebook] key=${cacheKey.slice(0, 12)} fileHash=${params.fileTextHash.slice(0, 12)} promptVersion=${promptVersion}`
    );
  }
  return saved;
}
