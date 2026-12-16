import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import { getUtf8ByteLength } from './apiClient';
import { commitOfflineSafe, db, handleFirestoreError, OperationType } from './firebase';
import { saveCachedZipAttempts, type CachedZipAttemptEntry } from './offlineCache';
import { toSafeFirestoreZipId } from './zipLessonImporter';
import type { StoredZipLesson, ZipQuestion, ZipSchemaItem } from '../types/zipLesson';

// 360,000 raw bytes -> 480,000 exact Base64 chars (< 600,000 rule maxLength & < 1 MiB doc limit)
const PDF_CHUNK_RAW_BYTES = 360_000;
const MAX_PDF_CHUNKS = 60;
const MAX_ZIP_PARENT_DOC_BYTES = 850_000;
const BATCH_CHUNK_OPS = 10;

export interface FirestoreZipLessonDoc {
  roomId: string;
  zipId: string;
  moduleId: string;
  module: string;
  titre: string;
  matiere: string;
  lessonFileName: string;
  schemas: ZipSchemaItem[];
  questions: ZipQuestion[];
  schemaCount: number;
  questionCount: number;
  pdfByteLength: number;
  pdfChunkCount: number;
  pdfSha256: string;
  fileSizeBytes: number;
  createdBy: string;
  creatorName: string;
  importedAt: number;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

function timestampToMs(val: unknown, fallback: number): number {
  if (!val) return fallback;
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'object' && val !== null && 'toMillis' in val) {
    const fn = (val as { toMillis?: () => number }).toMillis;
    if (typeof fn === 'function') {
      try {
        return fn.call(val);
      } catch {
        return fallback;
      }
    }
  }
  return fallback;
}

export async function computeArrayBufferSha256(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(digest);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Deterministic 64-char hex fallback when crypto.subtle is unavailable
  const bytes = new Uint8Array(buffer);
  const words = new Uint32Array(8);
  for (let i = 0; i < words.length; i++) {
    words[i] = 0x811c9dc5 ^ (i * 0x9e3779b9);
  }
  for (let i = 0; i < bytes.length; i++) {
    const slot = i & 7;
    words[slot] = Math.imul(words[slot] ^ bytes[i], 0x01000193) >>> 0;
  }
  return Array.from(words, (w) => w.toString(16).padStart(8, '0')).join('');
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const SLICE = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += SLICE) {
    const sub = bytes.subarray(i, Math.min(i + SLICE, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodePdfToBase64Chunks(buffer: ArrayBuffer): string[] {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < 16) {
    throw new Error('Le document PDF est vide ou invalide.');
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += PDF_CHUNK_RAW_BYTES) {
    const slice = bytes.subarray(offset, Math.min(offset + PDF_CHUNK_RAW_BYTES, bytes.byteLength));
    chunks.push(uint8ArrayToBase64(slice));
  }
  if (chunks.length > MAX_PDF_CHUNKS) {
    throw new Error(
      'Ce fichier PDF dépasse la limite de synchronisation du salon (maximum ~20 Mo).'
    );
  }
  return chunks;
}

export function decodeBase64ChunksToArrayBuffer(
  chunks: { chunkIndex: number; dataBase64: string }[],
  expectedChunkCount?: number,
  expectedByteLength?: number
): ArrayBuffer {
  if (!chunks.length) {
    throw new Error('Aucun morceau PDF trouvé dans le salon.');
  }
  const sorted = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  if (
    typeof expectedChunkCount === 'number' &&
    expectedChunkCount > 0 &&
    sorted.length < expectedChunkCount
  ) {
    throw new Error('Le téléchargement du PDF est incomplet.');
  }
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].chunkIndex !== i) {
      throw new Error('Le document PDF reçu est incomplet (morceau manquant).');
    }
  }

  const parts = sorted.map((c) => base64ToUint8Array(c.dataBase64));
  const totalBytes = parts.reduce((sum, p) => sum + p.byteLength, 0);
  if (
    typeof expectedByteLength === 'number' &&
    expectedByteLength > 0 &&
    totalBytes !== expectedByteLength
  ) {
    throw new Error('La taille du PDF téléchargé ne correspond pas à la version partagée.');
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return combined.buffer;
}

export function zipDocToPartialLesson(
  docId: string,
  data: FirestoreZipLessonDoc,
  existingLocal?: StoredZipLesson | null
): StoredZipLesson {
  const updatedMs = timestampToMs(data.updatedAt, data.importedAt || Date.now());
  const hasMatchingLocalPdf =
    Boolean(existingLocal) &&
    existingLocal!.pdfData instanceof ArrayBuffer &&
    existingLocal!.pdfData.byteLength > 0 &&
    existingLocal!.pdfSha256 === data.pdfSha256;

  return {
    id: data.zipId || docId,
    roomId: data.roomId,
    titre: data.titre,
    matiere: data.matiere,
    ...(data.module ? { module: data.module } : {}),
    ...(data.moduleId ? { moduleId: data.moduleId } : {}),
    lessonFileName: data.lessonFileName,
    pdfData: hasMatchingLocalPdf ? existingLocal!.pdfData : new ArrayBuffer(0),
    pdfByteLength: data.pdfByteLength,
    pdfChunkCount: data.pdfChunkCount,
    pdfSha256: data.pdfSha256,
    schemas: Array.isArray(data.schemas) ? data.schemas : [],
    questions: Array.isArray(data.questions) ? data.questions : [],
    fileSizeBytes: Number.isFinite(data.fileSizeBytes) ? data.fileSizeBytes : data.pdfByteLength,
    importedAt: Number.isFinite(data.importedAt) ? data.importedAt : updatedMs,
    updatedAt: updatedMs,
    syncedAt: Date.now(),
    syncPending: false,
    isDownloadingPdf: !hasMatchingLocalPdf,
    createdBy: data.createdBy,
    creatorName: data.creatorName,
  };
}

export async function uploadZipLessonToRoom(
  roomId: string,
  user: User,
  lesson: StoredZipLesson
): Promise<StoredZipLesson> {
  const safeZipId = toSafeFirestoreZipId(lesson.id);
  const safeModuleId = (lesson.moduleId || '').slice(0, 128);
  const pdfSha256 = lesson.pdfSha256 || (await computeArrayBufferSha256(lesson.pdfData));
  const creatorName = (user.displayName || 'Étudiant').trim().slice(0, 120) || 'Étudiant';

  if (!(lesson.pdfData instanceof ArrayBuffer) || lesson.pdfData.byteLength < 16) {
    throw new Error('Le PDF de cette leçon est manquant ou vide.');
  }

  const base64Chunks = encodePdfToBase64Chunks(lesson.pdfData);
  const schemas = lesson.schemas.slice(0, 30);
  const questions = lesson.questions.slice(0, 300);

  if (questions.length === 0) {
    throw new Error('La leçon doit contenir au moins une question QCM.');
  }

  const parentFields = {
    roomId,
    zipId: safeZipId,
    moduleId: safeModuleId,
    module: (lesson.module || '').slice(0, 120),
    titre: lesson.titre.slice(0, 200),
    matiere: lesson.matiere.slice(0, 120),
    lessonFileName: (lesson.lessonFileName || 'lesson.pdf').slice(0, 255),
    schemas,
    questions,
    schemaCount: schemas.length,
    questionCount: questions.length,
    pdfByteLength: lesson.pdfData.byteLength,
    pdfChunkCount: base64Chunks.length,
    pdfSha256,
    fileSizeBytes: Math.min(30_000_000, Math.max(0, Math.round(lesson.fileSizeBytes || lesson.pdfData.byteLength))),
    createdBy: lesson.createdBy || user.uid,
    creatorName,
    importedAt: Math.max(0, Math.round(lesson.importedAt || Date.now())),
  };

  if (getUtf8ByteLength(parentFields) > MAX_ZIP_PARENT_DOC_BYTES) {
    throw new Error(
      'Les schémas SVG ou questions de ce ZIP dépassent la taille autorisée (850 Ko) pour la synchronisation.'
    );
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      ...lesson,
      id: safeZipId,
      roomId,
      moduleId: safeModuleId,
      pdfByteLength: lesson.pdfData.byteLength,
      pdfChunkCount: base64Chunks.length,
      pdfSha256,
      syncPending: true,
      isDownloadingPdf: false,
      createdBy: lesson.createdBy || user.uid,
      creatorName,
    };
  }

  const zipRef = doc(db, 'rooms', roomId, 'zipLessons', safeZipId);
  const path = `rooms/${roomId}/zipLessons/${safeZipId}`;

  try {
    const existingSnap = await getDoc(zipRef);
    const existingData = existingSnap.exists()
      ? (existingSnap.data() as Partial<FirestoreZipLessonDoc>)
      : null;

    const needsPdfUpload =
      !existingData ||
      existingData.pdfSha256 !== pdfSha256 ||
      existingData.pdfChunkCount !== base64Chunks.length;

    if (needsPdfUpload) {
      const existingChunksMap = new Map<string, boolean>();
      if (existingSnap.exists()) {
        const chunkSnap = await getDocs(
          query(collection(db, 'rooms', roomId, 'zipLessons', safeZipId, 'pdfChunks'), limit(MAX_PDF_CHUNKS))
        );
        for (const d of chunkSnap.docs) {
          existingChunksMap.set(d.id, true);
        }
      }

      // Write PDF chunks BEFORE parent metadata doc so partners never receive an incomplete ZIP
      for (let start = 0; start < base64Chunks.length; start += BATCH_CHUNK_OPS) {
        const batch = writeBatch(db);
        const end = Math.min(start + BATCH_CHUNK_OPS, base64Chunks.length);
        for (let idx = start; idx < end; idx++) {
          const chunkId = String(idx);
          const chunkRef = doc(db, 'rooms', roomId, 'zipLessons', safeZipId, 'pdfChunks', chunkId);
          if (existingChunksMap.has(chunkId)) {
            batch.update(chunkRef, {
              totalChunks: base64Chunks.length,
              dataBase64: base64Chunks[idx],
              createdAt: serverTimestamp(),
            });
          } else {
            batch.set(chunkRef, {
              roomId,
              zipId: safeZipId,
              chunkIndex: idx,
              totalChunks: base64Chunks.length,
              dataBase64: base64Chunks[idx],
              createdBy: user.uid,
              createdAt: serverTimestamp(),
            });
          }
        }
        await batch.commit();
      }

      // Clean up any leftover chunks if a replacement PDF has fewer chunks
      const staleIds = Array.from(existingChunksMap.keys()).filter((k) => {
        const num = Number(k);
        return !Number.isInteger(num) || num >= base64Chunks.length;
      });
      for (let start = 0; start < staleIds.length; start += BATCH_CHUNK_OPS) {
        const batch = writeBatch(db);
        for (const staleId of staleIds.slice(start, start + BATCH_CHUNK_OPS)) {
          batch.delete(doc(db, 'rooms', roomId, 'zipLessons', safeZipId, 'pdfChunks', staleId));
        }
        await batch.commit();
      }
    }

    if (existingSnap.exists()) {
      await updateDoc(zipRef, {
        moduleId: safeModuleId,
        module: parentFields.module,
        titre: parentFields.titre,
        matiere: parentFields.matiere,
        lessonFileName: parentFields.lessonFileName,
        schemas: parentFields.schemas,
        questions: parentFields.questions,
        schemaCount: parentFields.schemaCount,
        questionCount: parentFields.questionCount,
        pdfByteLength: parentFields.pdfByteLength,
        pdfChunkCount: parentFields.pdfChunkCount,
        pdfSha256: parentFields.pdfSha256,
        fileSizeBytes: parentFields.fileSizeBytes,
        importedAt: parentFields.importedAt,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(zipRef, {
        ...parentFields,
        createdBy: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    return {
      ...lesson,
      id: safeZipId,
      roomId,
      moduleId: safeModuleId,
      pdfByteLength: lesson.pdfData.byteLength,
      pdfChunkCount: base64Chunks.length,
      pdfSha256,
      syncedAt: Date.now(),
      syncPending: false,
      isDownloadingPdf: false,
      createdBy: existingData?.createdBy || user.uid,
      creatorName: existingData?.creatorName || creatorName,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function updateZipLessonModuleInRoom(
  roomId: string,
  zipId: string,
  moduleId: string
): Promise<void> {
  const safeZipId = toSafeFirestoreZipId(zipId);
  const path = `rooms/${roomId}/zipLessons/${safeZipId}`;
  try {
    await commitOfflineSafe(
      updateDoc(doc(db, 'rooms', roomId, 'zipLessons', safeZipId), {
        moduleId: moduleId.slice(0, 128),
        updatedAt: serverTimestamp(),
      })
    );
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }
}

function sanitizeZipQuestions(rawList: ZipQuestion[]): ZipQuestion[] {
  return rawList.slice(0, 300).map((q) => ({
    q: (q.q || '').trim(),
    options: Array.isArray(q.options) ? q.options.map((o) => String(o || '').trim()).filter(Boolean) : [],
    correct: Number.isInteger(q.correct) && q.correct >= 0 ? q.correct : 0,
    difficulty: q.difficulty === 'facile' || q.difficulty === 'difficile' ? q.difficulty : 'moyen',
    explication: typeof q.explication === 'string' ? q.explication.trim() : '',
  }));
}

export async function updateZipLessonQuestionsInRoom(
  roomId: string,
  user: User,
  lesson: StoredZipLesson,
  nextQuestions: ZipQuestion[]
): Promise<StoredZipLesson> {
  const safeZipId = toSafeFirestoreZipId(lesson.id);
  const questions = sanitizeZipQuestions(nextQuestions);
  if (questions.length === 0) {
    throw new Error('La leçon doit contenir au moins une question QCM.');
  }

  if (getUtf8ByteLength({ questions }) > MAX_ZIP_PARENT_DOC_BYTES) {
    throw new Error(
      'Le nombre total de questions dépasse la taille autorisée pour la synchronisation.'
    );
  }

  const updatedLesson: StoredZipLesson = {
    ...lesson,
    id: safeZipId,
    roomId,
    questions,
    updatedAt: Date.now(),
  };

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      ...updatedLesson,
      syncPending: true,
    };
  }

  const zipRef = doc(db, 'rooms', roomId, 'zipLessons', safeZipId);
  const path = `rooms/${roomId}/zipLessons/${safeZipId}`;
  try {
    const snap = await getDoc(zipRef);
    if (!snap.exists()) {
      // If this ZIP only existed locally in IndexedDB, upload the full ZIP (PDF + questions) now
      if (updatedLesson.pdfData instanceof ArrayBuffer && updatedLesson.pdfData.byteLength >= 16) {
        return await uploadZipLessonToRoom(roomId, user, updatedLesson);
      }
      return {
        ...updatedLesson,
        syncPending: true,
      };
    }

    await commitOfflineSafe(
      updateDoc(zipRef, {
        questions,
        questionCount: questions.length,
        updatedAt: serverTimestamp(),
      })
    );
    return {
      ...updatedLesson,
      syncPending: false,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    return updatedLesson;
  }
}

export async function deleteZipLessonFromRoom(roomId: string, zipId: string): Promise<void> {
  const safeZipId = toSafeFirestoreZipId(zipId);
  const path = `rooms/${roomId}/zipLessons/${safeZipId}`;
  try {
    const chunkSnap = await getDocs(
      query(collection(db, 'rooms', roomId, 'zipLessons', safeZipId, 'pdfChunks'), limit(MAX_PDF_CHUNKS))
    );
    const chunkDocs = chunkSnap.docs;
    for (let start = 0; start < chunkDocs.length; start += BATCH_CHUNK_OPS) {
      const batch = writeBatch(db);
      for (const d of chunkDocs.slice(start, start + BATCH_CHUNK_OPS)) {
        batch.delete(d.ref);
      }
      await commitOfflineSafe(batch.commit());
    }
    await commitOfflineSafe(deleteDoc(doc(db, 'rooms', roomId, 'zipLessons', safeZipId)));
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      handleFirestoreError(err, OperationType.DELETE, path);
    }
  }
}

export async function downloadZipLessonPdfFromRoom(
  roomId: string,
  zipId: string,
  expectedChunkCount?: number,
  expectedByteLength?: number
): Promise<ArrayBuffer> {
  const safeZipId = toSafeFirestoreZipId(zipId);
  const path = `rooms/${roomId}/zipLessons/${safeZipId}/pdfChunks`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'rooms', roomId, 'zipLessons', safeZipId, 'pdfChunks'),
        orderBy('chunkIndex', 'asc'),
        limit(MAX_PDF_CHUNKS)
      )
    );
    const rows = snap.docs.map((d) => {
      const data = d.data() as { chunkIndex?: number; dataBase64?: string };
      return {
        chunkIndex: Number(data.chunkIndex ?? d.id),
        dataBase64: typeof data.dataBase64 === 'string' ? data.dataBase64 : '',
      };
    });
    return decodeBase64ChunksToArrayBuffer(rows, expectedChunkCount, expectedByteLength);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

// --- Real-time ZIP Quiz Attempt & Score Synchronization ---

export type ZipAttemptDocument = CachedZipAttemptEntry;

function parseZipAttemptSnapshotDoc(
  d: { id: string; data: () => Record<string, unknown> },
  roomId: string,
  safeZipId: string
): ZipAttemptDocument {
  const raw = d.data();
  const rawAnswers =
    raw.answers && typeof raw.answers === 'object' && !Array.isArray(raw.answers)
      ? (raw.answers as Record<string, unknown>)
      : {};
  const answers: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawAnswers)) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) {
      answers[k] = v;
    }
  }
  return {
    id: d.id,
    roomId: typeof raw.roomId === 'string' ? raw.roomId : roomId,
    zipId: typeof raw.zipId === 'string' ? raw.zipId : safeZipId,
    userId: typeof raw.userId === 'string' ? raw.userId : d.id,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : 'Étudiant',
    answers,
    answeredCount: typeof raw.answeredCount === 'number' ? raw.answeredCount : Object.keys(answers).length,
    score: typeof raw.score === 'number' ? raw.score : 0,
    totalQuestions: typeof raw.totalQuestions === 'number' && raw.totalQuestions >= 1 ? raw.totalQuestions : 1,
    submitted: Boolean(raw.submitted),
    updatedAtMs: timestampToMs(raw.updatedAt, Date.now()),
  };
}

export async function syncZipAttemptToRoom(params: {
  roomId: string;
  zipId: string;
  userId: string;
  displayName: string;
  answers: Record<string, number>;
  score: number;
  totalQuestions: number;
  submitted: boolean;
}): Promise<void> {
  const { roomId, zipId, userId, displayName, answers, score, totalQuestions, submitted } = params;
  if (!roomId || !zipId || !userId) return;

  const safeZipId = toSafeFirestoreZipId(zipId);
  const safeDisplayName = (displayName || 'Étudiant').trim().slice(0, 120) || 'Étudiant';
  const cleanAnswers: Record<string, number> = {};
  for (const [k, v] of Object.entries(answers || {})) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) {
      cleanAnswers[String(k)] = v;
    }
  }
  const safeTotal = Math.max(1, Math.min(300, Math.round(totalQuestions)));
  const safeAnswered = Math.max(0, Math.min(300, Object.keys(cleanAnswers).length));
  const safeScore = Math.max(0, Math.min(300, Math.round(score)));

  const zipRef = doc(db, 'rooms', roomId, 'zipLessons', safeZipId);
  const attemptRef = doc(db, 'rooms', roomId, 'zipLessons', safeZipId, 'attempts', userId);
  const path = `rooms/${roomId}/zipLessons/${safeZipId}/attempts/${userId}`;

  try {
    // Only write if parent ZIP document exists in Firestore (rules require exists(zipRef))
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      const parentSnap = await getDoc(zipRef);
      if (!parentSnap.exists()) return;
    }

    const existingSnap = await getDoc(attemptRef);
    if (existingSnap.exists()) {
      const existingData = existingSnap.data() as { submitted?: boolean };
      // Terminal lock on submitted == true (retake deletes the doc first)
      if (existingData.submitted) return;
      await commitOfflineSafe(
        updateDoc(attemptRef, {
          displayName: safeDisplayName,
          answers: cleanAnswers,
          answeredCount: safeAnswered,
          score: safeScore,
          totalQuestions: safeTotal,
          submitted,
          updatedAt: serverTimestamp(),
        })
      );
    } else {
      await commitOfflineSafe(
        setDoc(attemptRef, {
          roomId,
          zipId: safeZipId,
          userId,
          displayName: safeDisplayName,
          answers: cleanAnswers,
          answeredCount: safeAnswered,
          score: safeScore,
          totalQuestions: safeTotal,
          submitted,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    }
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      console.warn(`ZIP attempt sync warning (${path}):`, err);
    }
  }
}

export async function deleteZipAttemptFromRoom(
  roomId: string,
  zipId: string,
  userId: string
): Promise<void> {
  if (!roomId || !zipId || !userId) return;
  const safeZipId = toSafeFirestoreZipId(zipId);
  const path = `rooms/${roomId}/zipLessons/${safeZipId}/attempts/${userId}`;
  try {
    await commitOfflineSafe(
      deleteDoc(doc(db, 'rooms', roomId, 'zipLessons', safeZipId, 'attempts', userId))
    );
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      console.warn(`ZIP attempt delete warning (${path}):`, err);
    }
  }
}

export function subscribeZipAttemptsInRoom(
  roomId: string,
  zipId: string,
  onUpdate: (attempts: ZipAttemptDocument[]) => void
): () => void {
  if (!roomId || !zipId) return () => {};
  const safeZipId = toSafeFirestoreZipId(zipId);
  const path = `rooms/${roomId}/zipLessons/${safeZipId}/attempts`;
  const q = query(collection(db, 'rooms', roomId, 'zipLessons', safeZipId, 'attempts'), limit(10));

  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) =>
        parseZipAttemptSnapshotDoc(d as { id: string; data: () => Record<string, unknown> }, roomId, safeZipId)
      );
      saveCachedZipAttempts(roomId, safeZipId, list);
      saveCachedZipAttempts(roomId, zipId, list);
      onUpdate(list);
    },
    (err) => {
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        console.warn(`ZIP attempts listener warning (${path}):`, err);
      }
    }
  );
}

export async function fetchZipAttemptsForRoomZip(
  roomId: string,
  zipId: string
): Promise<ZipAttemptDocument[]> {
  if (!roomId || !zipId) return [];
  const safeZipId = toSafeFirestoreZipId(zipId);
  const path = `rooms/${roomId}/zipLessons/${safeZipId}/attempts`;
  try {
    const snap = await getDocs(
      query(collection(db, 'rooms', roomId, 'zipLessons', safeZipId, 'attempts'), limit(10))
    );
    const list = snap.docs.map((d) =>
      parseZipAttemptSnapshotDoc(d as { id: string; data: () => Record<string, unknown> }, roomId, safeZipId)
    );
    saveCachedZipAttempts(roomId, safeZipId, list);
    saveCachedZipAttempts(roomId, zipId, list);
    return list;
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      console.warn(`ZIP attempts fetch warning (${path}):`, err);
    }
    return [];
  }
}
