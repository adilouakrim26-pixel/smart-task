import type {
  LessonDocument,
  ModuleItem,
  QcmAttemptDocument,
  QcmDocument,
  RoomMember,
  StudyRoom,
} from '../types/cahier';

export interface CachedRoomBundle {
  room: StudyRoom | null;
  members: RoomMember[];
  modules: ModuleItem[];
  lessons: LessonDocument[];
  qcms: QcmDocument[];
  savedAt: number;
}

const PREFIX = 'mc_offline_v1';

function safeReadJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function stripHeavyFigures(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const bundle = value as Partial<CachedRoomBundle>;
  if (!Array.isArray(bundle.lessons)) return value;
  return {
    ...bundle,
    lessons: bundle.lessons.map((lesson) => {
      const sections = lesson?.cahierData?.sections;
      if (!Array.isArray(sections)) return lesson;
      return {
        ...lesson,
        cahierData: {
          ...lesson.cahierData,
          sections: sections.map((sec) => {
            if (!sec.figures || sec.figures.length === 0) return sec;
            const { figures: _omitted, ...rest } = sec;
            return rest;
          }),
        },
      };
    }),
  };
}

function safeWriteJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Prune older attempt caches if storage quota is tight, then retry once
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(`${PREFIX}_attempts_`)) {
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Final fallback: keep full text offline even when base64 figures exceed ~5 MB localStorage
      // (Firestore IndexedDB persistentLocalCache still holds full figure images offline)
      try {
        localStorage.setItem(key, JSON.stringify(stripHeavyFigures(value)));
      } catch {
        // Ignore storage quota errors gracefully
      }
    }
  }
}

export function getCachedActiveRoomId(uid: string): string {
  try {
    return localStorage.getItem(`${PREFIX}_active_room_${uid}`) || '';
  } catch {
    return '';
  }
}

export function setCachedActiveRoomId(uid: string, roomId: string): void {
  try {
    if (roomId) {
      localStorage.setItem(`${PREFIX}_active_room_${uid}`, roomId);
    } else {
      localStorage.removeItem(`${PREFIX}_active_room_${uid}`);
    }
  } catch {
    // Ignore storage errors
  }
}

export function getCachedRooms(uid: string): StudyRoom[] {
  return safeReadJson<StudyRoom[]>(`${PREFIX}_rooms_${uid}`) || [];
}

export function saveCachedRooms(uid: string, rooms: StudyRoom[]): void {
  safeWriteJson(`${PREFIX}_rooms_${uid}`, rooms);
}

const roomBundleMemoryCache = new Map<string, CachedRoomBundle>();
const roomBundleFlushTimers = new Map<string, number>();

function flushRoomBundleToStorage(roomId: string): void {
  const timer = roomBundleFlushTimers.get(roomId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    roomBundleFlushTimers.delete(roomId);
  }
  const bundle = roomBundleMemoryCache.get(roomId);
  if (!bundle) return;
  safeWriteJson(`${PREFIX}_room_${roomId}`, bundle);
}

if (typeof window !== 'undefined') {
  const flushAllPendingRoomBundles = () => {
    for (const rId of Array.from(roomBundleFlushTimers.keys())) {
      flushRoomBundleToStorage(rId);
    }
  };
  window.addEventListener('pagehide', flushAllPendingRoomBundles);
  window.addEventListener('beforeunload', flushAllPendingRoomBundles);
}

export function getCachedRoomData(roomId: string): CachedRoomBundle | null {
  if (!roomId) return null;
  const mem = roomBundleMemoryCache.get(roomId);
  if (mem) return mem;
  const disk = safeReadJson<CachedRoomBundle>(`${PREFIX}_room_${roomId}`);
  if (disk) {
    roomBundleMemoryCache.set(roomId, disk);
  }
  return disk;
}

export function saveCachedRoomData(
  roomId: string,
  patch: Partial<Omit<CachedRoomBundle, 'savedAt'>>
): void {
  if (!roomId) return;
  const existing = getCachedRoomData(roomId) || {
    room: null,
    members: [],
    modules: [],
    lessons: [],
    qcms: [],
    savedAt: Date.now(),
  };
  const nextBundle: CachedRoomBundle = {
    ...existing,
    ...patch,
    savedAt: Date.now(),
  };
  roomBundleMemoryCache.set(roomId, nextBundle);

  if (typeof window === 'undefined') {
    safeWriteJson(`${PREFIX}_room_${roomId}`, nextBundle);
    return;
  }

  const prevTimer = roomBundleFlushTimers.get(roomId);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
  }
  const nextTimer = window.setTimeout(() => {
    roomBundleFlushTimers.delete(roomId);
    flushRoomBundleToStorage(roomId);
  }, 450);
  roomBundleFlushTimers.set(roomId, nextTimer);
}

export function getCachedQcmAttempts(roomId: string, qcmId: string): QcmAttemptDocument[] {
  if (!roomId || !qcmId) return [];
  return safeReadJson<QcmAttemptDocument[]>(`${PREFIX}_attempts_${roomId}_${qcmId}`) || [];
}

export function saveCachedQcmAttempts(
  roomId: string,
  qcmId: string,
  attempts: QcmAttemptDocument[]
): void {
  if (!roomId || !qcmId) return;
  safeWriteJson(`${PREFIX}_attempts_${roomId}_${qcmId}`, attempts);
}

export interface CachedZipAttemptEntry {
  id: string;
  roomId: string;
  zipId: string;
  userId: string;
  displayName: string;
  answers: Record<string, number>;
  answeredCount: number;
  score: number;
  totalQuestions: number;
  submitted: boolean;
  updatedAtMs: number;
}

export function getCachedZipAttempts(roomId: string, zipId: string): CachedZipAttemptEntry[] {
  if (!roomId || !zipId) return [];
  return safeReadJson<CachedZipAttemptEntry[]>(`${PREFIX}_zip_attempts_${roomId}_${zipId}`) || [];
}

export function saveCachedZipAttempts(
  roomId: string,
  zipId: string,
  attempts: CachedZipAttemptEntry[]
): void {
  if (!roomId || !zipId) return;
  safeWriteJson(`${PREFIX}_zip_attempts_${roomId}_${zipId}`, attempts);
}

// --- Protected QCM draft & resume helpers (separate prefix so room cache pruning never deletes them) ---
const DRAFT_PREFIX = 'mc_qcm_draft_v1';

export interface LocalQcmDraft {
  roomId: string;
  qcmId: string;
  lessonId: string;
  userId: string;
  answers: Record<string, number[]>;
  currentIndex: number;
  totalQuestions: number;
  updatedAt: number;
}

export interface ActiveQcmResumeInfo {
  roomId: string;
  userId: string;
  lessonId: string;
  qcmId: string;
  title: string;
  lessonTitle: string;
  answeredCount: number;
  totalQuestions: number;
  currentIndex: number;
  wasOnQcmTab: boolean;
  updatedAt: number;
}

export function countNonEmptyAnswers(answers?: Record<string, number[]> | null): number {
  if (!answers || typeof answers !== 'object') return 0;
  return Object.values(answers).filter((chosen) => Array.isArray(chosen) && chosen.length > 0)
    .length;
}

function writeSmallJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // If localStorage is full because of big cached bundles, strip only non-draft attempt caches once
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(`${PREFIX}_attempts_`)) {
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota errors gracefully
    }
  }
}

export function getLocalQcmDraft(
  roomId: string,
  userId: string,
  qcmId: string
): LocalQcmDraft | null {
  if (!roomId || !userId || !qcmId) return null;
  const draft = safeReadJson<LocalQcmDraft>(`${DRAFT_PREFIX}_${roomId}_${userId}_${qcmId}`);
  if (!draft || typeof draft.answers !== 'object') return null;
  return draft;
}

export function saveLocalQcmDraft(draft: LocalQcmDraft): void {
  if (!draft.roomId || !draft.userId || !draft.qcmId) return;
  writeSmallJson(`${DRAFT_PREFIX}_${draft.roomId}_${draft.userId}_${draft.qcmId}`, draft);
}

export function clearLocalQcmDraft(roomId: string, userId: string, qcmId: string): void {
  if (!roomId || !userId || !qcmId) return;
  try {
    localStorage.removeItem(`${DRAFT_PREFIX}_${roomId}_${userId}_${qcmId}`);
  } catch {
    // Ignore storage errors
  }
}

export function getSelectedQcmForLesson(
  roomId: string,
  userId: string,
  lessonId: string
): string {
  if (!roomId || !userId || !lessonId) return '';
  try {
    return localStorage.getItem(`${DRAFT_PREFIX}_sel_${roomId}_${userId}_${lessonId}`) || '';
  } catch {
    return '';
  }
}

export function setSelectedQcmForLesson(
  roomId: string,
  userId: string,
  lessonId: string,
  qcmId: string
): void {
  if (!roomId || !userId || !lessonId) return;
  try {
    const key = `${DRAFT_PREFIX}_sel_${roomId}_${userId}_${lessonId}`;
    if (qcmId) {
      localStorage.setItem(key, qcmId);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

export function getActiveQcmResume(
  roomId: string,
  userId: string
): ActiveQcmResumeInfo | null {
  if (!roomId || !userId) return null;
  const info = safeReadJson<ActiveQcmResumeInfo>(`${DRAFT_PREFIX}_resume_${roomId}_${userId}`);
  if (!info || !info.qcmId || !info.lessonId) return null;
  return info;
}

export function saveActiveQcmResume(info: ActiveQcmResumeInfo): void {
  if (!info.roomId || !info.userId || !info.qcmId || !info.lessonId) return;
  writeSmallJson(`${DRAFT_PREFIX}_resume_${info.roomId}_${info.userId}`, info);
}

export function setActiveQcmTabState(
  roomId: string,
  userId: string,
  wasOnQcmTab: boolean
): void {
  const existing = getActiveQcmResume(roomId, userId);
  if (!existing || existing.wasOnQcmTab === wasOnQcmTab) return;
  saveActiveQcmResume({ ...existing, wasOnQcmTab });
}

export function clearActiveQcmResume(
  roomId: string,
  userId: string,
  onlyIfQcmId?: string
): void {
  if (!roomId || !userId) return;
  try {
    const key = `${DRAFT_PREFIX}_resume_${roomId}_${userId}`;
    if (onlyIfQcmId) {
      const existing = getActiveQcmResume(roomId, userId);
      if (existing && existing.qcmId !== onlyIfQcmId) return;
    }
    localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

export interface LocalQcmTimerState {
  roomId: string;
  userId: string;
  qcmId: string;
  durationSec: number;
  remainingSec: number;
  running: boolean;
  lastTickMs: number | null;
  updatedAt: number;
}

export function getLocalQcmTimer(
  roomId: string,
  userId: string,
  qcmId: string
): LocalQcmTimerState | null {
  if (!roomId || !userId || !qcmId) return null;
  return safeReadJson<LocalQcmTimerState>(`${DRAFT_PREFIX}_timer_${roomId}_${userId}_${qcmId}`);
}

export function saveLocalQcmTimer(timer: LocalQcmTimerState): void {
  if (!timer.roomId || !timer.userId || !timer.qcmId) return;
  writeSmallJson(`${DRAFT_PREFIX}_timer_${timer.roomId}_${timer.userId}_${timer.qcmId}`, timer);
}

export function clearLocalQcmTimer(roomId: string, userId: string, qcmId: string): void {
  if (!roomId || !userId || !qcmId) return;
  try {
    localStorage.removeItem(`${DRAFT_PREFIX}_timer_${roomId}_${userId}_${qcmId}`);
  } catch {
    // Ignore storage errors
  }
}

export function purgeLocalQcmArtifacts(roomId: string, userId: string, qcmId: string): void {
  if (!roomId || !qcmId) return;
  try {
    localStorage.removeItem(`${PREFIX}_attempts_${roomId}_${qcmId}`);
    if (userId) {
      clearLocalQcmDraft(roomId, userId, qcmId);
      clearLocalQcmTimer(roomId, userId, qcmId);
      clearActiveQcmResume(roomId, userId, qcmId);
    }
    // Remove any per-lesson selected pointer referencing this QCM
    const selPrefix = `${DRAFT_PREFIX}_sel_${roomId}_`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith(selPrefix) && localStorage.getItem(k) === qcmId) {
        localStorage.removeItem(k);
      }
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Purges stale local QCM drafts, cached attempts, selection pointers, timers, and resume banners
 * for expired QCM IDs or any QCM IDs no longer present after live sync.
 */
export function purgeStaleQcmLocalCache(
  roomId: string,
  userId: string,
  expiredIds: string[],
  activeIds?: Set<string>
): void {
  if (!roomId) return;
  for (const qId of expiredIds) {
    purgeLocalQcmArtifacts(roomId, userId, qId);
  }
  if (!activeIds) return;

  try {
    const attemptPrefix = `${PREFIX}_attempts_${roomId}_`;
    const draftPrefix = `${DRAFT_PREFIX}_${roomId}_${userId}_`;
    const timerPrefix = `${DRAFT_PREFIX}_timer_${roomId}_${userId}_`;
    const selPrefix = `${DRAFT_PREFIX}_sel_${roomId}_${userId}_`;

    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (k.startsWith(attemptPrefix)) {
        const qId = k.slice(attemptPrefix.length);
        if (!activeIds.has(qId)) localStorage.removeItem(k);
      } else if (k.startsWith(timerPrefix)) {
        const qId = k.slice(timerPrefix.length);
        if (!activeIds.has(qId)) localStorage.removeItem(k);
      } else if (k.startsWith(draftPrefix)) {
        const qId = k.slice(draftPrefix.length);
        if (!activeIds.has(qId)) localStorage.removeItem(k);
      } else if (k.startsWith(selPrefix)) {
        const val = localStorage.getItem(k);
        if (val && !activeIds.has(val)) localStorage.removeItem(k);
      }
    }

    const resume = getActiveQcmResume(roomId, userId);
    if (resume && !activeIds.has(resume.qcmId)) {
      clearActiveQcmResume(roomId, userId);
    }
  } catch {
    // Ignore storage errors
  }
}

// --- Local persistence for imported ZIP QCM attempts & timers ---
const ZIP_QCM_PREFIX = 'mc_zip_qcm_v1';

export interface ZipQcmAttemptState {
  zipId: string;
  userId: string;
  answers: Record<string, number>;
  submitted: boolean;
  score: number;
  totalQuestions: number;
  updatedAt: number;
}

export interface ZipQcmTimerState {
  zipId: string;
  userId: string;
  durationSec: number;
  remainingSec: number;
  running: boolean;
  lastTickMs: number | null;
  updatedAt: number;
}

export function getZipQcmAttempt(userId: string, zipId: string): ZipQcmAttemptState | null {
  if (!zipId) return null;
  const uid = userId || 'anon';
  const data = safeReadJson<ZipQcmAttemptState>(`${ZIP_QCM_PREFIX}_att_${uid}_${zipId}`);
  if (!data || typeof data.answers !== 'object') return null;
  return data;
}

export function saveZipQcmAttempt(attempt: ZipQcmAttemptState): void {
  if (!attempt.zipId) return;
  const uid = attempt.userId || 'anon';
  writeSmallJson(`${ZIP_QCM_PREFIX}_att_${uid}_${attempt.zipId}`, {
    ...attempt,
    userId: uid,
  });
}

export function clearZipQcmAttempt(userId: string, zipId: string): void {
  if (!zipId) return;
  const uid = userId || 'anon';
  try {
    localStorage.removeItem(`${ZIP_QCM_PREFIX}_att_${uid}_${zipId}`);
  } catch {
    // Ignore storage errors
  }
}

export function getZipQcmTimer(userId: string, zipId: string): ZipQcmTimerState | null {
  if (!zipId) return null;
  const uid = userId || 'anon';
  return safeReadJson<ZipQcmTimerState>(`${ZIP_QCM_PREFIX}_timer_${uid}_${zipId}`);
}

export function saveZipQcmTimer(timer: ZipQcmTimerState): void {
  if (!timer.zipId) return;
  const uid = timer.userId || 'anon';
  writeSmallJson(`${ZIP_QCM_PREFIX}_timer_${uid}_${timer.zipId}`, {
    ...timer,
    userId: uid,
  });
}

export function clearZipQcmTimer(userId: string, zipId: string): void {
  if (!zipId) return;
  const uid = userId || 'anon';
  try {
    localStorage.removeItem(`${ZIP_QCM_PREFIX}_timer_${uid}_${zipId}`);
  } catch {
    // Ignore storage errors
  }
}

export function getZipQcmStatus(
  userId: string,
  zipId: string,
  totalQuestions: number
): {
  kind: 'submitted' | 'in_progress' | 'idle';
  answeredCount: number;
  score: number;
  totalQuestions: number;
} {
  const attempt = getZipQcmAttempt(userId, zipId);
  const generated = getZipGeneratedQcm(userId, zipId);
  const effectiveTotal =
    generated && generated.questionIndices.length > 0
      ? generated.questionIndices.length
      : totalQuestions;
  const answeredCount = attempt
    ? Object.values(attempt.answers || {}).filter((v) => typeof v === 'number' && v >= 0).length
    : 0;
  if (attempt?.submitted) {
    return {
      kind: 'submitted',
      answeredCount: attempt.totalQuestions || effectiveTotal,
      score: attempt.score,
      totalQuestions: attempt.totalQuestions || effectiveTotal,
    };
  }
  if (answeredCount > 0) {
    return {
      kind: 'in_progress',
      answeredCount,
      score: 0,
      totalQuestions: attempt?.totalQuestions || effectiveTotal,
    };
  }
  return {
    kind: 'idle',
    answeredCount: 0,
    score: 0,
    totalQuestions: effectiveTotal,
  };
}

export type ZipDifficultyFilter = 'all' | 'facile' | 'moyen' | 'difficile';

export interface ZipGeneratedQcmConfig {
  zipId: string;
  userId: string;
  difficultyFilter: ZipDifficultyFilter;
  questionIndices: number[];
  generatedAt: number;
}

export function getZipGeneratedQcm(
  userId: string,
  zipId: string
): ZipGeneratedQcmConfig | null {
  if (!zipId) return null;
  const uid = userId || 'anon';
  const data = safeReadJson<ZipGeneratedQcmConfig>(`${ZIP_QCM_PREFIX}_gen_${uid}_${zipId}`);
  if (!data || !Array.isArray(data.questionIndices) || data.questionIndices.length === 0) {
    return null;
  }
  return data;
}

export function saveZipGeneratedQcm(config: ZipGeneratedQcmConfig): void {
  if (!config.zipId) return;
  const uid = config.userId || 'anon';
  writeSmallJson(`${ZIP_QCM_PREFIX}_gen_${uid}_${config.zipId}`, {
    ...config,
    userId: uid,
  });
}

export function clearZipGeneratedQcm(userId: string, zipId: string): void {
  if (!zipId) return;
  const uid = userId || 'anon';
  try {
    localStorage.removeItem(`${ZIP_QCM_PREFIX}_gen_${uid}_${zipId}`);
  } catch {
    // Ignore storage errors
  }
}

export function clearAllZipQcmState(userId: string, zipId: string): void {
  clearZipQcmAttempt(userId, zipId);
  clearZipQcmTimer(userId, zipId);
  clearZipGeneratedQcm(userId, zipId);
}

export interface ZipInProgressQcmInfo {
  zipId: string;
  titre: string;
  matiere: string;
  moduleId?: string;
  answeredCount: number;
  totalQuestions: number;
  updatedAt: number;
}

export function getLatestInProgressZipQcm(
  userId: string,
  zipLessons: Array<{
    id: string;
    titre: string;
    matiere: string;
    moduleId?: string;
    questions: unknown[];
  }>
): ZipInProgressQcmInfo | null {
  let latest: ZipInProgressQcmInfo | null = null;
  for (const zip of zipLessons) {
    if (!zip.questions || zip.questions.length === 0) continue;
    const attempt = getZipQcmAttempt(userId, zip.id);
    if (!attempt || attempt.submitted) continue;
    const status = getZipQcmStatus(userId, zip.id, zip.questions.length);
    if (status.kind !== 'in_progress' || status.answeredCount <= 0) continue;
    if (!latest || attempt.updatedAt > latest.updatedAt) {
      latest = {
        zipId: zip.id,
        titre: zip.titre,
        matiere: zip.matiere,
        moduleId: zip.moduleId,
        answeredCount: status.answeredCount,
        totalQuestions: status.totalQuestions,
        updatedAt: attempt.updatedAt || 0,
      };
    }
  }
  return latest;
}

