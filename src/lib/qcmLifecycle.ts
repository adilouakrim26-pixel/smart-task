import type { LessonDocument, ModuleItem, QcmDocument } from '../types/cahier';

export const QCM_TTL_MS = 24 * 60 * 60 * 1000;
export const MODULE_QCM_LESSON_TITLE_PREFIX = 'Module : ';
export const MODULE_QCM_TITLE_PREFIX = 'Examen Module — ';

function extractTimestampMs(val: unknown): number | null {
  if (!val) return null;
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return val > 1e12 ? val : val * 1000;
  }
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (typeof val === 'object') {
    const v = val as { seconds?: number; _seconds?: number; toMillis?: () => number };
    if (typeof v.toMillis === 'function') {
      const ms = v.toMillis();
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    if (typeof v.seconds === 'number' && Number.isFinite(v.seconds)) {
      return v.seconds * 1000;
    }
    if (typeof v._seconds === 'number' && Number.isFinite(v._seconds)) {
      return v._seconds * 1000;
    }
  }
  return null;
}

/**
 * Computes the creation epoch in milliseconds using `createdAt`, `updatedAt`,
 * or the `qcm_<epochMs>` ID fallback. Defaults to `Date.now()` for pending offline writes.
 */
export function getQcmCreatedAtMs(qcm: Pick<QcmDocument, 'id' | 'createdAt' | 'updatedAt'>): number {
  const fromCreated = extractTimestampMs(qcm.createdAt);
  if (fromCreated !== null) return fromCreated;

  const fromUpdated = extractTimestampMs(qcm.updatedAt);
  if (fromUpdated !== null) return fromUpdated;

  const idMatch = (qcm.id || '').match(/^qcm_(\d{13})/);
  if (idMatch) {
    const ms = Number(idMatch[1]);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }

  return Date.now();
}

export function getQcmRemainingMs(
  qcm: Pick<QcmDocument, 'id' | 'createdAt' | 'updatedAt'>,
  nowMs = Date.now()
): number {
  const createdMs = getQcmCreatedAtMs(qcm);
  return Math.max(0, createdMs + QCM_TTL_MS - nowMs);
}

export function isQcmPermanent(qcm: Pick<QcmDocument, 'id'>): boolean {
  const id = qcm.id || '';
  return id.startsWith('qcm_bank_') || id.startsWith('qcm_perm_');
}

export function isQcmExpired(
  qcm: Pick<QcmDocument, 'id' | 'createdAt' | 'updatedAt'>,
  nowMs = Date.now()
): boolean {
  if (isQcmPermanent(qcm)) return false;
  return getQcmRemainingMs(qcm, nowMs) <= 0;
}

export function formatQcmRemainingTime(
  qcm: Pick<QcmDocument, 'id' | 'createdAt' | 'updatedAt'>,
  nowMs = Date.now()
): string {
  if (isQcmPermanent(qcm)) return 'Permanent';
  const remMs = getQcmRemainingMs(qcm, nowMs);
  if (remMs <= 0) return 'Expiré';

  const totalMinutes = Math.ceil(remMs / 60_000);
  if (totalMinutes < 60) {
    return totalMinutes <= 1 ? 'Expire dans < 1 min' : `Expire dans ${totalMinutes} min`;
  }

  const hours = Math.floor(remMs / 3_600_000);
  const mins = Math.floor((remMs % 3_600_000) / 60_000);
  return mins > 0
    ? `Expire dans ${hours}h ${String(mins).padStart(2, '0')}m`
    : `Expire dans ${hours}h`;
}

export function isModuleWideQcm(qcm: Pick<QcmDocument, 'lessonTitle' | 'title'>): boolean {
  const lt = (qcm.lessonTitle || '').trim();
  const tt = (qcm.title || '').trim();
  return lt.startsWith(MODULE_QCM_LESSON_TITLE_PREFIX) || tt.startsWith(MODULE_QCM_TITLE_PREFIX);
}

export function resolveLessonModuleId(
  lesson: LessonDocument | undefined | null,
  modules: ModuleItem[]
): string {
  if (!lesson) return '__other__';
  if (lesson.moduleId && modules.some((m) => m.id === lesson.moduleId)) {
    return lesson.moduleId;
  }
  const subj = (lesson.subject || '').trim().toLowerCase();
  const bySubj = modules.find((m) => m.name.trim().toLowerCase() === subj);
  return bySubj?.id || '__other__';
}

export function resolveQcmModuleId(
  qcm: QcmDocument,
  lessons: LessonDocument[],
  modules: ModuleItem[]
): string {
  const anchorLesson = lessons.find((l) => l.id === qcm.lessonId);
  if (anchorLesson) {
    return resolveLessonModuleId(anchorLesson, modules);
  }
  if (isModuleWideQcm(qcm)) {
    const rawModName = (qcm.lessonTitle || '')
      .replace(/^Module\s*:\s*/i, '')
      .trim()
      .toLowerCase();
    const matched = modules.find((m) => m.name.trim().toLowerCase() === rawModName);
    if (matched) return matched.id;
  }
  return '__other__';
}
