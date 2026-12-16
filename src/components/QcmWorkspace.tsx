import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Layers,
  ListChecks,
  ListPlus,
  Loader2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Square,
  Target,
  Timer,
  Trash2,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  setDoc,
  updateDoc,
  serverTimestamp,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { commitOfflineSafe, db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  clearActiveQcmResume,
  clearLocalQcmDraft,
  clearLocalQcmTimer,
  countNonEmptyAnswers,
  getCachedQcmAttempts,
  getCachedZipAttempts,
  getLatestInProgressZipQcm,
  getLocalQcmDraft,
  getLocalQcmTimer,
  getSelectedQcmForLesson,
  getZipGeneratedQcm,
  getZipQcmStatus,
  purgeLocalQcmArtifacts,
  saveActiveQcmResume,
  saveCachedQcmAttempts,
  saveLocalQcmDraft,
  saveLocalQcmTimer,
  setSelectedQcmForLesson,
  type ActiveQcmResumeInfo,
} from '../lib/offlineCache';
import { fetchZipAttemptsForRoomZip, type ZipAttemptDocument } from '../lib/zipRoomSync';
import {
  formatQcmRemainingTime,
  isModuleWideQcm,
  resolveLessonModuleId,
  resolveQcmModuleId,
} from '../lib/qcmLifecycle';
import { resolveZipLessonModuleId } from '../lib/zipLessonImporter';
import {
  sortLessonsGroupedSmart,
  sortLessonsSmart,
  zipToSortLessonProxy,
  type MixedModuleCourseEntry,
} from '../lib/lessonSort';
import { textMatchesAllTerms, splitSearchTerms } from '../lib/searchUtils';
import { getModuleCover, splitModuleTitle } from '../constants/moduleCovers';
import { ModuleCoverBackdrop } from './ModuleCoverBackdrop';
import { ZipQuizView } from './ZipQuizView';
import { AttachQcmModal } from './AttachQcmModal';
import { GeminiQcmGeneratorCard } from './GeminiQcmGeneratorCard';
import type {
  LessonDocument,
  ModuleItem,
  QcmAttemptDocument,
  QcmDifficulty,
  QcmDocument,
  QcmFormat,
  QcmQuestion,
} from '../types/cahier';
import type { StoredZipLesson } from '../types/zipLesson';

export type QcmEntryView = 'modules' | 'module' | 'quiz';
type ReviewFilter = 'all' | 'wrong' | 'correct';
type TimerPresetKey = 'auto' | '600' | '900' | '1200' | '1800';

interface QcmWorkspaceProps {
  roomId: string;
  user: User;
  modules: ModuleItem[];
  lessons: LessonDocument[];
  zipLessons?: StoredZipLesson[];
  qcms: QcmDocument[];
  activeLesson: LessonDocument | null;
  selectedModuleId?: string;
  preferredQcmId?: string;
  preferredZipId?: string;
  entryView?: QcmEntryView;
  entryTrigger?: number;
  inProgressQcm?: ActiveQcmResumeInfo | null;
  onSelectLesson: (lessonId: string) => void;
  onSelectModule?: (moduleId: string) => void;
  onDeleteQcm: (qcmId: string) => Promise<void> | void;
  onResumeInProgressQcm?: (info: ActiveQcmResumeInfo) => void;
  onResumeStateChange?: () => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
  onOpenLessonForReview?: (moduleId: string, lessonId: string, sectionHint?: string) => void;
  onZipLessonUpdated?: (updated: StoredZipLesson) => void;
}

const FORMAT_LABELS: Record<QcmFormat, string> = {
  single_choice: 'Choix unique (QCU)',
  multiple_choice: 'Choix multiples (QCM)',
  true_false: 'Vrai / Faux',
  clinical_case: 'Cas pratique / Exercice',
  mixed: 'Mixte (Varié)',
};

const DIFFICULTY_LABELS: Record<QcmDifficulty, string> = {
  facile: 'Facile',
  moyen: 'Moyen',
  difficile: 'Examen',
};

function arraysEqual(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x - y);
  const sb = [...b].sort((x, y) => x - y);
  return sa.every((v, idx) => v === sb[idx]);
}

function formatScoreOn20(correct: number, total: number): string {
  if (total <= 0) return '0';
  const raw = (correct / total) * 20;
  const rounded = Math.round(raw * 100) / 100;
  return Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(2).replace(/\.?0+$/, '');
}

function formatCountdown(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function normalizeDiagText(raw: string): string {
  return (raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface QcmCardStatus {
  kind: 'submitted' | 'in_progress' | 'idle';
  answeredCount: number;
  score: number;
  totalQuestions: number;
}

export const QcmWorkspace: React.FC<QcmWorkspaceProps> = ({
  roomId,
  user,
  modules,
  lessons,
  zipLessons = [],
  qcms,
  activeLesson,
  selectedModuleId,
  preferredQcmId,
  preferredZipId,
  entryView = 'modules',
  entryTrigger = 0,
  inProgressQcm,
  onSelectLesson,
  onSelectModule,
  onDeleteQcm,
  onResumeInProgressQcm,
  onResumeStateChange,
  onRegisterBackHandler,
  onOpenLessonForReview,
  onZipLessonUpdated,
}) => {
  const [qcmView, setQcmView] = useState<QcmEntryView>(() =>
    entryView === 'quiz' && (activeLesson || preferredZipId) ? 'quiz' : entryView || 'modules'
  );
  const [browseModuleId, setBrowseModuleId] = useState<string>(() => selectedModuleId || '');
  const [selectedZipId, setSelectedZipId] = useState<string>(() => preferredZipId || '');
  const [zipForceGenerator, setZipForceGenerator] = useState<boolean>(false);
  const [zipAiGeneratorOpen, setZipAiGeneratorOpen] = useState<boolean>(false);
  const [zipGeneratorTrigger, setZipGeneratorTrigger] = useState<number>(0);
  const [showLessonAiGenerator, setShowLessonAiGenerator] = useState<boolean>(false);
  const [quickGenCourseKey, setQuickGenCourseKey] = useState<string>('');
  const [zipAttemptTick, setZipAttemptTick] = useState<number>(0);
  const [zipTimerPill, setZipTimerPill] = useState<{
    visible: boolean;
    remainingSec: number;
    isLow: boolean;
    isUp: boolean;
  }>({ visible: false, remainingSec: 0, isLow: false, isUp: false });
  const [moduleSearch, setModuleSearch] = useState<string>('');
  const [lifeTick, setLifeTick] = useState<number>(0);

  // Modal to attach permanent QCMs to existing lessons
  const [showAttachQcmModal, setShowAttachQcmModal] = useState<boolean>(false);
  const [attachQcmCourseKey, setAttachQcmCourseKey] = useState<string>('');
  const [attachSuccessBanner, setAttachSuccessBanner] = useState<string>('');

  const handleOpenAttachQcm = (courseKey?: string) => {
    setAttachQcmCourseKey(courseKey || '');
    setShowAttachQcmModal(true);
  };

  useEffect(() => {
    if (!attachSuccessBanner) return;
    const t = window.setTimeout(() => setAttachSuccessBanner(''), 4500);
    return () => window.clearTimeout(t);
  }, [attachSuccessBanner]);

  // Sync navigation view whenever App triggers an explicit QCM navigation (tab click, lesson button, resume)
  const lastTriggerRef = useRef<number>(entryTrigger);
  useEffect(() => {
    if (lastTriggerRef.current !== entryTrigger) {
      lastTriggerRef.current = entryTrigger;
      const hasTargetZip = Boolean(
        preferredZipId && zipLessons.some((z) => z.id === preferredZipId)
      );
      const targetView: QcmEntryView =
        entryView === 'quiz' && !activeLesson && !hasTargetZip ? 'modules' : entryView;
      setQcmView(targetView);
      if (selectedModuleId) {
        setBrowseModuleId(selectedModuleId);
      }
      if (targetView === 'quiz' && hasTargetZip && preferredZipId) {
        setSelectedZipId(preferredZipId);
        setZipForceGenerator(false);
        setZipAiGeneratorOpen(false);
        setShowLessonAiGenerator(false);
      } else if (targetView !== 'quiz') {
        setDrillMode(false);
        setSelectedZipId('');
        setZipForceGenerator(false);
        setZipAiGeneratorOpen(false);
        setShowLessonAiGenerator(false);
      } else if (targetView === 'quiz' && !hasTargetZip) {
        setSelectedZipId('');
        setZipForceGenerator(false);
        setZipAiGeneratorOpen(false);
        setShowLessonAiGenerator(false);
      }
    }
  }, [entryTrigger, entryView, selectedModuleId, activeLesson?.id, preferredZipId, zipLessons]);

  // Refresh remaining lifetime labels every 60s
  useEffect(() => {
    const id = window.setInterval(() => setLifeTick((t) => t + 1), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const orderedLessons = useMemo(() => sortLessonsGroupedSmart(lessons), [lessons]);

  const [selectedQcmId, setSelectedQcmId] = useState<string>('');
  const [attempts, setAttempts] = useState<QcmAttemptDocument[]>([]);
  const [resumedBanner, setResumedBanner] = useState<boolean>(false);
  const [confirmDeleteQcmId, setConfirmDeleteQcmId] = useState<string>('');
  const [deletingQcmId, setDeletingQcmId] = useState<string>('');
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');

  // Focused Missed-Questions Drill (local practice, never alters saved Firestore score)
  const [drillMode, setDrillMode] = useState<boolean>(false);
  const [drillAnswers, setDrillAnswers] = useState<Record<number, number[]>>({});
  const [drillChecked, setDrillChecked] = useState<Record<number, boolean>>({});

  // Optional Exam Timer state
  const [timerPreset, setTimerPreset] = useState<TimerPresetKey>('auto');
  const [timerDurationSec, setTimerDurationSec] = useState<number>(600);
  const [timerRemainingSec, setTimerRemainingSec] = useState<number>(600);
  const [timerRunning, setTimerRunning] = useState<boolean>(false);
  const [timerHasStarted, setTimerHasStarted] = useState<boolean>(false);

  // Hydrated per-QCM & per-ZIP attempts (user + salon partners) for Module overview
  const [remoteStatuses, setRemoteStatuses] = useState<Record<string, QcmAttemptDocument>>({});
  const [remoteQcmAttemptsMap, setRemoteQcmAttemptsMap] = useState<Record<string, QcmAttemptDocument[]>>({});
  const [remoteZipAttemptsMap, setRemoteZipAttemptsMap] = useState<Record<string, ZipAttemptDocument[]>>({});

  const qcmTopRef = useRef<HTMLDivElement | null>(null);
  const submitCardRef = useRef<HTMLDivElement | null>(null);
  const questionRefs = useRef<Record<number, HTMLDivElement | null>>({});

  const serverDocExistsRef = useRef<boolean>(false);
  const latestAnswersRef = useRef<Record<string, number[]>>({});
  const pendingWriteCountRef = useRef<number>(0);
  const retakingRef = useRef<boolean>(false);
  const syncedDraftForQcmRef = useRef<string>('');
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const autoScrolledQcmRef = useRef<string>('');
  const userInteractedQcmRef = useRef<string>('');
  const pendingOpenQcmIdRef = useRef<string>('');
  const onResumeChangeRef = useRef(onResumeStateChange);
  onResumeChangeRef.current = onResumeStateChange;

  // Resolve current active lesson's module & sibling lessons
  const activeLessonModuleId = useMemo(() => {
    if (activeLesson) return resolveLessonModuleId(activeLesson, modules);
    return browseModuleId || selectedModuleId || '';
  }, [activeLesson, modules, browseModuleId, selectedModuleId]);

  const activeQuizModule = useMemo(
    () =>
      modules.find((m) => m.id === activeLessonModuleId) ||
      (activeLessonModuleId === '__other__'
        ? {
            id: '__other__',
            name: 'Autres cours',
            color: 'slate' as const,
            order: 9999,
            createdBy: user.uid,
          }
        : null),
    [modules, activeLessonModuleId, user.uid]
  );

  // QCMs visible for active lesson (includes lesson-scoped QCMs AND module-wide QCMs for that module)
  const lessonQcms = useMemo(() => {
    if (!activeLesson) return qcms;
    return qcms.filter((q) => {
      if (isModuleWideQcm(q)) {
        return resolveQcmModuleId(q, lessons, modules) === activeLessonModuleId;
      }
      return q.lessonId === activeLesson.id;
    });
  }, [qcms, activeLesson, lessons, modules, activeLessonModuleId]);

  // Auto-reset 2-tap delete confirm after 3s
  useEffect(() => {
    if (!confirmDeleteQcmId) return;
    const t = window.setTimeout(() => setConfirmDeleteQcmId(''), 3000);
    return () => window.clearTimeout(t);
  }, [confirmDeleteQcmId]);

  // Register Android / hardware Back navigation handler inside QCM tab
  useEffect(() => {
    if (!onRegisterBackHandler) return;
    const handler = (): boolean => {
      if (qcmView === 'quiz') {
        setDrillMode(false);
        setSelectedZipId('');
        if (browseModuleId || activeLessonModuleId) {
          if (!browseModuleId && activeLessonModuleId) {
            setBrowseModuleId(activeLessonModuleId);
          }
          setQcmView('module');
        } else {
          setQcmView('modules');
        }
        return true;
      }
      if (qcmView === 'module') {
        setQcmView('modules');
        return true;
      }
      return false;
    };
    onRegisterBackHandler(handler);
    return () => onRegisterBackHandler(null);
  }, [onRegisterBackHandler, qcmView, browseModuleId, activeLessonModuleId]);

  // Restore exact selected / in-progress quiz for the current lesson
  useEffect(() => {
    if (!activeLesson || lessonQcms.length === 0) {
      setSelectedQcmId('');
      return;
    }

    if (
      pendingOpenQcmIdRef.current &&
      lessonQcms.some((q) => q.id === pendingOpenQcmIdRef.current)
    ) {
      const targetId = pendingOpenQcmIdRef.current;
      pendingOpenQcmIdRef.current = '';
      setSelectedQcmId(targetId);
      setSelectedQcmForLesson(roomId, user.uid, activeLesson.id, targetId);
      return;
    }

    if (preferredQcmId && lessonQcms.some((q) => q.id === preferredQcmId)) {
      setSelectedQcmId(preferredQcmId);
      setSelectedQcmForLesson(roomId, user.uid, activeLesson.id, preferredQcmId);
      return;
    }

    setSelectedQcmId((prev) => {
      if (prev && lessonQcms.some((q) => q.id === prev)) return prev;

      const savedSel = getSelectedQcmForLesson(roomId, user.uid, activeLesson.id);
      if (savedSel && lessonQcms.some((q) => q.id === savedSel)) {
        return savedSel;
      }

      let bestDraftQcmId = '';
      let bestDraftTime = 0;
      for (const q of lessonQcms) {
        const draft = getLocalQcmDraft(roomId, user.uid, q.id);
        if (draft && countNonEmptyAnswers(draft.answers) > 0 && draft.updatedAt > bestDraftTime) {
          bestDraftTime = draft.updatedAt;
          bestDraftQcmId = q.id;
        }
      }
      if (bestDraftQcmId) return bestDraftQcmId;

      return lessonQcms[0].id;
    });
  }, [roomId, user.uid, activeLesson?.id, preferredQcmId, lessonQcms.map((q) => q.id).join(',')]);

  const handleSelectQcm = (qcmId: string) => {
    setSelectedQcmId(qcmId);
    setReviewFilter('all');
    setDrillMode(false);
    setDrillAnswers({});
    setDrillChecked({});
    if (activeLesson) {
      setSelectedQcmForLesson(roomId, user.uid, activeLesson.id, qcmId);
    }
  };

  const activeQcm =
    lessonQcms.find((q) => q.id === selectedQcmId) || lessonQcms[0] || null;
  const activeQcmIdRef = useRef<string>('');
  activeQcmIdRef.current = activeQcm?.id || '';

  const safeDisplayName = (user.displayName?.trim() || 'Moi').slice(0, 120);

  const lastModuleAttemptFetchRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  const modQcmsForBrowse = useMemo(
    () =>
      browseModuleId
        ? qcms
            .filter((q) => resolveQcmModuleId(q, lessons, modules) === browseModuleId)
            .slice(0, 20)
        : [],
    [browseModuleId, qcms, lessons, modules]
  );
  const modZipsForBrowse = useMemo(
    () =>
      browseModuleId
        ? zipLessons
            .filter((z) => resolveZipLessonModuleId(z, modules) === browseModuleId && z.questions.length > 0)
            .slice(0, 20)
        : [],
    [browseModuleId, zipLessons, modules]
  );
  const modBrowseSignature = `${roomId}:${browseModuleId}:${modQcmsForBrowse.map((q) => q.id).join(',')}:${modZipsForBrowse.map((z) => z.id).join(',')}`;

  // One-time lightweight fetch of salon members' attempt docs for QCMs and ZIPs in the currently browsed module
  useEffect(() => {
    if (qcmView !== 'module' || !browseModuleId || !navigator.onLine) return;
    if (modQcmsForBrowse.length === 0 && modZipsForBrowse.length === 0) return;

    const now = Date.now();
    if (
      lastModuleAttemptFetchRef.current.key === modBrowseSignature &&
      now - lastModuleAttemptFetchRef.current.at < 8000
    ) {
      return;
    }
    lastModuleAttemptFetchRef.current = { key: modBrowseSignature, at: now };

    let cancelled = false;

    if (modQcmsForBrowse.length > 0) {
      Promise.all(
        modQcmsForBrowse.map(async (q) => {
          try {
            const snap = await getDocs(
              query(collection(db, 'rooms', roomId, 'qcms', q.id, 'attempts'), limit(10))
            );
            const list = snap.docs.map((d) => ({
              id: d.id,
              ...(d.data() as Omit<QcmAttemptDocument, 'id'>),
            }));
            saveCachedQcmAttempts(roomId, q.id, list);
            return { qcmId: q.id, attempts: list };
          } catch {
            return null;
          }
        })
      ).then((results) => {
        if (cancelled) return;
        const nextMap: Record<string, QcmAttemptDocument[]> = {};
        const nextMine: Record<string, QcmAttemptDocument> = {};
        for (const r of results) {
          if (!r) continue;
          nextMap[r.qcmId] = r.attempts;
          const mine = r.attempts.find((a) => a.userId === user.uid);
          if (mine) nextMine[r.qcmId] = mine;
        }
        if (Object.keys(nextMap).length > 0) {
          setRemoteQcmAttemptsMap((prev) => ({ ...prev, ...nextMap }));
        }
        if (Object.keys(nextMine).length > 0) {
          setRemoteStatuses((prev) => ({ ...prev, ...nextMine }));
        }
      });
    }

    if (modZipsForBrowse.length > 0) {
      Promise.all(
        modZipsForBrowse.map(async (z) => {
          const list = await fetchZipAttemptsForRoomZip(roomId, z.id);
          return { zipId: z.id, attempts: list };
        })
      ).then((results) => {
        if (cancelled) return;
        const nextZipMap: Record<string, ZipAttemptDocument[]> = {};
        for (const r of results) {
          nextZipMap[r.zipId] = r.attempts;
        }
        if (Object.keys(nextZipMap).length > 0) {
          setRemoteZipAttemptsMap((prev) => ({ ...prev, ...nextZipMap }));
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [qcmView, browseModuleId, modBrowseSignature, roomId, user.uid]);

  const getPartnerAttemptsForQcm = (qcmId: string): QcmAttemptDocument[] => {
    const list = remoteQcmAttemptsMap[qcmId] || getCachedQcmAttempts(roomId, qcmId);
    return list.filter((a) => a.userId !== user.uid);
  };

  const getRoomAttemptsForZip = (zipId: string): ZipAttemptDocument[] => {
    return remoteZipAttemptsMap[zipId] || getCachedZipAttempts(roomId, zipId);
  };

  const getQcmStatusForCard = (qcm: QcmDocument): QcmCardStatus => {
    const draft = getLocalQcmDraft(roomId, user.uid, qcm.id);
    const draftCount = countNonEmptyAnswers(draft?.answers);
    const cachedMine =
      (remoteQcmAttemptsMap[qcm.id] || getCachedQcmAttempts(roomId, qcm.id)).find(
        (a) => a.userId === user.uid
      ) ||
      remoteStatuses[qcm.id] ||
      null;

    if (cachedMine?.submitted) {
      return {
        kind: 'submitted',
        answeredCount: qcm.questions.length,
        score: cachedMine.score,
        totalQuestions: qcm.questions.length || qcm.count,
      };
    }
    const serverAnswered = countNonEmptyAnswers(cachedMine?.answers);
    const bestAnswered = Math.max(draftCount, serverAnswered);
    if (bestAnswered > 0) {
      return {
        kind: 'in_progress',
        answeredCount: bestAnswered,
        score: 0,
        totalQuestions: qcm.questions.length || qcm.count,
      };
    }
    return {
      kind: 'idle',
      answeredCount: 0,
      score: 0,
      totalQuestions: qcm.questions.length || qcm.count,
    };
  };

  const enqueueAttemptWrite = (
    targetQcm: QcmDocument,
    payload: {
      answers: Record<string, number[]>;
      currentIndex: number;
      score: number;
      submitted: boolean;
    },
    isActiveCheck: () => boolean
  ) => {
    const attemptPath = `rooms/${roomId}/qcms/${targetQcm.id}/attempts/${user.uid}`;
    const attemptRef = doc(db, 'rooms', roomId, 'qcms', targetQcm.id, 'attempts', user.uid);
    const totalQ = Math.max(1, Math.min(50, targetQcm.questions.length));
    const safeIdx = Math.max(0, Math.min(50, Math.round(payload.currentIndex)));
    const safeScore = Math.max(0, Math.min(50, Math.round(payload.score)));

    const fullDoc = {
      roomId,
      qcmId: targetQcm.id,
      userId: user.uid,
      displayName: safeDisplayName,
      answers: payload.answers,
      currentIndex: safeIdx,
      score: safeScore,
      totalQuestions: totalQ,
      submitted: payload.submitted,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const updateFields = {
      displayName: safeDisplayName,
      answers: payload.answers,
      currentIndex: safeIdx,
      score: safeScore,
      submitted: payload.submitted,
      updatedAt: serverTimestamp(),
    };

    pendingWriteCountRef.current += 1;
    const task = writeChainRef.current.then(async () => {
      try {
        if (!serverDocExistsRef.current) {
          try {
            await commitOfflineSafe(setDoc(attemptRef, fullDoc));
            if (isActiveCheck()) serverDocExistsRef.current = true;
          } catch (firstErr) {
            if (!navigator.onLine) return;
            const existingSnap = await getDoc(attemptRef).catch(() => null);
            if (existingSnap?.exists()) {
              if (isActiveCheck()) serverDocExistsRef.current = true;
              if (existingSnap.data()?.submitted === true) return;
              await commitOfflineSafe(updateDoc(attemptRef, updateFields));
            } else {
              throw firstErr;
            }
          }
        } else {
          try {
            await commitOfflineSafe(updateDoc(attemptRef, updateFields));
          } catch (updateErr) {
            if (!navigator.onLine) return;
            const existingSnap = await getDoc(attemptRef).catch(() => null);
            if (!existingSnap?.exists()) {
              await commitOfflineSafe(setDoc(attemptRef, fullDoc));
              if (isActiveCheck()) serverDocExistsRef.current = true;
            } else if (existingSnap.data()?.submitted === true) {
              return;
            } else {
              throw updateErr;
            }
          }
        }
      } catch (err) {
        if (navigator.onLine) {
          console.warn(`QCM attempt sync warning (${attemptPath}):`, err);
        }
      } finally {
        pendingWriteCountRef.current = Math.max(0, pendingWriteCountRef.current - 1);
      }
    });

    writeChainRef.current = task.catch(() => {});
    return task;
  };

  // Subscribe to active QCM attempts only when in quiz view (or when activeQcm exists)
  useEffect(() => {
    if (!activeQcm || qcmView !== 'quiz') {
      setAttempts([]);
      latestAnswersRef.current = {};
      serverDocExistsRef.current = false;
      setResumedBanner(false);
      return;
    }

    let cancelled = false;
    const qcmSnapshotTarget = activeQcm;
    const targetQcmId = activeQcm.id;
    serverDocExistsRef.current = false;
    retakingRef.current = false;
    pendingWriteCountRef.current = 0;
    autoScrolledQcmRef.current = '';
    userInteractedQcmRef.current = '';
    setResumedBanner(false);
    setReviewFilter('all');
    setDrillMode(false);
    setDrillAnswers({});
    setDrillChecked({});
    questionRefs.current = {};

    // Hydrate Chrono examen timer state for this QCM
    const defaultAutoSec = Math.max(60, activeQcm.questions.length * 60);
    const savedTimer = getLocalQcmTimer(roomId, user.uid, targetQcmId);
    if (savedTimer) {
      const elapsedSec =
        savedTimer.running && savedTimer.lastTickMs
          ? Math.max(0, Math.floor((Date.now() - savedTimer.lastTickMs) / 1000))
          : 0;
      const nextRem = Math.max(0, savedTimer.remainingSec - elapsedSec);
      setTimerDurationSec(savedTimer.durationSec);
      setTimerRemainingSec(nextRem);
      setTimerRunning(savedTimer.running && nextRem > 0);
      setTimerHasStarted(true);
      const matchedPreset = (['600', '900', '1200', '1800'] as const).find(
        (p) => Number(p) === savedTimer.durationSec
      );
      setTimerPreset(matchedPreset || 'auto');
    } else {
      setTimerPreset('auto');
      setTimerDurationSec(defaultAutoSec);
      setTimerRemainingSec(defaultAutoSec);
      setTimerRunning(false);
      setTimerHasStarted(false);
    }

    // Hydrate immediately from cached attempts + protected local draft
    const cached = getCachedQcmAttempts(roomId, targetQcmId);
    const initialDraft = getLocalQcmDraft(roomId, user.uid, targetQcmId);
    const cachedMine = cached.find((a) => a.userId === user.uid);

    if (cachedMine?.submitted) {
      clearLocalQcmDraft(roomId, user.uid, targetQcmId);
      clearLocalQcmTimer(roomId, user.uid, targetQcmId);
      clearActiveQcmResume(roomId, user.uid, targetQcmId);
      setTimerRunning(false);
      setTimerHasStarted(false);
      latestAnswersRef.current = cachedMine.answers || {};
      setAttempts(cached);
    } else if (initialDraft && countNonEmptyAnswers(initialDraft.answers) > 0) {
      const mergedInitialAnswers = {
        ...(cachedMine?.answers || {}),
        ...initialDraft.answers,
      };
      const draftAttempt: QcmAttemptDocument = {
        id: user.uid,
        roomId,
        qcmId: targetQcmId,
        userId: user.uid,
        displayName: safeDisplayName,
        answers: mergedInitialAnswers,
        currentIndex: initialDraft.currentIndex,
        score: cachedMine?.score ?? 0,
        totalQuestions: activeQcm.questions.length,
        submitted: false,
      };
      const mergedList = cachedMine
        ? cached.map((a) => (a.userId === user.uid ? draftAttempt : a))
        : [...cached, draftAttempt];
      latestAnswersRef.current = mergedInitialAnswers;
      setAttempts(mergedList);
      setResumedBanner(true);
    } else if (cached.length > 0) {
      latestAnswersRef.current = cachedMine?.answers || {};
      setAttempts(cached);
      if (cachedMine && !cachedMine.submitted && countNonEmptyAnswers(cachedMine.answers) > 0) {
        setResumedBanner(true);
      }
    } else {
      latestAnswersRef.current = {};
      setAttempts([]);
    }

    const path = `rooms/${roomId}/qcms/${targetQcmId}/attempts`;
    const unsub = onSnapshot(
      query(collection(db, 'rooms', roomId, 'qcms', targetQcmId, 'attempts'), limit(10)),
      (snap) => {
        if (cancelled) return;
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<QcmAttemptDocument, 'id'>),
        }));

        const serverMine = list.find((a) => a.userId === user.uid) || null;
        if (!snap.metadata.fromCache || serverMine) {
          serverDocExistsRef.current = Boolean(serverMine);
        }

        if (retakingRef.current) {
          if (!serverMine) {
            retakingRef.current = false;
            latestAnswersRef.current = {};
            setAttempts(list);
            saveCachedQcmAttempts(roomId, targetQcmId, list);
          }
          return;
        }

        if (serverMine?.submitted) {
          clearLocalQcmDraft(roomId, user.uid, targetQcmId);
          clearLocalQcmTimer(roomId, user.uid, targetQcmId);
          clearActiveQcmResume(roomId, user.uid, targetQcmId);
          setTimerRunning(false);
          setTimerHasStarted(false);
          onResumeChangeRef.current?.();
          latestAnswersRef.current = serverMine.answers || {};
          setResumedBanner(false);
          setAttempts(list);
          saveCachedQcmAttempts(roomId, targetQcmId, list);
          return;
        }

        if (pendingWriteCountRef.current > 0) {
          const others = list.filter((a) => a.userId !== user.uid);
          setAttempts((prev) => {
            const localMine = prev.find((a) => a.userId === user.uid);
            return localMine ? [...others, localMine] : list;
          });
          return;
        }

        const localDraft = getLocalQcmDraft(roomId, user.uid, targetQcmId);
        const draftAnswered = countNonEmptyAnswers(localDraft?.answers);
        const serverAnswered = countNonEmptyAnswers(serverMine?.answers);

        if (localDraft && draftAnswered > 0) {
          const hasExtraLocalKeys = Object.entries(localDraft.answers).some(([k, v]) => {
            const sv = serverMine?.answers?.[k];
            if (!Array.isArray(v)) return false;
            if (!Array.isArray(sv)) return v.length > 0;
            return !arraysEqual(v, sv);
          });

          if (!serverMine || (hasExtraLocalKeys && draftAnswered >= serverAnswered)) {
            const mergedAnswers = {
              ...(serverMine?.answers || {}),
              ...localDraft.answers,
            };
            const mergedAttempt: QcmAttemptDocument = {
              id: user.uid,
              roomId,
              qcmId: targetQcmId,
              userId: user.uid,
              displayName: safeDisplayName,
              answers: mergedAnswers,
              currentIndex: localDraft.currentIndex,
              score: serverMine?.score ?? 0,
              totalQuestions: qcmSnapshotTarget.questions.length,
              submitted: false,
            };
            const mergedList = serverMine
              ? list.map((a) => (a.userId === user.uid ? mergedAttempt : a))
              : [...list, mergedAttempt];

            latestAnswersRef.current = mergedAnswers;
            setAttempts(mergedList);
            saveCachedQcmAttempts(roomId, targetQcmId, mergedList);
            if (userInteractedQcmRef.current !== targetQcmId) {
              setResumedBanner(true);
            }

            if (
              !snap.metadata.fromCache &&
              navigator.onLine &&
              syncedDraftForQcmRef.current !== targetQcmId
            ) {
              syncedDraftForQcmRef.current = targetQcmId;
              void enqueueAttemptWrite(
                qcmSnapshotTarget,
                {
                  answers: mergedAnswers,
                  currentIndex: localDraft.currentIndex,
                  score: 0,
                  submitted: false,
                },
                () => !cancelled
              );
            }
            return;
          }
        }

        if (list.length > 0 || !snap.metadata.fromCache) {
          latestAnswersRef.current = serverMine?.answers || {};
          setAttempts(list);
          saveCachedQcmAttempts(roomId, targetQcmId, list);

          if (serverMine && !serverMine.submitted && serverAnswered > 0) {
            saveLocalQcmDraft({
              roomId,
              qcmId: targetQcmId,
              lessonId: qcmSnapshotTarget.lessonId,
              userId: user.uid,
              answers: serverMine.answers,
              currentIndex: serverMine.currentIndex ?? 0,
              totalQuestions: qcmSnapshotTarget.questions.length,
              updatedAt: Date.now(),
            });
            saveActiveQcmResume({
              roomId,
              userId: user.uid,
              lessonId: qcmSnapshotTarget.lessonId,
              qcmId: targetQcmId,
              title: qcmSnapshotTarget.title,
              lessonTitle: qcmSnapshotTarget.lessonTitle,
              answeredCount: serverAnswered,
              totalQuestions: qcmSnapshotTarget.questions.length,
              currentIndex: serverMine.currentIndex ?? 0,
              wasOnQcmTab: true,
              updatedAt: Date.now(),
            });
            onResumeChangeRef.current?.();
            if (userInteractedQcmRef.current !== targetQcmId) {
              setResumedBanner(true);
            }
          }
        }
      },
      (err) => {
        if (navigator.onLine) {
          console.warn(`QCM attempts listener warning (${path}):`, err);
        }
      }
    );
    return () => {
      cancelled = true;
      unsub();
    };
  }, [roomId, activeQcm?.id, qcmView, user.uid]);

  const myAttempt = attempts.find((a) => a.userId === user.uid) || null;
  const partnerAttempts = attempts.filter((a) => a.userId !== user.uid);

  const wrongIndices = useMemo(() => {
    if (!activeQcm || !myAttempt?.submitted) return [] as number[];
    const list: number[] = [];
    activeQcm.questions.forEach((q, idx) => {
      const chosen = myAttempt.answers?.[String(idx)] || [];
      if (!arraysEqual(chosen, q.correctIndices)) {
        list.push(idx);
      }
    });
    return list;
  }, [activeQcm, myAttempt?.submitted, myAttempt?.answers]);

  const correctIndicesList = useMemo(() => {
    if (!activeQcm || !myAttempt?.submitted) return [] as number[];
    const list: number[] = [];
    activeQcm.questions.forEach((q, idx) => {
      const chosen = myAttempt.answers?.[String(idx)] || [];
      if (arraysEqual(chosen, q.correctIndices)) {
        list.push(idx);
      }
    });
    return list;
  }, [activeQcm, myAttempt?.submitted, myAttempt?.answers]);

  const displayedIndices = useMemo(() => {
    if (!activeQcm) return [] as number[];
    if (!myAttempt?.submitted || reviewFilter === 'all') {
      return activeQcm.questions.map((_, i) => i);
    }
    return reviewFilter === 'wrong' ? wrongIndices : correctIndicesList;
  }, [activeQcm, myAttempt?.submitted, reviewFilter, wrongIndices, correctIndicesList]);

  const drillMasteredCount = useMemo(() => {
    if (!activeQcm) return 0;
    return wrongIndices.filter((qIdx) => {
      if (!drillChecked[qIdx]) return false;
      const chosen = drillAnswers[qIdx] || [];
      return arraysEqual(chosen, activeQcm.questions[qIdx].correctIndices);
    }).length;
  }, [activeQcm, wrongIndices, drillChecked, drillAnswers]);

  const weakSpotReport = useMemo(() => {
    if (!activeQcm || !myAttempt?.submitted || !Array.isArray(activeQcm.questions) || activeQcm.questions.length === 0) {
      return null;
    }

    const moduleExam = isModuleWideQcm(activeQcm);
    const qcmModId = resolveQcmModuleId(activeQcm, lessons, modules);
    const candidateLessons = moduleExam
      ? lessons.filter((l) => resolveLessonModuleId(l, modules) === qcmModId)
      : (() => {
          const single = lessons.find((l) => l.id === activeQcm.lessonId) || activeLesson;
          return single ? [single] : [];
        })();

    const matchLessonByHint = (lessonHint: string, secHint: string): LessonDocument | null => {
      if (!moduleExam) return candidateLessons[0] || null;
      const normLesson = normalizeDiagText(lessonHint);
      if (normLesson) {
        const exact = candidateLessons.find((l) => normalizeDiagText(l.title) === normLesson);
        if (exact) return exact;
        const partial = candidateLessons.find((l) => {
          const lt = normalizeDiagText(l.title);
          return lt && (lt.includes(normLesson) || normLesson.includes(lt));
        });
        if (partial) return partial;
      }

      const normSec = normalizeDiagText(secHint.replace(/^[\d.\-)–—\s]+/, ''));
      if (normSec) {
        for (const l of candidateLessons) {
          const secs = l.cahierData?.sections || [];
          const hit = secs.some((s) => {
            const fr = normalizeDiagText((s.frenchTitle || '').replace(/^[\d.\-)–—\s]+/, ''));
            const dr = normalizeDiagText((s.darijaTitle || '').replace(/^[\d.\-)–—\s]+/, ''));
            return (fr && (fr === normSec || fr.includes(normSec) || normSec.includes(fr))) ||
              (dr && (dr === normSec || dr.includes(normSec) || normSec.includes(dr)));
          });
          if (hit) return l;
        }
      }
      return null;
    };

    interface SectionStat {
      name: string;
      correct: number;
      total: number;
    }
    interface ReportEntry {
      key: string;
      label: string;
      lesson: LessonDocument | null;
      moduleId: string;
      sectionHint: string;
      correct: number;
      total: number;
      pct: number;
      sections: Map<string, SectionStat>;
      weakestSection?: SectionStat;
    }

    const groups = new Map<string, ReportEntry>();

    activeQcm.questions.forEach((q, idx) => {
      const chosen = myAttempt.answers?.[String(idx)] || [];
      const isCorrect = arraysEqual(chosen, q.correctIndices);
      const rawRef = (q.sectionRef || '').trim();

      let lessonPrefix = '';
      let cleanSec = rawRef;
      const bracketMatch = rawRef.match(/^\[([^\]]+)\]\s*(.*)$/);
      if (bracketMatch) {
        lessonPrefix = bracketMatch[1].trim();
        cleanSec = bracketMatch[2].trim() || rawRef;
      } else if (moduleExam) {
        const sepMatch = rawRef.match(/^([^·|]{3,70}?)\s*[·|]\s*(.+)$/);
        if (sepMatch) {
          lessonPrefix = sepMatch[1].trim();
          cleanSec = sepMatch[2].trim();
        }
      }

      const matchedLesson = matchLessonByHint(lessonPrefix, cleanSec);
      const sectionDisplay = cleanSec || rawRef || 'Général du cours';

      const entryKey = moduleExam
        ? matchedLesson
          ? `lesson:${matchedLesson.id}`
          : `name:${normalizeDiagText(lessonPrefix || sectionDisplay) || 'autre'}`
        : `sec:${normalizeDiagText(sectionDisplay) || 'general'}`;

      const entryLabel = moduleExam
        ? matchedLesson?.title || lessonPrefix || sectionDisplay
        : sectionDisplay;

      const resolvedModId = matchedLesson
        ? resolveLessonModuleId(matchedLesson, modules)
        : qcmModId;

      let existing = groups.get(entryKey);
      if (!existing) {
        existing = {
          key: entryKey,
          label: entryLabel,
          lesson: matchedLesson,
          moduleId: resolvedModId,
          sectionHint: sectionDisplay,
          correct: 0,
          total: 0,
          pct: 0,
          sections: new Map<string, SectionStat>(),
        };
        groups.set(entryKey, existing);
      }

      existing.total += 1;
      if (isCorrect) existing.correct += 1;

      const secKey = normalizeDiagText(sectionDisplay) || 'general';
      const secStat = existing.sections.get(secKey) || { name: sectionDisplay, correct: 0, total: 0 };
      secStat.total += 1;
      if (isCorrect) secStat.correct += 1;
      existing.sections.set(secKey, secStat);
    });

    const entries = Array.from(groups.values()).map((entry) => {
      const pct = entry.total > 0 ? Math.round((entry.correct / entry.total) * 100) : 0;
      const sortedSecs = Array.from(entry.sections.values()).sort((a, b) => {
        const aPct = a.total > 0 ? a.correct / a.total : 1;
        const bPct = b.total > 0 ? b.correct / b.total : 1;
        if (aPct !== bPct) return aPct - bPct;
        return (b.total - b.correct) - (a.total - a.correct);
      });
      const weakestSection = sortedSecs[0];
      return {
        ...entry,
        pct,
        weakestSection,
        sectionHint: weakestSection?.name || entry.sectionHint,
      };
    });

    entries.sort((a, b) => {
      if (a.pct !== b.pct) return a.pct - b.pct;
      return (b.total - b.correct) - (a.total - a.correct);
    });

    const weakOnes = entries.filter((e) => e.pct < 75);
    return {
      isModuleExam: moduleExam,
      entries,
      weakCount: weakOnes.length,
      topWeakLabels: weakOnes.slice(0, 3).map((w) => w.label),
    };
  }, [activeQcm, myAttempt?.submitted, myAttempt?.answers, lessons, modules, activeLesson]);

  // Active 1s interval for Chrono examen countdown
  useEffect(() => {
    if (!activeQcm || qcmView !== 'quiz' || myAttempt?.submitted || !timerRunning) return;
    const id = window.setInterval(() => {
      setTimerRemainingSec((prev) => {
        const next = Math.max(0, prev - 1);
        saveLocalQcmTimer({
          roomId,
          userId: user.uid,
          qcmId: activeQcm.id,
          durationSec: timerDurationSec,
          remainingSec: next,
          running: next > 0,
          lastTickMs: Date.now(),
          updatedAt: Date.now(),
        });
        if (next === 0) {
          setTimerRunning(false);
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [activeQcm?.id, qcmView, myAttempt?.submitted, timerRunning, timerDurationSec, roomId, user.uid]);

  const handleSelectTimerPreset = (preset: TimerPresetKey) => {
    if (!activeQcm || timerRunning) return;
    const defaultAutoSec = Math.max(60, activeQcm.questions.length * 60);
    const sec = preset === 'auto' ? defaultAutoSec : Number(preset);
    setTimerPreset(preset);
    setTimerDurationSec(sec);
    setTimerRemainingSec(sec);
    setTimerHasStarted(false);
    clearLocalQcmTimer(roomId, user.uid, activeQcm.id);
  };

  const handleStartOrResumeTimer = () => {
    if (!activeQcm || myAttempt?.submitted) return;
    const startSec = timerRemainingSec <= 0 ? timerDurationSec : timerRemainingSec;
    setTimerRemainingSec(startSec);
    setTimerRunning(true);
    setTimerHasStarted(true);
    saveLocalQcmTimer({
      roomId,
      userId: user.uid,
      qcmId: activeQcm.id,
      durationSec: timerDurationSec,
      remainingSec: startSec,
      running: true,
      lastTickMs: Date.now(),
      updatedAt: Date.now(),
    });
  };

  const handlePauseTimer = () => {
    if (!activeQcm) return;
    setTimerRunning(false);
    saveLocalQcmTimer({
      roomId,
      userId: user.uid,
      qcmId: activeQcm.id,
      durationSec: timerDurationSec,
      remainingSec: timerRemainingSec,
      running: false,
      lastTickMs: null,
      updatedAt: Date.now(),
    });
  };

  const handleStopTimer = () => {
    if (!activeQcm) return;
    setTimerRunning(false);
    setTimerHasStarted(false);
    const defaultAutoSec = Math.max(60, activeQcm.questions.length * 60);
    const resetSec = timerPreset === 'auto' ? defaultAutoSec : Number(timerPreset);
    setTimerDurationSec(resetSec);
    setTimerRemainingSec(resetSec);
    clearLocalQcmTimer(roomId, user.uid, activeQcm.id);
  };

  // Smoothly scroll to first unanswered question once when resuming an unfinished quiz
  useEffect(() => {
    if (qcmView !== 'quiz' || !activeQcm || !myAttempt || myAttempt.submitted) return;
    if (autoScrolledQcmRef.current === activeQcm.id) return;
    if (userInteractedQcmRef.current === activeQcm.id) return;

    const answeredCount = countNonEmptyAnswers(myAttempt.answers);
    if (answeredCount <= 0) return;

    autoScrolledQcmRef.current = activeQcm.id;
    const firstUnanswered = activeQcm.questions.findIndex(
      (_, idx) => !(myAttempt.answers?.[String(idx)]?.length)
    );

    const timer = window.setTimeout(() => {
      if (firstUnanswered >= 0) {
        questionRefs.current[firstUnanswered]?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      } else {
        submitCardRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      }
    }, 120);

    return () => window.clearTimeout(timer);
  }, [qcmView, activeQcm?.id, myAttempt?.submitted, countNonEmptyAnswers(myAttempt?.answers)]);


  const handleToggleOption = (qIdx: number, optIdx: number, q: QcmQuestion) => {
    if (!activeQcm || (myAttempt && myAttempt.submitted)) return;

    userInteractedQcmRef.current = activeQcm.id;
    autoScrolledQcmRef.current = activeQcm.id;

    const currentMap: Record<string, number[]> = { ...latestAnswersRef.current };
    const prevSelected = currentMap[String(qIdx)] || [];
    let nextSelected: number[];

    if (q.type === 'multiple_choice' || q.correctIndices.length > 1) {
      nextSelected = prevSelected.includes(optIdx)
        ? prevSelected.filter((i) => i !== optIdx)
        : [...prevSelected, optIdx].sort((a, b) => a - b);
    } else {
      nextSelected = [optIdx];
    }

    currentMap[String(qIdx)] = nextSelected;
    latestAnswersRef.current = currentMap;

    const answeredCount = countNonEmptyAnswers(currentMap);
    const now = Date.now();

    if (answeredCount > 0) {
      saveLocalQcmDraft({
        roomId,
        qcmId: activeQcm.id,
        lessonId: activeQcm.lessonId,
        userId: user.uid,
        answers: currentMap,
        currentIndex: qIdx,
        totalQuestions: activeQcm.questions.length,
        updatedAt: now,
      });
      saveActiveQcmResume({
        roomId,
        userId: user.uid,
        lessonId: activeQcm.lessonId,
        qcmId: activeQcm.id,
        title: activeQcm.title,
        lessonTitle: activeQcm.lessonTitle,
        answeredCount,
        totalQuestions: activeQcm.questions.length,
        currentIndex: qIdx,
        wasOnQcmTab: true,
        updatedAt: now,
      });
      if (activeLesson) {
        setSelectedQcmForLesson(roomId, user.uid, activeLesson.id, activeQcm.id);
      }
    } else {
      clearLocalQcmDraft(roomId, user.uid, activeQcm.id);
      clearActiveQcmResume(roomId, user.uid, activeQcm.id);
    }
    onResumeChangeRef.current?.();

    const optimisticAttempt: QcmAttemptDocument = {
      id: user.uid,
      roomId,
      qcmId: activeQcm.id,
      userId: user.uid,
      displayName: safeDisplayName,
      answers: currentMap,
      currentIndex: qIdx,
      score: myAttempt?.score ?? 0,
      totalQuestions: activeQcm.questions.length,
      submitted: false,
    };
    setAttempts((prev) => {
      const exists = prev.some((a) => a.userId === user.uid);
      const next = exists
        ? prev.map((a) => (a.userId === user.uid ? optimisticAttempt : a))
        : [...prev, optimisticAttempt];
      saveCachedQcmAttempts(roomId, activeQcm.id, next);
      return next;
    });

    const targetId = activeQcm.id;
    void enqueueAttemptWrite(
      activeQcm,
      {
        answers: currentMap,
        currentIndex: qIdx,
        score: 0,
        submitted: false,
      },
      () => activeQcmIdRef.current === targetId
    );
  };

  const handleSubmitAttempt = async () => {
    if (!activeQcm || !myAttempt || myAttempt.submitted) return;
    const finalAnswers =
      countNonEmptyAnswers(latestAnswersRef.current) > 0
        ? { ...latestAnswersRef.current }
        : { ...myAttempt.answers };

    let score = 0;
    activeQcm.questions.forEach((q, idx) => {
      const chosen = finalAnswers[String(idx)] || [];
      if (arraysEqual(chosen, q.correctIndices)) {
        score += 1;
      }
    });

    clearLocalQcmDraft(roomId, user.uid, activeQcm.id);
    clearLocalQcmTimer(roomId, user.uid, activeQcm.id);
    clearActiveQcmResume(roomId, user.uid, activeQcm.id);
    setTimerRunning(false);
    setTimerHasStarted(false);
    setResumedBanner(false);
    onResumeChangeRef.current?.();

    setAttempts((prev) => {
      const next = prev.map((a) =>
        a.userId === user.uid ? { ...a, answers: finalAnswers, score, submitted: true } : a
      );
      saveCachedQcmAttempts(roomId, activeQcm.id, next);
      return next;
    });

    const targetId = activeQcm.id;
    await enqueueAttemptWrite(
      activeQcm,
      {
        answers: finalAnswers,
        currentIndex: myAttempt.currentIndex ?? 0,
        score,
        submitted: true,
      },
      () => activeQcmIdRef.current === targetId
    );
  };

  const handleRetake = async () => {
    if (!activeQcm || !myAttempt) return;

    const targetId = activeQcm.id;
    retakingRef.current = true;
    latestAnswersRef.current = {};
    serverDocExistsRef.current = false;
    setResumedBanner(false);
    setReviewFilter('all');
    setDrillMode(false);
    setDrillAnswers({});
    setDrillChecked({});
    clearLocalQcmDraft(roomId, user.uid, targetId);
    clearLocalQcmTimer(roomId, user.uid, targetId);
    clearActiveQcmResume(roomId, user.uid, targetId);
    handleStopTimer();
    onResumeChangeRef.current?.();

    setAttempts((prev) => {
      const next = prev.filter((a) => a.userId !== user.uid);
      saveCachedQcmAttempts(roomId, targetId, next);
      return next;
    });

    const attemptPath = `rooms/${roomId}/qcms/${targetId}/attempts/${user.uid}`;
    try {
      await writeChainRef.current.catch(() => {});
      await commitOfflineSafe(
        deleteDoc(doc(db, 'rooms', roomId, 'qcms', targetId, 'attempts', user.uid))
      );
    } catch (err) {
      retakingRef.current = false;
      console.warn(`QCM retake delete warning (${attemptPath}):`, err);
    }
  };

  const handleDeleteQcmConfirmed = async (qcmId: string) => {
    if (confirmDeleteQcmId !== qcmId) {
      setConfirmDeleteQcmId(qcmId);
      return;
    }
    setConfirmDeleteQcmId('');
    setDeletingQcmId(qcmId);
    try {
      purgeLocalQcmArtifacts(roomId, user.uid, qcmId);
      await onDeleteQcm(qcmId);
      setRemoteStatuses((prev) => {
        if (!prev[qcmId]) return prev;
        const next = { ...prev };
        delete next[qcmId];
        return next;
      });
      if (selectedQcmId === qcmId) {
        setSelectedQcmId('');
        setDrillMode(false);
      }
    } finally {
      setDeletingQcmId('');
    }
  };

  // Open a specific QCM card in quiz view
  const openQcmInQuizView = (qcm: QcmDocument, modId?: string) => {
    const modLessons = modId
      ? lessons.filter((l) => resolveLessonModuleId(l, modules) === modId)
      : [];
    const targetLesson =
      lessons.find((l) => l.id === qcm.lessonId) || modLessons[0] || activeLesson || lessons[0];
    if (!targetLesson) return;

    if (modId) {
      setBrowseModuleId(modId);
      onSelectModule?.(modId);
    }
    setSelectedZipId('');
    pendingOpenQcmIdRef.current = qcm.id;
    setSelectedQcmId(qcm.id);
    setSelectedQcmForLesson(roomId, user.uid, targetLesson.id, qcm.id);
    onSelectLesson(targetLesson.id);
    setQcmView('quiz');
  };

  const openZipQuizInView = (
    zip: StoredZipLesson,
    modId?: string,
    forceGenerator = false,
    openAiGenerator = false
  ) => {
    if (modId) {
      setBrowseModuleId(modId);
      onSelectModule?.(modId);
    }
    setSelectedZipId(zip.id);
    setZipForceGenerator(forceGenerator);
    setZipAiGeneratorOpen(openAiGenerator);
    if (forceGenerator) {
      setZipGeneratorTrigger((t) => t + 1);
    }
    setQcmView('quiz');
  };

  const openLessonAiGenerator = (lesson: LessonDocument, modId?: string) => {
    if (modId) {
      setBrowseModuleId(modId);
      onSelectModule?.(modId);
    }
    setSelectedZipId('');
    setZipForceGenerator(false);
    setZipAiGeneratorOpen(false);
    onSelectLesson(lesson.id);
    setShowLessonAiGenerator(true);
    setQcmView('quiz');
  };

  // Helper for rendering a compact 2-tap Delete button
  const renderDeleteButton = (qcmId: string, compact = false) => {
    const isConfirming = confirmDeleteQcmId === qcmId;
    const isDeleting = deletingQcmId === qcmId;
    return (
      <button
        type="button"
        disabled={isDeleting}
        onClick={(e) => {
          e.stopPropagation();
          void handleDeleteQcmConfirmed(qcmId);
        }}
        title={isConfirming ? 'Appuyez encore pour supprimer' : 'Supprimer ce QCM'}
        aria-label={isConfirming ? 'Confirmer la suppression du QCM' : 'Supprimer ce QCM'}
        className={`inline-flex items-center justify-center gap-1 rounded-xl font-semibold transition-all cursor-pointer shrink-0 ${
          compact ? 'min-h-[34px] text-[11px]' : 'min-h-[38px] text-xs'
        } ${
          isConfirming
            ? 'px-2.5 bg-red-600 text-white shadow-xs'
            : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 border border-transparent hover:border-red-200/70 dark:hover:border-red-900/50'
        }`}
      >
        {isDeleting ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        ) : isConfirming ? (
          <>
            <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
            <span>Confirmer</span>
          </>
        ) : (
          <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
        )}
      </button>
    );
  };

  const attachQcmModalNode = (
    <AttachQcmModal
      isOpen={showAttachQcmModal}
      onClose={() => setShowAttachQcmModal(false)}
      roomId={roomId}
      user={user}
      lessons={lessons}
      zipLessons={zipLessons}
      modules={modules}
      preselectedCourseKey={attachQcmCourseKey}
      onZipLessonUpdated={onZipLessonUpdated}
      onSuccessNotice={(msg) => setAttachSuccessBanner(msg)}
    />
  );

  const attachSuccessBannerNode = attachSuccessBanner ? (
    <div className="p-3.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-300 text-xs font-medium rounded-2xl flex items-center justify-between gap-2 shadow-xs">
      <div className="flex items-center gap-2 min-w-0">
        <CheckCircle2 className="w-4 h-4 shrink-0" />
        <span className="truncate">{attachSuccessBanner}</span>
      </div>
      <button
        type="button"
        onClick={() => setAttachSuccessBanner('')}
        aria-label="Fermer"
        className="w-6 h-6 inline-flex items-center justify-center rounded-lg hover:bg-emerald-100 dark:hover:bg-emerald-900/40 shrink-0 cursor-pointer"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  ) : null;

  // ---------------- LEVEL 1: MODULES GRID ----------------
  if (qcmView === 'modules') {
    void lifeTick;
    const terms = splitSearchTerms(moduleSearch);
    const hasSearch = terms.length > 0;

    const orphanLessonsList = lessons.filter((l) => resolveLessonModuleId(l, modules) === '__other__');
    const orphanQcmsList = qcms.filter((q) => resolveQcmModuleId(q, lessons, modules) === '__other__');
    const orphanZipsList = zipLessons.filter(
      (z) => resolveZipLessonModuleId(z, modules) === '__other__' && z.questions.length > 0
    );

    const moduleEntries: Array<{
      id: string;
      name: string;
      color?: ModuleItem['color'];
      modLessons: LessonDocument[];
      modQcms: QcmDocument[];
      modZips: StoredZipLesson[];
    }> = modules.map((mod) => ({
      id: mod.id,
      name: mod.name,
      color: mod.color,
      modLessons: lessons.filter((l) => resolveLessonModuleId(l, modules) === mod.id),
      modQcms: qcms.filter((q) => resolveQcmModuleId(q, lessons, modules) === mod.id),
      modZips: zipLessons.filter(
        (z) => resolveZipLessonModuleId(z, modules) === mod.id && z.questions.length > 0
      ),
    }));

    if (orphanLessonsList.length > 0 || orphanQcmsList.length > 0 || orphanZipsList.length > 0) {
      moduleEntries.push({
        id: '__other__',
        name: 'Autres cours',
        color: 'slate',
        modLessons: orphanLessonsList,
        modQcms: orphanQcmsList,
        modZips: orphanZipsList,
      });
    }

    const totalZipQuizCount = zipLessons.filter((z) => z.questions.length > 0).length;
    const totalBankCount = qcms.length + totalZipQuizCount;

    const filteredModules = hasSearch
      ? moduleEntries.filter((entry) => {
          if (textMatchesAllTerms(entry.name, terms)) return true;
          if (entry.modLessons.some((l) => textMatchesAllTerms(`${l.title} ${l.subject}`, terms))) {
            return true;
          }
          if (entry.modZips.some((z) => textMatchesAllTerms(`${z.titre} ${z.matiere}`, terms))) {
            return true;
          }
          if (entry.modQcms.some((q) => textMatchesAllTerms(`${q.title} ${q.lessonTitle}`, terms))) {
            return true;
          }
          return false;
        })
      : moduleEntries;

    const directQcmHits = hasSearch
      ? qcms.filter((q) => textMatchesAllTerms(`${q.title} ${q.lessonTitle}`, terms)).slice(0, 8)
      : [];

    const directZipHits = hasSearch
      ? zipLessons
          .filter(
            (z) => z.questions.length > 0 && textMatchesAllTerms(`${z.titre} ${z.matiere}`, terms)
          )
          .slice(0, 8)
      : [];

    const resumeQcmObj = inProgressQcm
      ? qcms.find((q) => q.id === inProgressQcm.qcmId) || null
      : null;
    const inProgressZipQcm = (() => {
      void zipAttemptTick;
      return getLatestInProgressZipQcm(user.uid, zipLessons);
    })();
    const preferZipResumeBanner = Boolean(
      inProgressZipQcm &&
        (!inProgressQcm || !resumeQcmObj || inProgressZipQcm.updatedAt > inProgressQcm.updatedAt)
    );
    const resumeZipTarget = inProgressZipQcm
      ? zipLessons.find((z) => z.id === inProgressZipQcm.zipId) || null
      : null;

    return (
      <>
      <div className="space-y-6 animate-settle">
        {attachSuccessBannerNode}
        <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 pt-1">
          <div className="space-y-1 min-w-0">
            <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight">
              Studio QCM par Modules
            </h1>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 tabular-nums">
              {totalBankCount} QCM disponibles · choisissez un module ou lancez un quiz
            </p>
          </div>

          <button
            type="button"
            onClick={() => handleOpenAttachQcm()}
            className="min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 border border-rose-200/90 dark:border-rose-900/50 hover:bg-rose-100 dark:hover:bg-rose-950/70 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer shrink-0 self-start sm:self-auto"
          >
            <ListPlus className="w-4 h-4" />
            <span>Mettre un QCM à un cours</span>
          </button>
        </header>

        {/* Quick Search across Modules, Courses & Active QCMs */}
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-500"
            strokeWidth={1.85}
          />
          <input
            type="search"
            dir="auto"
            value={moduleSearch}
            onChange={(e) => setModuleSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && moduleSearch) setModuleSearch('');
            }}
            placeholder="Rechercher un module, un cours ou un QCM..."
            aria-label="Rechercher un module, un cours ou un QCM"
            className="w-full min-h-[44px] pl-10 pr-10 py-2.5 text-sm bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-stone-200/90 dark:border-white/[0.09] rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] focus:outline-none focus:ring-2 focus:ring-rose-600/80"
          />
          {hasSearch && (
            <button
              type="button"
              onClick={() => setModuleSearch('')}
              aria-label="Effacer la recherche"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 w-7 h-7 inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.08] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Dedicated "Ajouter QCM à un cours" Banner */}
        <section className="bg-stone-50/80 dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-rose-700 dark:text-rose-400">
              <ListPlus className="w-4 h-4 shrink-0" />
              <span>Ajouter des séries QCM à vos anciens cours</span>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Importez un fichier .json / .zip, collez du JSON ou saisissez des questions pour les cours qui n’ont pas encore d’exercices.
            </p>
          </div>
          <button
            type="button"
            onClick={() => handleOpenAttachQcm()}
            className="min-h-[38px] inline-flex items-center justify-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 dark:hover:bg-stone-100 rounded-xl transition-all whitespace-nowrap shrink-0 cursor-pointer sm:self-center"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Mettre un QCM</span>
          </button>
        </section>

        {/* Direct "Générer QCM" course selector across ALL courses (Cahier + ZIP) */}
        {(() => {
          const genZipOptions = zipLessons;
          const genLessonOptions = orderedLessons;
          const firstKey = genZipOptions[0]
            ? `zip:${genZipOptions[0].id}`
            : genLessonOptions[0]
            ? `lesson:${genLessonOptions[0].id}`
            : '';
          const activeKey =
            quickGenCourseKey &&
            (genZipOptions.some((z) => `zip:${z.id}` === quickGenCourseKey) ||
              genLessonOptions.some((l) => `lesson:${l.id}` === quickGenCourseKey))
              ? quickGenCourseKey
              : firstKey;

          if (!activeKey) return null;

          return (
            <section className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
              <div className="min-w-0 flex-1 space-y-1.5">
                <label
                  htmlFor="qcm-quick-gen-course"
                  className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
                >
                  Générer un QCM Gemini depuis n’importe quel cours (max 50 Q)
                </label>
                <select
                  id="qcm-quick-gen-course"
                  value={activeKey}
                  onChange={(e) => setQuickGenCourseKey(e.target.value)}
                  className="w-full min-h-[42px] px-3 py-2 text-xs sm:text-sm font-medium bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                >
                  {genZipOptions.map((z) => {
                    const modId = resolveZipLessonModuleId(z, modules);
                    const modObj = modules.find((m) => m.id === modId);
                    const modTitle = modObj ? splitModuleTitle(modObj.name).title : z.matiere;
                    return (
                      <option key={`zip:${z.id}`} value={`zip:${z.id}`}>
                        {modTitle} — {z.titre} ({z.questions.length} Q)
                      </option>
                    );
                  })}
                  {genLessonOptions.map((l) => {
                    const modId = resolveLessonModuleId(l, modules);
                    const modObj = modules.find((m) => m.id === modId);
                    const modTitle = modObj ? splitModuleTitle(modObj.name).title : l.subject;
                    const qCount = qcms.filter(
                      (q) => !isModuleWideQcm(q) && q.lessonId === l.id
                    ).length;
                    return (
                      <option key={`lesson:${l.id}`} value={`lesson:${l.id}`}>
                        {modTitle} — {l.title} ({qCount} QCM)
                      </option>
                    );
                  })}
                </select>
              </div>

              <button
                type="button"
                onClick={() => {
                  if (activeKey.startsWith('zip:')) {
                    const zId = activeKey.slice(4);
                    const targetZip = zipLessons.find((z) => z.id === zId);
                    if (targetZip) {
                      const modId = resolveZipLessonModuleId(targetZip, modules);
                      openZipQuizInView(targetZip, modId, true, true);
                    }
                  } else if (activeKey.startsWith('lesson:')) {
                    const lId = activeKey.slice(7);
                    const targetLesson = lessons.find((l) => l.id === lId);
                    if (targetLesson) {
                      const modId = resolveLessonModuleId(targetLesson, modules);
                      openLessonAiGenerator(targetLesson, modId);
                    }
                  }
                }}
                className="min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl shadow-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer sm:self-end"
              >
                <Sparkles className="w-4 h-4" />
                <span>Générer QCM</span>
              </button>
            </section>
          );
        })()}

        {/* Bandeau Reprendre si un QCM est en cours */}
        {preferZipResumeBanner && inProgressZipQcm && resumeZipTarget ? (
          <section className="bg-amber-50/80 dark:bg-amber-950/25 border border-amber-200/85 dark:border-amber-500/25 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold text-amber-800 dark:text-amber-300 tabular-nums">
                <span>
                  En cours · {inProgressZipQcm.answeredCount}/{inProgressZipQcm.totalQuestions} répondues
                </span>
              </div>
              <div className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                {inProgressZipQcm.titre}
              </div>
              <div className="text-xs text-slate-600 dark:text-slate-400 truncate">
                {inProgressZipQcm.matiere}
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                const modId = resolveZipLessonModuleId(resumeZipTarget, modules);
                openZipQuizInView(resumeZipTarget, modId, false);
              }}
              className="group min-h-[42px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 dark:bg-amber-600 dark:hover:bg-amber-500 active:scale-[0.97] rounded-xl transition-all shrink-0 cursor-pointer"
            >
              <span>Reprendre</span>
              <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
            </button>
          </section>
        ) : inProgressQcm && resumeQcmObj && (
          <section className="bg-amber-50/80 dark:bg-amber-950/25 border border-amber-200/85 dark:border-amber-500/25 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold text-amber-800 dark:text-amber-300 tabular-nums">
                <span>
                  En cours · {inProgressQcm.answeredCount}/{inProgressQcm.totalQuestions} répondues
                </span>
                <span className="inline-flex items-center gap-1 font-medium text-amber-700/85 dark:text-amber-300/85">
                  <Clock className="w-3 h-3" />
                  {formatQcmRemainingTime(resumeQcmObj)}
                </span>
              </div>
              <div className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                {inProgressQcm.title}
              </div>
              <div className="text-xs text-slate-600 dark:text-slate-400 truncate">
                {inProgressQcm.lessonTitle}
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                if (onResumeInProgressQcm) {
                  onResumeInProgressQcm(inProgressQcm);
                } else {
                  const modId = resolveQcmModuleId(resumeQcmObj, lessons, modules);
                  openQcmInQuizView(resumeQcmObj, modId);
                }
              }}
              className="group min-h-[42px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 dark:bg-amber-600 dark:hover:bg-amber-500 active:scale-[0.97] rounded-xl transition-all shrink-0 cursor-pointer"
            >
              <span>Reprendre</span>
              <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
            </button>
          </section>
        )}

        {/* Direct QCM search matches when filtering */}
        {hasSearch && (directQcmHits.length > 0 || directZipHits.length > 0) && (
          <section className="space-y-2.5">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-0.5">
              QCM correspondants
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {directZipHits.map((zip) => {
                void zipAttemptTick;
                const modId = resolveZipLessonModuleId(zip, modules);
                const roomZipAttempts = getRoomAttemptsForZip(zip.id);
                const myRemoteZip = roomZipAttempts.find((a) => a.userId === user.uid) || null;
                const partnerZipAttempts = roomZipAttempts.filter((a) => a.userId !== user.uid);
                const localStatus = getZipQcmStatus(user.uid, zip.id, zip.questions.length);
                const status =
                  localStatus.kind !== 'idle'
                    ? localStatus
                    : myRemoteZip?.submitted
                    ? {
                        kind: 'submitted' as const,
                        answeredCount: myRemoteZip.answeredCount,
                        score: myRemoteZip.score,
                        totalQuestions: myRemoteZip.totalQuestions,
                      }
                    : localStatus;
                return (
                  <div
                    key={`zip_${zip.id}`}
                    className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-3.5 flex items-center justify-between gap-3"
                  >
                    <button
                      type="button"
                      onClick={() => openZipQuizInView(zip, modId)}
                      className="min-w-0 flex-1 text-left space-y-1 cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5 text-[11px] font-medium">
                        <span className="text-slate-500 dark:text-slate-400 truncate">
                          {zip.matiere}
                        </span>
                      </div>
                      <div className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                        {zip.titre}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {status.kind === 'submitted' ? (
                          <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                            Terminé · {formatScoreOn20(status.score, status.totalQuestions)}/20
                          </span>
                        ) : status.kind === 'in_progress' ? (
                          <span className="text-amber-700 dark:text-amber-400 font-semibold">
                            En cours · {status.answeredCount}/{status.totalQuestions}
                          </span>
                        ) : (
                          <span>{zip.questions.length} questions</span>
                        )}
                        {partnerZipAttempts.map((pa) => (
                          <span key={pa.userId} className="text-slate-600 dark:text-slate-300">
                            {pa.displayName} :{' '}
                            <strong className="text-slate-900 dark:text-slate-100">
                              {pa.submitted
                                ? `${formatScoreOn20(pa.score, pa.totalQuestions)}/20`
                                : `${pa.answeredCount}/${pa.totalQuestions}`}
                            </strong>
                          </span>
                        ))}
                      </div>
                    </button>
                  </div>
                );
              })}

              {directQcmHits.map((qcm) => {
                const modId = resolveQcmModuleId(qcm, lessons, modules);
                const status = getQcmStatusForCard(qcm);
                const isModWide = isModuleWideQcm(qcm);
                return (
                  <div
                    key={qcm.id}
                    className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-3.5 flex items-center justify-between gap-3"
                  >
                    <button
                      type="button"
                      onClick={() => openQcmInQuizView(qcm, modId)}
                      className="min-w-0 flex-1 text-left space-y-1 cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5 text-[11px] font-medium">
                        {isModWide && (
                          <span className="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300 font-semibold">
                            Module
                          </span>
                        )}
                        <span className="text-slate-500 dark:text-slate-400 truncate">
                          {qcm.lessonTitle}
                        </span>
                      </div>
                      <div className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                        {qcm.title}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {status.kind === 'submitted' ? (
                          <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                            Terminé · {formatScoreOn20(status.score, status.totalQuestions)}/20
                          </span>
                        ) : status.kind === 'in_progress' ? (
                          <span className="text-amber-700 dark:text-amber-400 font-semibold">
                            En cours · {status.answeredCount}/{status.totalQuestions}
                          </span>
                        ) : (
                          <span>{qcm.count} questions</span>
                        )}
                        <span>· {formatQcmRemainingTime(qcm)}</span>
                      </div>
                    </button>
                    {renderDeleteButton(qcm.id, true)}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Modules Grid */}
        <section aria-label="Modules QCM">
          {filteredModules.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredModules.map((entry, idx) => {
                const cover = getModuleCover(entry.name, entry.color, entry.id);
                const { kicker, title } = splitModuleTitle(entry.name);
                const numLabel = String(idx + 1).padStart(2, '0');
                const modExamsCount = entry.modQcms.filter((q) => isModuleWideQcm(q)).length;
                const inProgressCount =
                  entry.modQcms.filter((q) => getQcmStatusForCard(q).kind === 'in_progress').length +
                  entry.modZips.filter(
                    (z) => getZipQcmStatus(user.uid, z.id, z.questions.length).kind === 'in_progress'
                  ).length;
                const combinedCourseCount = entry.modLessons.length + entry.modZips.length;
                const combinedQcmCount = entry.modQcms.length + entry.modZips.length;

                return (
                  <article
                    key={entry.id}
                    className={`group relative h-40 sm:h-44 rounded-2xl overflow-hidden ${cover.gradient} shadow-[0_6px_20px_-10px_rgba(15,23,42,0.28)] dark:shadow-[0_12px_32px_-12px_rgba(0,0,0,0.75)] hover:shadow-[0_18px_36px_-14px_rgba(15,23,42,0.38)] hover:-translate-y-0.5 active:scale-[0.99] transition-all duration-300`}
                  >
                    <ModuleCoverBackdrop cover={cover} alt={title} interactive />
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-white/10 group-hover:ring-white/25 transition-all duration-300"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setBrowseModuleId(entry.id);
                        onSelectModule?.(entry.id);
                        setQcmView('module');
                      }}
                      className="relative z-10 w-full h-full px-5 py-4 flex flex-col justify-between text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-rose-400 rounded-2xl cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium tracking-wider uppercase text-white/65 tabular-nums truncate">
                          {kicker ? `${numLabel} · ${kicker}` : numLabel}
                        </span>
                        {inProgressCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-300 tabular-nums shrink-0">
                            <span className="w-1.5 h-1.5 rounded-full bg-amber-300" aria-hidden="true" />
                            {inProgressCount} en cours
                          </span>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <h2 className="max-w-[85%] text-base sm:text-[17px] font-bold text-white font-display leading-snug line-clamp-2 [text-wrap:balance]">
                          {title}
                        </h2>
                        <div className="flex items-center justify-between gap-2 text-xs text-white/80 tabular-nums">
                          <span className="truncate">
                            {combinedCourseCount} cours · {combinedQcmCount} QCM
                            {modExamsCount > 0 ? ` (${modExamsCount} exam.)` : ''}
                          </span>
                          <ChevronRight className="w-4 h-4 text-white/75 group-hover:translate-x-1 transition-transform shrink-0" />
                        </div>
                      </div>
                    </button>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center space-y-3">
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Aucun module ou QCM trouvé pour « {moduleSearch} »
              </p>
              <button
                type="button"
                onClick={() => setModuleSearch('')}
                className="min-h-[38px] px-4 py-1.5 text-xs font-semibold text-white bg-slate-900 dark:bg-white dark:text-slate-900 rounded-xl cursor-pointer"
              >
                Tout afficher
              </button>
            </div>
          )}
        </section>
      </div>
      {attachQcmModalNode}
      </>
    );
  }

  // ---------------- LEVEL 2: MODULE EXAM & ORDERED LESSONS QCM VIEW ----------------
  if (qcmView === 'module') {
    void lifeTick;
    const effectiveModId = browseModuleId || activeLessonModuleId || modules[0]?.id || '__other__';
    const currentMod: ModuleItem =
      modules.find((m) => m.id === effectiveModId) || {
        id: '__other__',
        name: 'Autres cours',
        color: 'slate',
        order: 9999,
        createdBy: user.uid,
      };
    const modLessonsRaw = lessons.filter(
      (l) => resolveLessonModuleId(l, modules) === currentMod.id
    );
    const modZipsRaw = zipLessons.filter(
      (z) => resolveZipLessonModuleId(z, modules) === currentMod.id
    );

    const lessonByKey = new Map<string, LessonDocument>();
    const zipByKey = new Map<string, StoredZipLesson>();
    const combinedProxies: LessonDocument[] = [];

    for (const l of modLessonsRaw) {
      const k = `lesson:${l.id}`;
      lessonByKey.set(k, l);
      combinedProxies.push({ ...l, id: k });
    }
    for (const z of modZipsRaw) {
      const k = `zip:${z.id}`;
      zipByKey.set(k, z);
      combinedProxies.push({ ...zipToSortLessonProxy(z), id: k });
    }

    const sortedCourseProxies = sortLessonsSmart(combinedProxies);
    const orderedCourseEntries: Array<
      (MixedModuleCourseEntry & { kind: 'lesson'; lesson: LessonDocument }) |
        (MixedModuleCourseEntry & { kind: 'zip'; zip: StoredZipLesson })
    > = [];

    for (const item of sortedCourseProxies) {
      if (item.id.startsWith('zip:')) {
        const z = zipByKey.get(item.id);
        if (z) orderedCourseEntries.push({ kind: 'zip', id: z.id, sortItem: item, zip: z });
      } else {
        const l = lessonByKey.get(item.id);
        if (l) orderedCourseEntries.push({ kind: 'lesson', id: l.id, sortItem: item, lesson: l });
      }
    }

    const modQcms = qcms.filter(
      (q) => resolveQcmModuleId(q, lessons, modules) === currentMod.id
    );
    const moduleWideQcms = modQcms.filter((q) => isModuleWideQcm(q));
    const modCover = getModuleCover(currentMod.name, currentMod.color, currentMod.id);
    const modTitle = splitModuleTitle(currentMod.name).title;
    const modZipQuizCount = modZipsRaw.filter((z) => z.questions.length > 0).length;

    return (
      <>
      <div className="space-y-6 animate-settle">
        {attachSuccessBannerNode}
        {/* Module Header Banner */}
        <section
          className={`relative rounded-2xl overflow-hidden ${modCover.gradient} p-5 sm:p-6 shadow-[0_10px_28px_-12px_rgba(15,23,42,0.35)]`}
        >
          <ModuleCoverBackdrop cover={modCover} alt={modTitle} />
          <div className="relative z-10 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
            <div className="space-y-2 min-w-0">
              <button
                type="button"
                onClick={() => setQcmView('modules')}
                className="group inline-flex items-center gap-1.5 text-xs font-semibold text-white/85 hover:text-white bg-black/25 hover:bg-black/35 backdrop-blur-xs px-3 py-1.5 rounded-xl transition-all cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5 group-hover:-translate-x-0.5 transition-transform" />
                <span>Tous les modules</span>
              </button>
              <h1 className="text-2xl sm:text-3xl font-bold text-white font-display tracking-tight">
                {modTitle}
              </h1>
              <p className="text-xs sm:text-sm text-white/80 tabular-nums">
                {orderedCourseEntries.length} cours · {modQcms.length + modZipQuizCount} QCM disponibles
              </p>
            </div>
          </div>
        </section>

        {/* Examens de tout le module (uniquement si déjà enregistrés) */}
        {moduleWideQcms.length > 0 && (
          <section className="space-y-3">
            <div className="flex items-center gap-2 px-0.5">
              <Layers className="w-4 h-4 text-rose-700 dark:text-rose-400" />
              <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display">
                Examens du module
              </h2>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {moduleWideQcms.map((qcm) => {
                const status = getQcmStatusForCard(qcm);
                const partnerAttempts = getPartnerAttemptsForQcm(qcm.id);
                return (
                  <div
                    key={qcm.id}
                    className="bg-white dark:bg-[#121722] border border-rose-200/75 dark:border-rose-500/20 rounded-2xl p-4 flex items-center justify-between gap-3 shadow-xs hover:border-rose-300 dark:hover:border-rose-500/40 transition-all"
                  >
                    <button
                      type="button"
                      onClick={() => openQcmInQuizView(qcm, currentMod.id)}
                      className="min-w-0 flex-1 text-left space-y-1.5 cursor-pointer"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2 py-0.5 rounded-md text-[10.5px] font-semibold bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300">
                          Examen module
                        </span>
                        {status.kind === 'submitted' ? (
                          <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                            Terminé · {formatScoreOn20(status.score, status.totalQuestions)}/20
                          </span>
                        ) : status.kind === 'in_progress' ? (
                          <span className="text-[11px] font-semibold text-amber-700 dark:text-amber-400 tabular-nums">
                            En cours · {status.answeredCount}/{status.totalQuestions}
                          </span>
                        ) : (
                          <span className="text-[11px] text-slate-500 dark:text-slate-400">
                            À faire
                          </span>
                        )}
                      </div>
                      <div className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                        {qcm.title}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        <span>
                          {qcm.count} Q · {DIFFICULTY_LABELS[qcm.difficulty]} ·{' '}
                          {FORMAT_LABELS[qcm.format]}
                        </span>
                        <span className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400">
                          <Clock className="w-3 h-3" />
                          {formatQcmRemainingTime(qcm)}
                        </span>
                      </div>
                      {partnerAttempts.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 tabular-nums pt-0.5">
                          <Users className="w-3 h-3 text-rose-600 dark:text-rose-400 shrink-0" />
                          {partnerAttempts.map((pa) => {
                            const paTotal = qcm.questions.length || qcm.count || pa.totalQuestions || 1;
                            return (
                              <span key={pa.userId}>
                                {pa.displayName} :{' '}
                                <strong className="text-slate-900 dark:text-slate-100">
                                  {pa.submitted
                                    ? `${formatScoreOn20(pa.score, paTotal)}/20`
                                    : `${countNonEmptyAnswers(pa.answers)}/${paTotal}`}
                                </strong>
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </button>
                    {renderDeleteButton(qcm.id, true)}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Ordered Courses & Lesson QCMs (Cahier + ZIP dans l'ordre) */}
        <section className="space-y-3">
          <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display px-0.5">
            Cours et banque QCM du module
          </h2>

          {orderedCourseEntries.length > 0 ? (
            <div className="space-y-3">
              {orderedCourseEntries.map((entry, idx) => {
                if (entry.kind === 'zip') {
                  void zipAttemptTick;
                  const zip = entry.zip;
                  const generated = getZipGeneratedQcm(user.uid, zip.id);
                  const roomZipAttempts = getRoomAttemptsForZip(zip.id);
                  const myRemoteZip = roomZipAttempts.find((a) => a.userId === user.uid) || null;
                  const partnerZipAttempts = roomZipAttempts.filter((a) => a.userId !== user.uid);
                  const localStatus = getZipQcmStatus(user.uid, zip.id, zip.questions.length);
                  const effectiveStatus =
                    localStatus.kind === 'submitted'
                      ? localStatus
                      : myRemoteZip?.submitted
                      ? {
                          kind: 'submitted' as const,
                          answeredCount: myRemoteZip.answeredCount,
                          score: myRemoteZip.score,
                          totalQuestions: myRemoteZip.totalQuestions,
                        }
                      : localStatus.kind === 'in_progress'
                      ? localStatus
                      : myRemoteZip && myRemoteZip.answeredCount > 0
                      ? {
                          kind: 'in_progress' as const,
                          answeredCount: myRemoteZip.answeredCount,
                          score: 0,
                          totalQuestions: myRemoteZip.totalQuestions,
                        }
                      : localStatus;
                  const showZipResultCard =
                    zip.questions.length > 0 &&
                    (Boolean(generated) ||
                      effectiveStatus.kind !== 'idle' ||
                      partnerZipAttempts.length > 0);
                  const easyC = zip.questions.filter((q) => q.difficulty === 'facile').length;
                  const medC = zip.questions.filter((q) => q.difficulty === 'moyen').length;
                  const hardC = zip.questions.filter((q) => q.difficulty === 'difficile').length;

                  return (
                    <div
                      key={`zip_${zip.id}`}
                      className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <span className="w-7 h-7 rounded-lg bg-stone-100 dark:bg-white/[0.06] text-xs font-semibold text-slate-600 dark:text-slate-300 inline-flex items-center justify-center tabular-nums shrink-0">
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          <div className="min-w-0">
                            <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                              {zip.titre}
                            </h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                              {zip.questions.length > 0
                                ? `${zip.questions.length} Q disponibles · Facile ${easyC} · Moyen ${medC} · Difficile ${hardC}`
                                : 'Aucun QCM enregistré'}
                            </p>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleOpenAttachQcm(`zip:${zip.id}`)}
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Ajouter QCM</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => openZipQuizInView(zip, currentMod.id, true, true)}
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Sparkles className="w-3.5 h-3.5" />
                            <span>{zip.questions.length > 0 ? 'Générer IA' : 'Générer QCM IA'}</span>
                          </button>
                        </div>
                      </div>

                      {showZipResultCard && (
                        <div className="space-y-2 pt-2 border-t border-stone-100 dark:border-white/[0.06]">
                          <div className="rounded-xl bg-stone-50/90 dark:bg-[#0b0e14] border border-stone-200/75 dark:border-white/[0.07] px-3.5 py-2.5 flex items-center justify-between gap-3 hover:border-stone-300 dark:hover:border-white/[0.16] transition-colors">
                            <button
                              type="button"
                              onClick={() =>
                                openZipQuizInView(
                                  zip,
                                  currentMod.id,
                                  !generated && effectiveStatus.kind === 'idle'
                                )
                              }
                              className="min-w-0 flex-1 text-left space-y-1 cursor-pointer"
                            >
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                                  QCM · {zip.titre}
                                </span>
                                {effectiveStatus.kind === 'submitted' ? (
                                  <span className="px-2 py-0.5 rounded-md text-[10.5px] font-semibold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 tabular-nums">
                                    Vous ·{' '}
                                    {formatScoreOn20(
                                      effectiveStatus.score,
                                      effectiveStatus.totalQuestions
                                    )}
                                    /20 ({effectiveStatus.score}/{effectiveStatus.totalQuestions})
                                  </span>
                                ) : effectiveStatus.kind === 'in_progress' ? (
                                  <span className="px-2 py-0.5 rounded-md text-[10.5px] font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 tabular-nums">
                                    En cours · {effectiveStatus.answeredCount}/
                                    {effectiveStatus.totalQuestions}
                                  </span>
                                ) : (
                                  <span className="px-2 py-0.5 rounded-md text-[10.5px] font-medium bg-stone-200/80 dark:bg-white/[0.08] text-slate-600 dark:text-slate-300">
                                    Prêt
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                {generated && (
                                  <span>
                                    {generated.questionIndices.length} Q ·{' '}
                                    {generated.difficultyFilter === 'all'
                                      ? 'Facile · Moyen · Difficile'
                                      : DIFFICULTY_LABELS[generated.difficultyFilter]}
                                  </span>
                                )}
                                {partnerZipAttempts.map((pa) => (
                                  <span
                                    key={pa.userId}
                                    className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300"
                                  >
                                    <Users className="w-3 h-3 text-rose-600 dark:text-rose-400 shrink-0" />
                                    {pa.displayName} :{' '}
                                    <strong className="text-slate-900 dark:text-slate-100">
                                      {pa.submitted
                                        ? `${formatScoreOn20(pa.score, pa.totalQuestions)}/20 (${pa.score}/${pa.totalQuestions})`
                                        : `En cours (${pa.answeredCount}/${pa.totalQuestions})`}
                                    </strong>
                                  </span>
                                ))}
                              </div>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                }

                const lesson = entry.lesson;
                const courseQcms = modQcms.filter(
                  (q) => !isModuleWideQcm(q) && q.lessonId === lesson.id
                );

                return (
                  <div
                    key={lesson.id}
                    className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <span className="w-7 h-7 rounded-lg bg-stone-100 dark:bg-white/[0.06] text-xs font-semibold text-slate-600 dark:text-slate-300 inline-flex items-center justify-center tabular-nums shrink-0">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <div className="min-w-0">
                          <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                            {lesson.title}
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                            {lesson.cahierData.sections.length} sections ·{' '}
                            {courseQcms.length > 0
                              ? `${courseQcms.length} QCM disponible${courseQcms.length > 1 ? 's' : ''}`
                              : 'Aucun QCM enregistré'}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleOpenAttachQcm(`lesson:${lesson.id}`)}
                          className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Mettre un QCM</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => openLessonAiGenerator(lesson, currentMod.id)}
                          className="min-h-[36px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Sparkles className="w-3.5 h-3.5" />
                          <span>Générer IA</span>
                        </button>
                      </div>
                    </div>

                    {courseQcms.length > 0 && (
                      <div className="space-y-2 pt-2 border-t border-stone-100 dark:border-white/[0.06]">
                        {courseQcms.map((qcm) => {
                          const status = getQcmStatusForCard(qcm);
                          const partnerAttempts = getPartnerAttemptsForQcm(qcm.id);
                          return (
                            <div
                              key={qcm.id}
                              className="rounded-xl bg-stone-50/90 dark:bg-[#0b0e14] border border-stone-200/75 dark:border-white/[0.07] px-3.5 py-2.5 flex items-center justify-between gap-3 hover:border-stone-300 dark:hover:border-white/[0.16] transition-colors"
                            >
                              <button
                                type="button"
                                onClick={() => openQcmInQuizView(qcm, currentMod.id)}
                                className="min-w-0 flex-1 text-left space-y-1 cursor-pointer"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                                    {qcm.title}
                                  </span>
                                  {status.kind === 'submitted' ? (
                                    <span className="px-2 py-0.5 rounded-md text-[10.5px] font-semibold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 tabular-nums">
                                      Terminé ·{' '}
                                      {formatScoreOn20(status.score, status.totalQuestions)}/20
                                    </span>
                                  ) : status.kind === 'in_progress' ? (
                                    <span className="px-2 py-0.5 rounded-md text-[10.5px] font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 tabular-nums">
                                      En cours · {status.answeredCount}/{status.totalQuestions}
                                    </span>
                                  ) : (
                                    <span className="px-2 py-0.5 rounded-md text-[10.5px] font-medium bg-stone-200/80 dark:bg-white/[0.08] text-slate-600 dark:text-slate-300">
                                      À faire
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                  <span>
                                    {qcm.count} Q · {DIFFICULTY_LABELS[qcm.difficulty]} ·{' '}
                                    {FORMAT_LABELS[qcm.format]}
                                  </span>
                                  <span className="inline-flex items-center gap-1">
                                    <Clock className="w-3 h-3" />
                                    {formatQcmRemainingTime(qcm)}
                                  </span>
                                  {partnerAttempts.map((pa) => {
                                    const paTotal = qcm.questions.length || qcm.count || pa.totalQuestions || 1;
                                    return (
                                      <span
                                        key={pa.userId}
                                        className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300"
                                      >
                                        <Users className="w-3 h-3 text-rose-600 dark:text-rose-400 shrink-0" />
                                        {pa.displayName} :{' '}
                                        <strong className="text-slate-900 dark:text-slate-100">
                                          {pa.submitted
                                            ? `${formatScoreOn20(pa.score, paTotal)}/20`
                                            : `${countNonEmptyAnswers(pa.answers)}/${paTotal}`}
                                        </strong>
                                      </span>
                                    );
                                  })}
                                </div>
                              </button>
                              {renderDeleteButton(qcm.id, true)}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center text-sm text-slate-600 dark:text-slate-400">
              Aucun cours dans ce module pour le moment. Importez un fichier ZIP depuis le tableau de bord.
            </div>
          )}
        </section>
      </div>
      {attachQcmModalNode}
      </>
    );
  }

  // ---------------- LEVEL 3: ACTIVE QUIZ STUDIO ----------------
  const activeZip = selectedZipId
    ? zipLessons.find((z) => z.id === selectedZipId) || null
    : null;

  if (activeZip) {
    const zipModId = resolveZipLessonModuleId(activeZip, modules);
    const zipMod = modules.find((m) => m.id === (browseModuleId || zipModId));
    const switcherLessons = orderedLessons.filter((l) =>
      qcms.some((q) => !isModuleWideQcm(q) && q.lessonId === l.id)
    );
    const unifiedCourseSelect =
      switcherLessons.length > 0 || zipLessons.length > 0 ? (
        <select
          value={`zip:${activeZip.id}`}
          onChange={(e) => {
            const val = e.target.value;
            if (val.startsWith('zip:')) {
              setZipForceGenerator(false);
              setSelectedZipId(val.slice(4));
            } else if (val.startsWith('lesson:')) {
              setZipForceGenerator(false);
              setSelectedZipId('');
              onSelectLesson(val.slice(7));
            }
          }}
          aria-label="Choisir le cours"
          className="min-h-[42px] sm:min-h-[38px] w-full sm:w-auto sm:max-w-xs min-w-0 px-3 py-1.5 text-xs font-medium bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
        >
          {switcherLessons.map((l) => (
            <option key={`lesson:${l.id}`} value={`lesson:${l.id}`}>
              {l.subject} — {l.title}
            </option>
          ))}
          {zipLessons
            .filter((z) => z.questions.length > 0)
            .map((z) => (
              <option key={`zip:${z.id}`} value={`zip:${z.id}`}>
                {z.matiere} — {z.titre}
              </option>
            ))}
        </select>
      ) : null;

    return (
      <>
      <div className="space-y-5 animate-settle">
        {attachSuccessBannerNode}
        {/* Smooth Breadcrumb Back Navigation */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setSelectedZipId('');
                if (!browseModuleId && zipModId) {
                  setBrowseModuleId(zipModId);
                }
                setQcmView('module');
              }}
              className="group min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] rounded-xl transition-all cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5 group-hover:-translate-x-0.5 transition-transform" />
              <span className="max-w-[180px] truncate">
                {zipMod ? splitModuleTitle(zipMod.name).title : 'Retour au module'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setSelectedZipId('');
                setQcmView('modules');
              }}
              className="min-h-[36px] inline-flex items-center px-3 py-1.5 text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl transition-colors cursor-pointer"
            >
              Tous les modules
            </button>
          </div>

          {zipTimerPill.visible && (
            <div
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold tabular-nums border ${
                zipTimerPill.isUp
                  ? 'bg-red-100 dark:bg-red-950/60 border-red-300 dark:border-red-700 text-red-800 dark:text-red-300'
                  : zipTimerPill.isLow
                  ? 'bg-amber-100 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-300'
                  : 'bg-white dark:bg-[#121722] border-stone-200 dark:border-white/[0.1] text-slate-800 dark:text-slate-200'
              }`}
            >
              <Timer className="w-3.5 h-3.5" />
              <span>{formatCountdown(zipTimerPill.remainingSec)}</span>
            </div>
          )}
        </div>

        <ZipQuizView
          zipId={activeZip.id}
          zipLesson={activeZip}
          user={user}
          roomId={roomId}
          userId={user.uid}
          userDisplayName={safeDisplayName}
          lessonTitle={activeZip.titre}
          matiere={activeZip.matiere}
          questions={activeZip.questions}
          courseSwitcher={unifiedCourseSelect}
          initialView={zipForceGenerator ? 'generator' : undefined}
          initialAiGeneratorOpen={zipAiGeneratorOpen}
          generatorTrigger={zipGeneratorTrigger}
          onTimerDisplayChange={setZipTimerPill}
          onAttemptChange={() => setZipAttemptTick((t) => t + 1)}
          onZipLessonUpdated={onZipLessonUpdated}
        />
      </div>
      {attachQcmModalNode}
      </>
    );
  }

  if (!activeLesson) {
    return (
      <>
      <div className="space-y-4 animate-settle">
        <button
          type="button"
          onClick={() => setQcmView('modules')}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:text-rose-700 dark:hover:text-rose-400 cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Tous les modules</span>
        </button>
        <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-10 text-center text-sm text-slate-600 dark:text-slate-400">
          Sélectionnez un module depuis la banque QCM ou importez un fichier ZIP depuis le tableau de bord.
        </div>
      </div>
      {attachQcmModalNode}
      </>
    );
  }

  void lifeTick;
  const totalQuestions = activeQcm?.questions.length || 0;
  const myAnsweredCount = countNonEmptyAnswers(myAttempt?.answers);
  const remainingCount = Math.max(0, totalQuestions - myAnsweredCount);
  const firstUnansweredIndex = activeQcm
    ? activeQcm.questions.findIndex((_, idx) => !(myAttempt?.answers?.[String(idx)]?.length))
    : -1;
  const progressRatio = totalQuestions > 0 ? Math.min(1, myAnsweredCount / totalQuestions) : 0;
  const myScorePct =
    myAttempt?.submitted && totalQuestions > 0
      ? Math.round((myAttempt.score / totalQuestions) * 100)
      : 0;
  const myNoteOn20 =
    myAttempt?.submitted && totalQuestions > 0
      ? formatScoreOn20(myAttempt.score, totalQuestions)
      : '0';
  const ringPct = myAttempt?.submitted ? myScorePct : Math.round(progressRatio * 100);
  const ringCircumference = 2 * Math.PI * 20;
  const ringOffset = ringCircumference - (ringPct / 100) * ringCircumference;

  const isLowTime = timerHasStarted && timerRemainingSec > 0 && timerRemainingSec <= 120;
  const isTimeUp = timerHasStarted && timerRemainingSec === 0;

  return (
    <div className="space-y-5 animate-settle">
      {attachSuccessBannerNode}
      {/* Smooth Breadcrumb Back Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setDrillMode(false);
              if (!browseModuleId && activeLessonModuleId) {
                setBrowseModuleId(activeLessonModuleId);
              }
              setQcmView('module');
            }}
            className="group min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] rounded-xl transition-all cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5 group-hover:-translate-x-0.5 transition-transform" />
            <span className="max-w-[180px] truncate">
              {activeQuizModule
                ? splitModuleTitle(activeQuizModule.name).title
                : 'Retour au module'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              setDrillMode(false);
              setQcmView('modules');
            }}
            className="min-h-[36px] inline-flex items-center px-3 py-1.5 text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl transition-colors cursor-pointer"
          >
            Tous les modules
          </button>
        </div>

        {activeQcm && !myAttempt?.submitted && timerHasStarted && (
          <div
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold tabular-nums border ${
              isTimeUp
                ? 'bg-red-100 dark:bg-red-950/60 border-red-300 dark:border-red-700 text-red-800 dark:text-red-300'
                : isLowTime
                ? 'bg-amber-100 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-300'
                : 'bg-white dark:bg-[#121722] border-stone-200 dark:border-white/[0.1] text-slate-800 dark:text-slate-200'
            }`}
          >
            <Timer className="w-3.5 h-3.5" />
            <span>{formatCountdown(timerRemainingSec)}</span>
          </div>
        )}
      </div>

      {/* Studio QCM Header & Course Switcher */}
      <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <h1 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight">
              Studio QCM
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {lessonQcms.length} quiz disponible{lessonQcms.length > 1 ? 's' : ''} · chacun répond à son rythme sans spoiler
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            {(lessons.length > 0 || zipLessons.some((z) => z.questions.length > 0)) && (() => {
              const switcherLessons = orderedLessons.filter(
                (l) =>
                  l.id === activeLesson.id ||
                  qcms.some((q) => !isModuleWideQcm(q) && q.lessonId === l.id)
              );
              return (
                <select
                  value={`lesson:${activeLesson.id}`}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val.startsWith('zip:')) {
                      setZipForceGenerator(false);
                      setZipAiGeneratorOpen(false);
                      setShowLessonAiGenerator(false);
                      setSelectedZipId(val.slice(4));
                    } else if (val.startsWith('lesson:')) {
                      setZipForceGenerator(false);
                      setZipAiGeneratorOpen(false);
                      onSelectLesson(val.slice(7));
                    }
                  }}
                  aria-label="Choisir le cours"
                  className="min-h-[42px] sm:min-h-[38px] w-full sm:w-auto sm:max-w-xs min-w-0 px-3 py-1.5 text-xs font-medium bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                >
                  {switcherLessons.map((l) => (
                    <option key={`lesson:${l.id}`} value={`lesson:${l.id}`}>
                      {l.subject} — {l.title}
                    </option>
                  ))}
                  {zipLessons
                    .filter((z) => z.questions.length > 0)
                    .map((z) => (
                      <option key={`zip:${z.id}`} value={`zip:${z.id}`}>
                        {z.matiere} — {z.titre}
                      </option>
                    ))}
                </select>
              );
            })()}

            <button
              type="button"
              onClick={() => setShowLessonAiGenerator((v) => !v)}
              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                showLessonAiGenerator
                  ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                  : 'bg-rose-700 hover:bg-rose-800 text-white'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Générer avec Gemini</span>
            </button>
          </div>
        </div>
      </div>

      {showLessonAiGenerator && (
        <GeminiQcmGeneratorCard
          roomId={roomId}
          user={user}
          target={{
            kind: 'lesson',
            lesson: activeLesson,
            existingQcms: lessonQcms,
          }}
          onClose={() => setShowLessonAiGenerator(false)}
          onGeneratedLessonQcm={(newQcm) => {
            setShowLessonAiGenerator(false);
            setDrillMode(false);
            setReviewFilter('all');
            pendingOpenQcmIdRef.current = newQcm.id;
            setSelectedQcmId(newQcm.id);
            setSelectedQcmForLesson(roomId, user.uid, activeLesson.id, newQcm.id);
            setAttachSuccessBanner(
              `${newQcm.questions.length} QCM générés avec Gemini pour « ${activeLesson.title} ».`
            );
          }}
        />
      )}

      {/* Active QCM Selector Pills (Lesson + Module Exams) */}
      {lessonQcms.length > 0 && (
        <div className="w-full max-w-full min-w-0 flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
          {lessonQcms.map((qcm) => {
            const isSelected = activeQcm?.id === qcm.id;
            const isModWide = isModuleWideQcm(qcm);
            const draft = getLocalQcmDraft(roomId, user.uid, qcm.id);
            const draftCount = countNonEmptyAnswers(draft?.answers);
            const inProgressLabel =
              isSelected && myAttempt && !myAttempt.submitted && myAnsweredCount > 0
                ? `${myAnsweredCount}/${totalQuestions}`
                : !isSelected && draftCount > 0
                ? `${draftCount}/${qcm.count}`
                : '';
            return (
              <button
                key={qcm.id}
                type="button"
                onClick={() => handleSelectQcm(qcm.id)}
                className={`min-h-[38px] px-3.5 py-2 text-xs font-medium rounded-xl border transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-2 cursor-pointer ${
                  isSelected
                    ? 'bg-rose-700 text-white border-rose-700'
                    : 'bg-white dark:bg-[#121722] text-slate-700 dark:text-slate-300 border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-slate-800'
                }`}
              >
                {isModWide && (
                  <span
                    className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-md ${
                      isSelected
                        ? 'bg-white/20 text-white'
                        : 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300'
                    }`}
                  >
                    Module
                  </span>
                )}
                <span>
                  {qcm.count} Q · {DIFFICULTY_LABELS[qcm.difficulty]} · {FORMAT_LABELS[qcm.format]}
                </span>
                {inProgressLabel && (
                  <span
                    className={`text-[10px] font-semibold tabular-nums px-1.5 py-0.5 rounded-md ${
                      isSelected
                        ? 'bg-white/20 text-white'
                        : 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300'
                    }`}
                  >
                    {inProgressLabel}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {activeQcm ? (
        <div ref={qcmTopRef} className="space-y-4">
          {/* Active Quiz Score & Lifecycle Metadata Card */}
          <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3.5 min-w-0 flex-1">
                <div className="relative w-13 h-13 shrink-0 flex items-center justify-center">
                  <svg className="w-13 h-13 -rotate-90" viewBox="0 0 48 48" aria-hidden="true">
                    <circle
                      cx="24"
                      cy="24"
                      r="20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="4"
                      className="text-stone-100 dark:text-white/[0.08]"
                    />
                    <circle
                      cx="24"
                      cy="24"
                      r="20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="4"
                      strokeLinecap="round"
                      strokeDasharray={ringCircumference}
                      strokeDashoffset={ringOffset}
                      className={`transition-all duration-300 ${
                        myAttempt?.submitted
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }`}
                    />
                  </svg>
                  <span className="absolute text-[10px] font-bold tabular-nums text-slate-900 dark:text-slate-100">
                    {myAttempt?.submitted ? `${myNoteOn20}/20` : `${ringPct}%`}
                  </span>
                </div>

                <div className="space-y-0.5 min-w-0">
                  <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display leading-snug break-words line-clamp-2">
                    {activeQcm.title}
                  </h2>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    <span>
                      {totalQuestions} questions · Note /20 · {FORMAT_LABELS[activeQcm.format]} ·{' '}
                      {DIFFICULTY_LABELS[activeQcm.difficulty]}
                    </span>
                    <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400 font-medium">
                      <Clock className="w-3 h-3" />
                      {formatQcmRemainingTime(activeQcm)}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 text-xs">
                <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
                  <Users className="w-4 h-4 text-rose-700 dark:text-rose-400 shrink-0" />
                  <span>
                    Vous :{' '}
                    <strong
                      className={`tabular-nums ${
                        myAttempt?.submitted
                          ? 'text-emerald-700 dark:text-emerald-400 font-bold'
                          : 'text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      {myAttempt?.submitted
                        ? `Note : ${myNoteOn20}/20 (${myAttempt.score}/${totalQuestions} justes)`
                        : myAnsweredCount > 0
                        ? `En cours (${myAnsweredCount}/${totalQuestions} réponses)`
                        : `Non commencé (0/${totalQuestions})`}
                    </strong>
                  </span>
                </div>

                {partnerAttempts.map((pa) => {
                  const answeredCount = countNonEmptyAnswers(pa.answers);
                  const partnerNoteOn20 = formatScoreOn20(pa.score, totalQuestions);
                  return (
                    <div
                      key={pa.userId}
                      className="text-slate-700 dark:text-slate-300 tabular-nums"
                    >
                      {pa.displayName} :{' '}
                      <strong
                        className={`tabular-nums ${
                          pa.submitted
                            ? 'text-emerald-700 dark:text-emerald-400 font-bold'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {pa.submitted
                          ? `Note : ${partnerNoteOn20}/20 (${pa.score}/${totalQuestions})`
                          : `En cours (${answeredCount}/${totalQuestions})`}
                      </strong>
                    </div>
                  );
                })}

                {myAttempt?.submitted && (
                  <button
                    type="button"
                    onClick={handleRetake}
                    className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Refaire
                  </button>
                )}

                {renderDeleteButton(activeQcm.id)}
              </div>
            </div>

            {/* Optional Exam Timer (Chrono examen) - pre-submission */}
            {!myAttempt?.submitted && (
              <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                      <Timer className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
                      Chrono examen
                    </span>

                    <div className="inline-flex flex-wrap items-center gap-1 p-0.5 bg-stone-100 dark:bg-[#0b0e14] rounded-xl border border-stone-200/80 dark:border-white/[0.08]">
                      {(
                        [
                          { key: 'auto', label: `Auto (${totalQuestions}m)` },
                          { key: '600', label: '10m' },
                          { key: '900', label: '15m' },
                          { key: '1200', label: '20m' },
                          { key: '1800', label: '30m' },
                        ] as { key: TimerPresetKey; label: string }[]
                      ).map((p) => (
                        <button
                          key={p.key}
                          type="button"
                          disabled={timerRunning}
                          onClick={() => handleSelectTimerPreset(p.key)}
                          className={`px-2 py-1 text-[11px] rounded-lg tabular-nums transition-colors disabled:opacity-55 cursor-pointer ${
                            timerPreset === p.key
                              ? 'bg-white dark:bg-[#192030] text-slate-900 dark:text-slate-100 font-semibold shadow-xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold tabular-nums ${
                        isTimeUp
                          ? 'bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300'
                          : isLowTime
                          ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                          : 'bg-stone-100 dark:bg-white/[0.07] text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      {formatCountdown(timerRemainingSec)}
                    </span>

                    {!timerRunning ? (
                      <button
                        type="button"
                        onClick={handleStartOrResumeTimer}
                        className="min-h-[34px] inline-flex items-center gap-1 px-3 py-1 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 rounded-xl transition-colors cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                        <span>{timerHasStarted && timerRemainingSec > 0 ? 'Reprendre' : 'Démarrer chrono'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={handlePauseTimer}
                        className="min-h-[34px] inline-flex items-center gap-1 px-3 py-1 text-xs font-semibold text-amber-800 dark:text-amber-200 bg-amber-100 dark:bg-amber-950/60 hover:bg-amber-200/80 rounded-xl transition-colors cursor-pointer"
                      >
                        <Pause className="w-3 h-3" />
                        <span>Pause</span>
                      </button>
                    )}

                    {timerHasStarted && (
                      <button
                        type="button"
                        onClick={handleStopTimer}
                        aria-label="Arrêter et réinitialiser le chrono"
                        className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 bg-stone-100 dark:bg-white/[0.06] hover:bg-stone-200 dark:hover:bg-white/[0.12] rounded-xl transition-colors cursor-pointer"
                      >
                        <Square className="w-3 h-3" />
                        <span>Stop</span>
                      </button>
                    )}
                  </div>
                </div>

                {isLowTime && (
                  <div className="flex items-center gap-2 text-xs font-medium text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/35 border border-amber-200/80 dark:border-amber-500/25 rounded-xl px-3 py-2">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>Moins de 2 minutes restantes — vérifiez vos dernières réponses.</span>
                  </div>
                )}

                {isTimeUp && (
                  <div className="flex flex-wrap items-center justify-between gap-2.5 text-xs font-semibold text-red-800 dark:text-red-300 bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/60 rounded-xl px-3.5 py-2.5">
                    <span className="inline-flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      Temps écoulé ! Vous pouvez valider votre copie maintenant.
                    </span>
                    <button
                      type="button"
                      disabled={!myAttempt || myAnsweredCount === 0}
                      onClick={() => void handleSubmitAttempt()}
                      className="min-h-[34px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-xl transition-colors cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Valider maintenant</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Submitted summary + Error Review Filters + Focused Missed Drill CTA */}
            {myAttempt?.submitted && (
              <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="w-4 h-4" />
                    {myScorePct >= 80 ? 'Excellent !' : myScorePct >= 50 ? 'Bravo !' : 'On continue !'}{' '}
                    <span className="tabular-nums">
                      {myNoteOn20}/20 ({myAttempt.score}/{totalQuestions} bonnes réponses)
                    </span>
                  </span>
                  <span className="text-slate-500 dark:text-slate-400">
                    {myScorePct >= 75
                      ? 'Très bien maîtrisé — filtrez vos erreurs ou passez au module suivant.'
                      : 'Consultez les corrections bilingues ou lancez une révision ciblée.'}
                  </span>
                </div>

                {!drillMode && (
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div
                      role="group"
                      aria-label="Filtrer les questions corrigées"
                      className="inline-flex flex-wrap items-center gap-1 p-1 bg-stone-100 dark:bg-[#0b0e14] rounded-xl border border-stone-200/80 dark:border-white/[0.08]"
                    >
                      {(
                        [
                          { id: 'all', label: `Toutes (${totalQuestions})` },
                          { id: 'wrong', label: `À revoir (${wrongIndices.length})` },
                          { id: 'correct', label: `Justes (${correctIndicesList.length})` },
                        ] as { id: ReviewFilter; label: string }[]
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setReviewFilter(tab.id)}
                          className={`min-h-[34px] px-3 py-1 text-xs rounded-lg tabular-nums transition-colors cursor-pointer ${
                            reviewFilter === tab.id
                              ? 'bg-white dark:bg-[#192030] text-slate-900 dark:text-slate-100 font-semibold shadow-xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 font-medium'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    {wrongIndices.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setDrillAnswers({});
                          setDrillChecked({});
                          setDrillMode(true);
                        }}
                        className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors cursor-pointer"
                      >
                        <Target className="w-3.5 h-3.5" />
                        <span>Réviser mes erreurs ({wrongIndices.length})</span>
                      </button>
                    )}
                  </div>
                )}

                {!drillMode && weakSpotReport && weakSpotReport.entries.length > 0 && (
                  <div className="mt-2 rounded-2xl border border-stone-200/90 dark:border-white/[0.08] bg-stone-50/75 dark:bg-[#0e131d] p-3.5 sm:p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <BookOpen className="w-4 h-4 text-rose-700 dark:text-rose-400 shrink-0" />
                        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {weakSpotReport.isModuleExam
                            ? 'تقرير نقط الضعف حسب كل درس'
                            : 'تقرير نقط الضعف حسب كل فقرة'}
                        </span>
                      </div>
                      <span
                        dir="auto"
                        className={`font-arabic text-[11px] font-semibold px-2.5 py-0.5 rounded-lg ${
                          weakSpotReport.weakCount === 0
                            ? 'bg-emerald-100/80 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300'
                            : 'bg-amber-100/80 dark:bg-amber-950/50 text-amber-900 dark:text-amber-300'
                        }`}
                      >
                        {weakSpotReport.weakCount === 0
                          ? 'مضبوط ما شاء الله ✨'
                          : `${weakSpotReport.weakCount} محور خاصو مراجعة`}
                      </span>
                    </div>

                    {weakSpotReport.topWeakLabels.length > 0 && (
                      <p dir="auto" className="font-arabic text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                        ننصحك تبدا بمراجعة :{' '}
                        <strong className="text-rose-700 dark:text-rose-400">
                          {weakSpotReport.topWeakLabels.join(' · ')}
                        </strong>
                      </p>
                    )}

                    <div className="space-y-2">
                      {weakSpotReport.entries.map((item) => {
                        const isWeak = item.pct < 65;
                        const isMid = item.pct >= 65 && item.pct < 85;
                        const barColor = isWeak
                          ? 'bg-rose-500'
                          : isMid
                          ? 'bg-amber-500'
                          : 'bg-emerald-500';
                        const badgeClass = isWeak
                          ? 'bg-rose-50 dark:bg-rose-950/45 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800/60'
                          : isMid
                          ? 'bg-amber-50 dark:bg-amber-950/45 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
                          : 'bg-emerald-50 dark:bg-emerald-950/45 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60';
                        const statusLabel = isWeak
                          ? 'خاصو مراجعة'
                          : isMid
                          ? 'متوسط'
                          : 'مضبوط';

                        return (
                          <div
                            key={item.key}
                            className="bg-white dark:bg-[#141a26] border border-stone-200/80 dark:border-white/[0.07] rounded-xl p-2.5 sm:px-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                          >
                            <div className="min-w-0 flex-1 space-y-1.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate max-w-full">
                                  {item.label}
                                </span>
                                <span
                                  dir="auto"
                                  className={`font-arabic text-[10.5px] font-semibold px-2 py-0.5 rounded-md border ${badgeClass}`}
                                >
                                  {statusLabel}
                                </span>
                              </div>

                              {weakSpotReport.isModuleExam &&
                                item.weakestSection &&
                                item.weakestSection.correct < item.weakestSection.total && (
                                  <div
                                    dir="auto"
                                    className="font-arabic text-[11px] text-slate-500 dark:text-slate-400 truncate"
                                  >
                                    الفقرة الأضعف :{' '}
                                    <span className="text-slate-700 dark:text-slate-200 font-medium">
                                      {item.weakestSection.name}
                                    </span>{' '}
                                    ({item.weakestSection.correct}/{item.weakestSection.total})
                                  </div>
                                )}

                              <div className="flex items-center gap-2.5">
                                <div className="flex-1 h-1.5 bg-stone-100 dark:bg-white/[0.06] rounded-full overflow-hidden max-w-[200px]">
                                  <div
                                    className={`h-full rounded-full transition-all duration-500 ${barColor}`}
                                    style={{ width: `${Math.max(4, item.pct)}%` }}
                                  />
                                </div>
                                <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200 tabular-nums">
                                  {item.correct}/{item.total} ({item.pct}%)
                                </span>
                              </div>
                            </div>

                            {onOpenLessonForReview && item.lesson && (
                              <button
                                type="button"
                                onClick={() =>
                                  onOpenLessonForReview(
                                    item.moduleId,
                                    item.lesson!.id,
                                    item.sectionHint
                                  )
                                }
                                className={`min-h-[34px] inline-flex items-center justify-center gap-1.5 px-3 py-1 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                                  item.pct < 85
                                    ? 'bg-rose-700 hover:bg-rose-800 text-white'
                                    : 'bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] text-slate-700 dark:text-slate-200'
                                }`}
                              >
                                <BookOpen className="w-3.5 h-3.5" />
                                <span dir="auto" className="font-arabic">
                                  {weakSpotReport.isModuleExam ? 'فتح الدرس للمراجعة' : 'فتح الفقرة فالدفتر'}
                                </span>
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {!myAttempt?.submitted && myAnsweredCount > 0 && (
              <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-slate-600 dark:text-slate-300 tabular-nums">
                  {resumedBanner ? 'Reprise automatique' : 'En cours'} ·{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    {myAnsweredCount}/{totalQuestions}
                  </strong>{' '}
                  {myAnsweredCount > 1 ? 'réponses enregistrées' : 'réponse enregistrée'}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (firstUnansweredIndex >= 0) {
                      questionRefs.current[firstUnansweredIndex]?.scrollIntoView({
                        behavior: 'smooth',
                        block: 'center',
                      });
                    } else {
                      submitCardRef.current?.scrollIntoView({
                        behavior: 'smooth',
                        block: 'center',
                      });
                    }
                  }}
                  className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/60 border border-rose-200/70 dark:border-rose-500/25 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                >
                  <ArrowDown className="w-3.5 h-3.5" />
                  {firstUnansweredIndex >= 0
                    ? `Continuer (Q${firstUnansweredIndex + 1})`
                    : 'Aller à Valider'}
                </button>
              </div>
            )}
          </div>

          {/* FOCUSED MISSED-QUESTIONS DRILL MODE */}
          {myAttempt?.submitted && drillMode ? (
            <div className="space-y-4">
              <div className="bg-rose-50/80 dark:bg-rose-950/25 border border-rose-200/80 dark:border-rose-500/25 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-rose-800 dark:text-rose-300">
                    <Target className="w-4 h-4" />
                    <span>Mode révision ciblée des erreurs</span>
                    <span className="px-2 py-0.5 rounded-md bg-white/80 dark:bg-white/[0.08] text-slate-700 dark:text-slate-200 tabular-nums">
                      Note enregistrée intacte ({myNoteOn20}/20)
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400 tabular-nums">
                    Progression de maîtrise :{' '}
                    <strong className="text-slate-900 dark:text-slate-100">
                      {drillMasteredCount}/{wrongIndices.length} maîtrisées
                    </strong>
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setDrillAnswers({});
                      setDrillChecked({});
                    }}
                    className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-rose-700 dark:text-rose-300 bg-white dark:bg-[#121722] border border-rose-200 dark:border-rose-500/30 hover:bg-rose-50 rounded-xl transition-colors cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Recommencer les erreurs</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDrillMode(false)}
                    className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 rounded-xl transition-colors cursor-pointer"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Retour à la correction</span>
                  </button>
                </div>
              </div>

              {wrongIndices.map((qIdx) => {
                const q = activeQcm.questions[qIdx];
                const chosen = drillAnswers[qIdx] || [];
                const checked = Boolean(drillChecked[qIdx]);
                const mastered = checked && arraysEqual(chosen, q.correctIndices);

                return (
                  <div
                    key={q.id || qIdx}
                    className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="space-y-1">
                        <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                          Question {qIdx + 1} · {q.sectionRef}
                          {(q.type === 'multiple_choice' || q.correctIndices.length > 1) &&
                            ' · Plusieurs réponses possibles'}
                        </div>
                        <p className="text-sm sm:text-base font-semibold text-slate-900 dark:text-slate-100 leading-relaxed">
                          {q.prompt}
                        </p>
                      </div>
                      {checked && (
                        <div
                          className={`inline-flex items-center gap-1 text-xs font-semibold shrink-0 ${
                            mastered
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {mastered ? (
                            <>
                              <CheckCircle2 className="w-4 h-4" /> Maîtrisée
                            </>
                          ) : (
                            <>
                              <XCircle className="w-4 h-4" /> Encore à revoir
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="space-y-2">
                      {q.options.map((opt, optIdx) => {
                        const chosenNow = chosen.includes(optIdx);
                        const isRightOpt = q.correctIndices.includes(optIdx);

                        let optClass =
                          'border-stone-200 dark:border-white/[0.08] bg-stone-50/70 dark:bg-[#0b0e14] hover:bg-stone-100/80 dark:hover:bg-white/[0.05] text-slate-800 dark:text-slate-200';
                        let badgeClass =
                          'bg-white dark:bg-[#121722] border-stone-200 dark:border-white/[0.1] text-slate-700 dark:text-slate-300';

                        if (!checked && chosenNow) {
                          optClass =
                            'border-rose-600 dark:border-rose-500 bg-rose-50/80 dark:bg-rose-950/35 text-rose-950 dark:text-rose-100 font-medium ring-1 ring-rose-600/20';
                          badgeClass = 'bg-rose-700 border-rose-700 text-white';
                        } else if (checked) {
                          if (isRightOpt) {
                            optClass =
                              'border-emerald-500 dark:border-emerald-600 bg-emerald-50 dark:bg-emerald-950/45 text-emerald-950 dark:text-emerald-100 font-medium';
                            badgeClass = 'bg-emerald-600 border-emerald-600 text-white';
                          } else if (chosenNow && !isRightOpt) {
                            optClass =
                              'border-red-400 dark:border-red-700 bg-red-50 dark:bg-red-950/45 text-red-900 dark:text-red-200';
                            badgeClass = 'bg-red-600 border-red-600 text-white';
                          }
                        }

                        return (
                          <button
                            key={optIdx}
                            type="button"
                            disabled={checked}
                            onClick={() => {
                              setDrillAnswers((prev) => {
                                const cur = prev[qIdx] || [];
                                const next =
                                  q.type === 'multiple_choice' || q.correctIndices.length > 1
                                    ? cur.includes(optIdx)
                                      ? cur.filter((x) => x !== optIdx)
                                      : [...cur, optIdx].sort((a, b) => a - b)
                                    : [optIdx];
                                return { ...prev, [qIdx]: next };
                              });
                            }}
                            className={`w-full min-h-[48px] text-left px-4 py-2.5 text-sm border rounded-xl transition-all duration-150 flex items-center gap-3 ${optClass}`}
                          >
                            <span
                              className={`inline-flex items-center justify-center w-6 h-6 rounded-md border text-xs font-semibold tabular-nums shrink-0 transition-colors ${badgeClass}`}
                            >
                              {String.fromCharCode(65 + optIdx)}
                            </span>
                            <span className="leading-snug">{opt}</span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      {!checked ? (
                        <button
                          type="button"
                          disabled={chosen.length === 0}
                          onClick={() => setDrillChecked((prev) => ({ ...prev, [qIdx]: true }))}
                          className="min-h-[38px] inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 disabled:opacity-45 rounded-xl transition-colors cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>Vérifier</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setDrillChecked((prev) => {
                              const next = { ...prev };
                              delete next[qIdx];
                              return next;
                            });
                            setDrillAnswers((prev) => {
                              const next = { ...prev };
                              delete next[qIdx];
                              return next;
                            });
                          }}
                          className="min-h-[34px] inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 bg-stone-100 dark:bg-white/[0.06] hover:bg-stone-200 rounded-xl transition-colors cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Réessayer cette question</span>
                        </button>
                      )}
                    </div>

                    {checked && (
                      <div className="rounded-xl bg-stone-50/90 dark:bg-[#0b0e14] border-l-2 border-rose-600/70 dark:border-rose-400/70 px-3.5 py-2.5 space-y-2 text-xs">
                        <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                          <strong className="text-slate-900 dark:text-slate-100">
                            Correction :{' '}
                          </strong>
                          {q.explanationFrench}
                        </p>
                        <p
                          dir="rtl"
                          className="font-arabic text-slate-700 dark:text-slate-300 leading-relaxed text-right"
                        >
                          <strong className="text-slate-900 dark:text-slate-100">
                            بالدارجة :{' '}
                          </strong>
                          {q.explanationDarija}
                        </p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            /* STANDARD QUIZ & REVIEW QUESTIONS */
            <>
              <div className="space-y-4">
                {displayedIndices.length > 0 ? (
                  displayedIndices.map((qIdx) => {
                    const q = activeQcm.questions[qIdx];
                    const myChoice = myAttempt?.answers?.[String(qIdx)] || [];
                    const isSubmitted = Boolean(myAttempt?.submitted);
                    const isCorrect = isSubmitted && arraysEqual(myChoice, q.correctIndices);

                    return (
                      <div
                        key={q.id || qIdx}
                        ref={(el) => {
                          questionRefs.current[qIdx] = el;
                        }}
                        className="scroll-mt-20 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                      >
                        <div className="flex items-start justify-between gap-4">
                          <div className="space-y-1">
                            <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                              Question {qIdx + 1} · {q.sectionRef}
                              {(q.type === 'multiple_choice' || q.correctIndices.length > 1) &&
                                ' · Plusieurs réponses possibles'}
                            </div>
                            <p className="text-sm sm:text-base font-semibold text-slate-900 dark:text-slate-100 leading-relaxed">
                              {q.prompt}
                            </p>
                          </div>
                          {isSubmitted && (
                            <div
                              className={`inline-flex items-center gap-1 text-xs font-semibold shrink-0 ${
                                isCorrect
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-red-600 dark:text-red-400'
                              }`}
                            >
                              {isCorrect ? (
                                <>
                                  <CheckCircle2 className="w-4 h-4" /> Juste
                                </>
                              ) : (
                                <>
                                  <XCircle className="w-4 h-4" /> À revoir
                                </>
                              )}
                            </div>
                          )}
                        </div>

                        <div className="space-y-2">
                          {q.options.map((opt, optIdx) => {
                            const chosenByMe = myChoice.includes(optIdx);
                            const isRightOption = q.correctIndices.includes(optIdx);
                            const partnersWhoChose = isSubmitted
                              ? partnerAttempts.filter(
                                  (pa) =>
                                    pa.submitted &&
                                    (pa.answers?.[String(qIdx)] || []).includes(optIdx)
                                )
                              : [];

                            let optClass =
                              'border-stone-200 dark:border-white/[0.08] bg-stone-50/70 dark:bg-[#0b0e14] hover:bg-stone-100/80 dark:hover:bg-white/[0.05] text-slate-800 dark:text-slate-200';
                            let badgeClass =
                              'bg-white dark:bg-[#121722] border-stone-200 dark:border-white/[0.1] text-slate-700 dark:text-slate-300';

                            if (!isSubmitted && chosenByMe) {
                              optClass =
                                'border-rose-600 dark:border-rose-500 bg-rose-50/80 dark:bg-rose-950/35 text-rose-950 dark:text-rose-100 font-medium ring-1 ring-rose-600/20';
                              badgeClass = 'bg-rose-700 border-rose-700 text-white';
                            } else if (isSubmitted) {
                              if (isRightOption) {
                                optClass =
                                  'border-emerald-500 dark:border-emerald-600 bg-emerald-50 dark:bg-emerald-950/45 text-emerald-950 dark:text-emerald-100 font-medium';
                                badgeClass = 'bg-emerald-600 border-emerald-600 text-white';
                              } else if (chosenByMe && !isRightOption) {
                                optClass =
                                  'border-red-400 dark:border-red-700 bg-red-50 dark:bg-red-950/45 text-red-900 dark:text-red-200';
                                badgeClass = 'bg-red-600 border-red-600 text-white';
                              }
                            }

                            return (
                              <button
                                key={optIdx}
                                type="button"
                                disabled={isSubmitted}
                                onClick={() => handleToggleOption(qIdx, optIdx, q)}
                                className={`w-full min-h-[48px] text-left px-4 py-2.5 text-sm border rounded-xl transition-all duration-150 flex items-center justify-between gap-3 ${optClass}`}
                              >
                                <span className="flex items-start gap-3">
                                  <span
                                    className={`inline-flex items-center justify-center w-6 h-6 rounded-md border text-xs font-semibold tabular-nums shrink-0 mt-0.5 transition-colors ${badgeClass}`}
                                  >
                                    {String.fromCharCode(65 + optIdx)}
                                  </span>
                                  <span className="leading-snug">{opt}</span>
                                </span>
                                {partnersWhoChose.length > 0 && (
                                  <span
                                    title={partnersWhoChose.map((p) => p.displayName).join(', ')}
                                    className="inline-flex items-center gap-1 text-[11px] text-slate-600 dark:text-slate-400 max-w-[44%] sm:max-w-[50%] shrink-0"
                                  >
                                    <Users className="w-3 h-3 shrink-0" />
                                    <span className="truncate">
                                      {partnersWhoChose.map((p) => p.displayName).join(', ')}
                                    </span>
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>

                        {isSubmitted && (
                          <div className="rounded-xl bg-stone-50/90 dark:bg-[#0b0e14] border-l-2 border-rose-600/70 dark:border-rose-400/70 px-3.5 py-2.5 space-y-2 text-xs">
                            <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                              <strong className="text-slate-900 dark:text-slate-100">
                                Correction :{' '}
                              </strong>
                              {q.explanationFrench}
                            </p>
                            <p
                              dir="rtl"
                              className="font-arabic text-slate-700 dark:text-slate-300 leading-relaxed text-right"
                            >
                              <strong className="text-slate-900 dark:text-slate-100">
                                بالدارجة :{' '}
                              </strong>
                              {q.explanationDarija}
                            </p>
                          </div>
                        )}
                      </div>
                    );
                  })
                ) : (
                  <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center space-y-2">
                    <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                      {reviewFilter === 'wrong'
                        ? 'Aucune erreur — 20/20 parfait !'
                        : 'Aucune bonne réponse dans ce filtre.'}
                    </p>
                    <button
                      type="button"
                      onClick={() => setReviewFilter('all')}
                      className="text-xs font-semibold text-rose-700 dark:text-rose-400 hover:underline cursor-pointer"
                    >
                      Afficher toutes les questions
                    </button>
                  </div>
                )}
              </div>

              <div
                ref={submitCardRef}
                className="scroll-mt-20 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                {myAttempt?.submitted ? (
                  <>
                    <div className="space-y-0.5">
                      <div className="inline-flex items-center gap-1.5 text-sm font-bold text-emerald-700 dark:text-emerald-400">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>
                          {myScorePct >= 80
                            ? 'Excellent !'
                            : myScorePct >= 50
                            ? 'Bravo !'
                            : 'On continue !'}{' '}
                          <span className="tabular-nums">
                            {myNoteOn20}/20 ({myAttempt.score}/{totalQuestions})
                          </span>
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Les corrections bilingues sont affichées sous chaque question.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2.5">
                      {wrongIndices.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setDrillAnswers({});
                            setDrillChecked({});
                            setDrillMode(true);
                            qcmTopRef.current?.scrollIntoView({
                              behavior: 'smooth',
                              block: 'start',
                            });
                          }}
                          className="flex-1 sm:flex-initial min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-500/30 hover:bg-rose-100 rounded-xl transition-colors cursor-pointer"
                        >
                          <Target className="w-3.5 h-3.5" />
                          <span>Réviser mes erreurs</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          qcmTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                        }
                        className="flex-1 sm:flex-initial min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors cursor-pointer"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                        Revoir depuis la Q1
                      </button>
                      <button
                        type="button"
                        onClick={handleRetake}
                        className="flex-1 sm:flex-initial min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Refaire
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="space-y-0.5">
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                        {myAnsweredCount}/{totalQuestions} questions répondues
                      </div>
                      <p
                        className={`text-xs ${
                          remainingCount === 0 && totalQuestions > 0
                            ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {remainingCount === 0 && totalQuestions > 0
                          ? 'Tout est prêt — vous pouvez valider votre quiz.'
                          : myAnsweredCount === 0
                          ? 'Répondez aux questions ci-dessus puis validez ici.'
                          : `Il reste ${remainingCount} question${remainingCount > 1 ? 's' : ''} sans réponse.`}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleSubmitAttempt}
                      disabled={!myAttempt || myAnsweredCount === 0}
                      className="w-full sm:w-auto min-h-[48px] inline-flex items-center justify-center gap-2 px-6 py-2.5 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-xl transition-colors shadow-xs cursor-pointer"
                    >
                      <Send className="w-4 h-4" />
                      Valider mes réponses
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 sm:p-10 text-center space-y-3">
          <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
            Aucun QCM enregistré pour « {activeLesson.title} »
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            Générez jusqu’à 50 QCM (QCS, Vrai / Faux, QCM ou Cas pratique) avec Gemini à partir de ce cours, ou importez une série JSON / ZIP.
          </p>
          <div className="pt-2 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={() => setShowLessonAiGenerator(true)}
              className="min-h-[42px] inline-flex items-center gap-2 px-5 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl shadow-xs transition-colors cursor-pointer"
            >
              <Sparkles className="w-4 h-4" />
              <span>Générer avec Gemini (max 50)</span>
            </button>
            <button
              type="button"
              onClick={() => handleOpenAttachQcm(`lesson:${activeLesson.id}`)}
              className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Ajouter / Importer JSON</span>
            </button>
          </div>
        </div>
      )}

      {/* Attach QCM Modal */}
      {attachQcmModalNode}
    </div>
  );
};
