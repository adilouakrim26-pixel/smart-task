import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  CheckCircle2,
  ListChecks,
  Pause,
  Play,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Target,
  Timer,
  Users,
  XCircle,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  clearZipQcmAttempt,
  clearZipQcmTimer,
  getCachedZipAttempts,
  getZipGeneratedQcm,
  getZipQcmAttempt,
  getZipQcmTimer,
  saveZipGeneratedQcm,
  saveZipQcmAttempt,
  saveZipQcmTimer,
  type ZipDifficultyFilter,
} from '../lib/offlineCache';
import {
  deleteZipAttemptFromRoom,
  subscribeZipAttemptsInRoom,
  syncZipAttemptToRoom,
  type ZipAttemptDocument,
} from '../lib/zipRoomSync';
import { GeminiQcmGeneratorCard } from './GeminiQcmGeneratorCard';
import type { StoredZipLesson, ZipQuestion, ZipQuestionDifficulty } from '../types/zipLesson';

type ReviewFilter = 'all' | 'wrong' | 'correct';
type TimerPresetKey = 'auto' | '600' | '900' | '1200' | '1800';

interface ZipQuizViewProps {
  zipId: string;
  zipLesson?: StoredZipLesson;
  user?: User | null;
  roomId?: string;
  userId?: string;
  userDisplayName?: string;
  lessonTitle: string;
  matiere: string;
  questions: ZipQuestion[];
  courseSwitcher?: React.ReactNode;
  initialView?: 'generator' | 'quiz';
  initialAiGeneratorOpen?: boolean;
  generatorTrigger?: number;
  onTimerDisplayChange?: (info: {
    visible: boolean;
    remainingSec: number;
    isLow: boolean;
    isUp: boolean;
  }) => void;
  onAttemptChange?: () => void;
  onZipLessonUpdated?: (updated: StoredZipLesson) => void;
}

const DIFFICULTY_ORDER: ZipQuestionDifficulty[] = ['facile', 'moyen', 'difficile'];

const DIFFICULTY_META: Record<
  ZipQuestionDifficulty,
  {
    label: string;
    arabic: string;
    dotClass: string;
    badgeClass: string;
    lineClass: string;
  }
> = {
  facile: {
    label: 'Facile',
    arabic: 'سهل',
    dotClass: 'bg-emerald-500',
    badgeClass:
      'bg-emerald-50 dark:bg-emerald-950/45 text-emerald-800 dark:text-emerald-300 border-emerald-200/90 dark:border-emerald-700/50',
    lineClass: 'bg-emerald-200/80 dark:bg-emerald-800/40',
  },
  moyen: {
    label: 'Moyen',
    arabic: 'متوسط',
    dotClass: 'bg-amber-500',
    badgeClass:
      'bg-amber-50 dark:bg-amber-950/45 text-amber-800 dark:text-amber-300 border-amber-200/90 dark:border-amber-700/50',
    lineClass: 'bg-amber-200/80 dark:bg-amber-800/40',
  },
  difficile: {
    label: 'Difficile',
    arabic: 'صعب',
    dotClass: 'bg-rose-600',
    badgeClass:
      'bg-rose-50 dark:bg-rose-950/45 text-rose-800 dark:text-rose-300 border-rose-200/90 dark:border-rose-700/50',
    lineClass: 'bg-rose-200/80 dark:bg-rose-800/40',
  },
};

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

function sortIndicesByDifficulty(indices: number[], questions: ZipQuestion[]): number[] {
  const buckets: Record<ZipQuestionDifficulty, number[]> = {
    facile: [],
    moyen: [],
    difficile: [],
  };
  for (const idx of indices) {
    const q = questions[idx];
    if (!q) continue;
    buckets[q.difficulty || 'moyen'].push(idx);
  }
  return [...buckets.facile, ...buckets.moyen, ...buckets.difficile];
}

function shuffleIndices(arr: number[]): number[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function selectQuestionsForGenerator(
  questions: ZipQuestion[],
  difficultyFilter: ZipDifficultyFilter,
  requestedCount: number | 'all'
): number[] {
  const byDiff: Record<ZipQuestionDifficulty, number[]> = {
    facile: [],
    moyen: [],
    difficile: [],
  };
  questions.forEach((q, idx) => {
    byDiff[q.difficulty || 'moyen'].push(idx);
  });

  if (difficultyFilter !== 'all') {
    const pool = byDiff[difficultyFilter];
    if (requestedCount === 'all' || requestedCount >= pool.length) {
      return [...pool];
    }
    return shuffleIndices(pool).slice(0, requestedCount).sort((a, b) => a - b);
  }

  const allSorted = [...byDiff.facile, ...byDiff.moyen, ...byDiff.difficile];
  if (requestedCount === 'all' || requestedCount >= allSorted.length) {
    return allSorted;
  }

  // Random draw per difficulty bucket, balanced across facile / moyen / difficile,
  // then ordered Facile -> Moyen -> Difficile
  const shuffledByDiff: Record<ZipQuestionDifficulty, number[]> = {
    facile: shuffleIndices(byDiff.facile),
    moyen: shuffleIndices(byDiff.moyen),
    difficile: shuffleIndices(byDiff.difficile),
  };

  const selected = new Set<number>();
  const cursors: Record<ZipQuestionDifficulty, number> = {
    facile: 0,
    moyen: 0,
    difficile: 0,
  };
  while (selected.size < requestedCount) {
    let progressed = false;
    for (const diff of DIFFICULTY_ORDER) {
      if (selected.size >= requestedCount) break;
      const pool = shuffledByDiff[diff];
      const pos = cursors[diff];
      if (pos < pool.length) {
        selected.add(pool[pos]);
        cursors[diff] = pos + 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  return sortIndicesByDifficulty(Array.from(selected), questions);
}

const DifficultyDivider: React.FC<{
  difficulty: ZipQuestionDifficulty;
  count: number;
}> = ({ difficulty, count }) => {
  const meta = DIFFICULTY_META[difficulty];
  return (
    <div
      role="separator"
      aria-label={`Section ${meta.label} (${meta.arabic})`}
      className="flex items-center gap-3 pt-3 pb-1"
    >
      <div className={`h-px flex-1 ${meta.lineClass}`} />
      <div
        className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl border text-xs font-semibold tabular-nums shadow-[0_1px_2px_rgba(15,23,42,0.03)] shrink-0 ${meta.badgeClass}`}
      >
        <span className={`w-2 h-2 rounded-full ${meta.dotClass}`} aria-hidden="true" />
        <span>{meta.label}</span>
        <span aria-hidden="true" className="opacity-50">·</span>
        <span dir="rtl" className="font-arabic">
          {meta.arabic}
        </span>
        <span className="opacity-75">({count})</span>
      </div>
      <div className={`h-px flex-1 ${meta.lineClass}`} />
    </div>
  );
};

export const ZipQuizView: React.FC<ZipQuizViewProps> = ({
  zipId,
  zipLesson,
  user = null,
  roomId = '',
  userId = '',
  userDisplayName = '',
  lessonTitle,
  matiere,
  questions,
  courseSwitcher,
  initialView,
  initialAiGeneratorOpen = false,
  generatorTrigger = 0,
  onTimerDisplayChange,
  onAttemptChange,
  onZipLessonUpdated,
}) => {
  const uid = userId || 'anon';
  const safeDisplayName = (userDisplayName?.trim() || 'Moi').slice(0, 120);

  const countsByDifficulty = useMemo(() => {
    const counts: Record<ZipQuestionDifficulty, number> = {
      facile: 0,
      moyen: 0,
      difficile: 0,
    };
    questions.forEach((q) => {
      counts[q.difficulty || 'moyen'] += 1;
    });
    return counts;
  }, [questions]);

  const [generatedConfig, setGeneratedConfig] = useState(() => getZipGeneratedQcm(uid, zipId));
  const [viewMode, setViewMode] = useState<'generator' | 'quiz'>(() => {
    if (initialView === 'generator' || questions.length === 0) return 'generator';
    const existing = getZipGeneratedQcm(uid, zipId);
    if (existing) return 'quiz';
    return 'generator';
  });
  const [showAiGenerator, setShowAiGenerator] = useState<boolean>(
    () => Boolean(initialAiGeneratorOpen || questions.length === 0)
  );

  // Generator controls state
  const [genDifficulty, setGenDifficulty] = useState<ZipDifficultyFilter>('all');
  const [genCount, setGenCount] = useState<number | 'all'>('all');

  const activeIndices = useMemo(() => {
    if (generatedConfig && generatedConfig.questionIndices.length > 0) {
      const valid = generatedConfig.questionIndices.filter((idx) => idx >= 0 && idx < questions.length);
      if (valid.length > 0) return sortIndicesByDifficulty(valid, questions);
    }
    return sortIndicesByDifficulty(
      questions.map((_, idx) => idx),
      questions
    );
  }, [generatedConfig, questions]);

  const totalQuestions = activeIndices.length;
  const defaultAutoDuration = Math.max(180, totalQuestions * 60);

  const [answers, setAnswers] = useState<Record<string, number>>(() => {
    const saved = getZipQcmAttempt(uid, zipId);
    return saved?.answers ? { ...saved.answers } : {};
  });
  const [submitted, setSubmitted] = useState<boolean>(() => {
    const saved = getZipQcmAttempt(uid, zipId);
    return Boolean(saved?.submitted);
  });
  const [score, setScore] = useState<number>(() => {
    const saved = getZipQcmAttempt(uid, zipId);
    return saved?.submitted ? saved.score : 0;
  });

  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');
  const [drillMode, setDrillMode] = useState<boolean>(false);
  const [drillAnswers, setDrillAnswers] = useState<Record<number, number>>({});
  const [drillChecked, setDrillChecked] = useState<Record<number, boolean>>({});

  // Optional Exam Timer state
  const [timerPreset, setTimerPreset] = useState<TimerPresetKey>('auto');
  const [timerDurationSec, setTimerDurationSec] = useState<number>(defaultAutoDuration);
  const [timerRemainingSec, setTimerRemainingSec] = useState<number>(defaultAutoDuration);
  const [timerRunning, setTimerRunning] = useState<boolean>(false);
  const [timerHasStarted, setTimerHasStarted] = useState<boolean>(false);

  const [roomAttempts, setRoomAttempts] = useState<ZipAttemptDocument[]>(() =>
    roomId ? getCachedZipAttempts(roomId, zipId) : []
  );
  const retakingRef = useRef<boolean>(false);
  const syncTimerRef = useRef<number | null>(null);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const localUpdatedAtRef = useRef<number>(getZipQcmAttempt(uid, zipId)?.updatedAt || 0);
  const onAttemptChangeRef = useRef(onAttemptChange);
  onAttemptChangeRef.current = onAttemptChange;

  const qcmTopRef = useRef<HTMLDivElement | null>(null);
  const submitCardRef = useRef<HTMLDivElement | null>(null);
  const questionRefs = useRef<Record<number, HTMLDivElement | null>>({});

  const questionsLengthRef = useRef<number>(questions.length);
  questionsLengthRef.current = questions.length;

  const enqueueSyncAttempt = (payload: {
    answers: Record<string, number>;
    score: number;
    totalQuestions: number;
    submitted: boolean;
  }) => {
    if (!roomId || !userId || retakingRef.current) return;
    writeChainRef.current = writeChainRef.current
      .then(() => {
        if (retakingRef.current) return;
        return syncZipAttemptToRoom({
          roomId,
          zipId,
          userId,
          displayName: safeDisplayName,
          answers: payload.answers,
          score: payload.score,
          totalQuestions: payload.totalQuestions,
          submitted: payload.submitted,
        });
      })
      .catch(() => {});
  };

  // Subscribe to real-time room attempts for this ZIP lesson (scores & progress of all members)
  useEffect(() => {
    if (!roomId || !zipId || !userId) {
      setRoomAttempts([]);
      return;
    }
    setRoomAttempts(getCachedZipAttempts(roomId, zipId));
    const unsubscribe = subscribeZipAttemptsInRoom(roomId, zipId, (list) => {
      setRoomAttempts(list);
      onAttemptChangeRef.current?.();

      const currentPoolLen = questionsLengthRef.current;

      // Auto-inherit question selection if this student has no local quiz configured yet and a teammate has started one in the room
      if (!getZipGeneratedQcm(uid, zipId) && !generatedConfig) {
        const partnerWithQuestions = list.find(
          (a) => a.totalQuestions > 0 && Object.keys(a.answers).length > 0
        );
        if (partnerWithQuestions) {
          const ansKeys = Object.keys(partnerWithQuestions.answers)
            .map((k) => Number(k))
            .filter((n) => Number.isInteger(n) && n >= 0 && n < currentPoolLen);
          if (ansKeys.length > 0 && ansKeys.length <= currentPoolLen) {
            const sharedConfig = {
              zipId,
              userId: uid,
              difficultyFilter: 'all' as ZipDifficultyFilter,
              questionIndices: ansKeys,
              generatedAt: partnerWithQuestions.updatedAtMs || Date.now(),
            };
            saveZipGeneratedQcm(sharedConfig);
            setGeneratedConfig(sharedConfig);
            if (initialView !== 'generator') {
              setViewMode('quiz');
            }
          }
        }
      }

      if (retakingRef.current) return;
      const myRemote = list.find((a) => a.userId === uid);
      if (!myRemote) return;

      const localSaved = getZipQcmAttempt(uid, zipId);
      const localSubmitted = Boolean(localSaved?.submitted);
      const remoteNewerOrMissingLocal =
        !localSaved || myRemote.updatedAtMs > (localSaved.updatedAt || 0);

      if (myRemote.submitted && (!localSubmitted || remoteNewerOrMissingLocal)) {
        const nextAnswers = { ...myRemote.answers };
        const ansKeys = Object.keys(nextAnswers)
          .map((k) => Number(k))
          .filter((n) => Number.isInteger(n) && n >= 0 && n < currentPoolLen);
        if (!getZipGeneratedQcm(uid, zipId) && ansKeys.length > 0 && ansKeys.length <= currentPoolLen) {
          const restoredConfig = {
            zipId,
            userId: uid,
            difficultyFilter: 'all' as ZipDifficultyFilter,
            questionIndices: ansKeys,
            generatedAt: myRemote.updatedAtMs || Date.now(),
          };
          saveZipGeneratedQcm(restoredConfig);
          setGeneratedConfig(restoredConfig);
          if (initialView !== 'generator') {
            setViewMode('quiz');
          }
        }
        setAnswers(nextAnswers);
        setSubmitted(true);
        setScore(myRemote.score);
        localUpdatedAtRef.current = myRemote.updatedAtMs || Date.now();
        saveZipQcmAttempt({
          zipId,
          userId: uid,
          answers: nextAnswers,
          submitted: true,
          score: myRemote.score,
          totalQuestions: myRemote.totalQuestions,
          updatedAt: localUpdatedAtRef.current,
        });
        onAttemptChangeRef.current?.();
      } else if (
        !myRemote.submitted &&
        !localSubmitted &&
        Object.keys(myRemote.answers).length > Object.keys(localSaved?.answers || {}).length
      ) {
        const nextAnswers = { ...myRemote.answers };
        setAnswers(nextAnswers);
        localUpdatedAtRef.current = myRemote.updatedAtMs || Date.now();
        saveZipQcmAttempt({
          zipId,
          userId: uid,
          answers: nextAnswers,
          submitted: false,
          score: 0,
          totalQuestions: myRemote.totalQuestions,
          updatedAt: localUpdatedAtRef.current,
        });
      }
    });
    return () => {
      unsubscribe();
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, [roomId, zipId, userId, uid, initialView]);

  // Reload state when zipId changes
  useEffect(() => {
    const savedGen = getZipGeneratedQcm(uid, zipId);
    const saved = getZipQcmAttempt(uid, zipId);
    setGeneratedConfig(savedGen);
    setGenDifficulty(savedGen?.difficultyFilter || 'all');
    setGenCount('all');
    setViewMode(initialView === 'generator' || !savedGen || questions.length === 0 ? 'generator' : 'quiz');
    setShowAiGenerator(Boolean(initialAiGeneratorOpen || questions.length === 0));

    setAnswers(saved?.answers ? { ...saved.answers } : {});
    setSubmitted(Boolean(saved?.submitted));
    setScore(saved?.submitted ? saved.score : 0);
    localUpdatedAtRef.current = saved?.updatedAt || 0;
    setReviewFilter('all');
    setDrillMode(false);
    setDrillAnswers({});
    setDrillChecked({});

    const nextTotal = savedGen?.questionIndices.length || questions.length;
    const nextDefaultDuration = Math.max(180, nextTotal * 60);
    const savedTimer = getZipQcmTimer(uid, zipId);
    if (savedTimer && !saved?.submitted) {
      let rem = savedTimer.remainingSec;
      if (savedTimer.running && savedTimer.lastTickMs) {
        const elapsed = Math.floor((Date.now() - savedTimer.lastTickMs) / 1000);
        rem = Math.max(0, rem - Math.max(0, elapsed));
      }
      setTimerDurationSec(savedTimer.durationSec || nextDefaultDuration);
      setTimerRemainingSec(rem);
      setTimerRunning(savedTimer.running && rem > 0);
      setTimerHasStarted(true);
    } else {
      setTimerPreset('auto');
      setTimerDurationSec(nextDefaultDuration);
      setTimerRemainingSec(nextDefaultDuration);
      setTimerRunning(false);
      setTimerHasStarted(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, zipId]);

  // Explicitly open generator when parent triggers it
  const lastGenTriggerRef = useRef<number>(generatorTrigger);
  useEffect(() => {
    if (lastGenTriggerRef.current !== generatorTrigger) {
      lastGenTriggerRef.current = generatorTrigger;
      setViewMode('generator');
      if (initialAiGeneratorOpen) {
        setShowAiGenerator(true);
      }
      setDrillMode(false);
    }
  }, [generatorTrigger, initialAiGeneratorOpen]);

  // Countdown tick
  useEffect(() => {
    if (viewMode !== 'quiz' || !timerRunning || submitted) return;
    const id = window.setInterval(() => {
      setTimerRemainingSec((prev) => {
        const next = Math.max(0, prev - 1);
        saveZipQcmTimer({
          zipId,
          userId: uid,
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
  }, [viewMode, timerRunning, submitted, uid, zipId, timerDurationSec]);

  const isLowTime =
    viewMode === 'quiz' && !submitted && timerHasStarted && timerRemainingSec > 0 && timerRemainingSec <= 120;
  const isTimeUp =
    viewMode === 'quiz' && !submitted && timerHasStarted && timerRemainingSec === 0;

  useEffect(() => {
    onTimerDisplayChange?.({
      visible: viewMode === 'quiz' && !submitted && timerHasStarted,
      remainingSec: timerRemainingSec,
      isLow: isLowTime,
      isUp: isTimeUp,
    });
  }, [onTimerDisplayChange, viewMode, submitted, timerHasStarted, timerRemainingSec, isLowTime, isTimeUp]);

  const answeredCount = useMemo(() => {
    return activeIndices.filter((origIdx) => typeof answers[String(origIdx)] === 'number').length;
  }, [activeIndices, answers]);

  const remainingCount = Math.max(0, totalQuestions - answeredCount);
  const firstUnansweredOrigIdx = useMemo(() => {
    const found = activeIndices.find((origIdx) => typeof answers[String(origIdx)] !== 'number');
    return typeof found === 'number' ? found : -1;
  }, [activeIndices, answers]);

  const firstUnansweredDisplayPos = useMemo(() => {
    return activeIndices.findIndex((origIdx) => typeof answers[String(origIdx)] !== 'number');
  }, [activeIndices, answers]);

  const partnerAttempts = useMemo(
    () => roomAttempts.filter((a) => a.userId !== uid),
    [roomAttempts, uid]
  );

  const progressRatio = totalQuestions > 0 ? Math.min(1, answeredCount / totalQuestions) : 0;
  const myScorePct =
    submitted && totalQuestions > 0 ? Math.round((score / totalQuestions) * 100) : 0;
  const myNoteOn20 =
    submitted && totalQuestions > 0 ? formatScoreOn20(score, totalQuestions) : '0';
  const ringPct = submitted ? myScorePct : Math.round(progressRatio * 100);
  const ringCircumference = 2 * Math.PI * 20;
  const ringOffset = ringCircumference - (ringPct / 100) * ringCircumference;

  const wrongIndices = useMemo(() => {
    if (!submitted) return [];
    return activeIndices.filter((origIdx) => answers[String(origIdx)] !== questions[origIdx]?.correct);
  }, [submitted, activeIndices, answers, questions]);

  const correctIndicesList = useMemo(() => {
    if (!submitted) return [];
    return activeIndices.filter((origIdx) => answers[String(origIdx)] === questions[origIdx]?.correct);
  }, [submitted, activeIndices, answers, questions]);

  const displayedIndices = useMemo(() => {
    if (!submitted || reviewFilter === 'all') {
      return activeIndices;
    }
    if (reviewFilter === 'wrong') return wrongIndices;
    return correctIndicesList;
  }, [submitted, reviewFilter, activeIndices, wrongIndices, correctIndicesList]);

  const displayedDifficultyTotals = useMemo(() => {
    const totals: Record<ZipQuestionDifficulty, number> = {
      facile: 0,
      moyen: 0,
      difficile: 0,
    };
    displayedIndices.forEach((origIdx) => {
      const d = questions[origIdx]?.difficulty || 'moyen';
      totals[d] += 1;
    });
    return totals;
  }, [displayedIndices, questions]);

  const drillDifficultyTotals = useMemo(() => {
    const totals: Record<ZipQuestionDifficulty, number> = {
      facile: 0,
      moyen: 0,
      difficile: 0,
    };
    wrongIndices.forEach((origIdx) => {
      const d = questions[origIdx]?.difficulty || 'moyen';
      totals[d] += 1;
    });
    return totals;
  }, [wrongIndices, questions]);

  const drillMasteredCount = useMemo(() => {
    return wrongIndices.filter(
      (origIdx) => drillChecked[origIdx] && drillAnswers[origIdx] === questions[origIdx]?.correct
    ).length;
  }, [wrongIndices, drillChecked, drillAnswers, questions]);

  const displayNumberMap = useMemo(() => {
    const map = new Map<number, number>();
    activeIndices.forEach((origIdx, displayIdx) => {
      map.set(origIdx, displayIdx + 1);
    });
    return map;
  }, [activeIndices]);

  // Available pool count for selected difficulty in generator
  const genAvailablePoolCount =
    genDifficulty === 'all' ? questions.length : countsByDifficulty[genDifficulty];

  const handleGenerateLocalQcm = () => {
    const pickedIndices = selectQuestionsForGenerator(questions, genDifficulty, genCount);
    if (pickedIndices.length === 0) return;

    const nextConfig = {
      zipId,
      userId: uid,
      difficultyFilter: genDifficulty,
      questionIndices: pickedIndices,
      generatedAt: Date.now(),
    };
    saveZipGeneratedQcm(nextConfig);
    setGeneratedConfig(nextConfig);

    // Clear previous attempt & timer so the user gets a fresh generated quiz
    clearZipQcmAttempt(uid, zipId);
    clearZipQcmTimer(uid, zipId);
    setAnswers({});
    setSubmitted(false);
    setScore(0);
    setReviewFilter('all');
    setDrillMode(false);
    setDrillAnswers({});
    setDrillChecked({});

    const nextDur = Math.max(180, pickedIndices.length * 60);
    setTimerPreset('auto');
    setTimerDurationSec(nextDur);
    setTimerRemainingSec(nextDur);
    setTimerRunning(false);
    setTimerHasStarted(false);

    setViewMode('quiz');
    onAttemptChange?.();
  };

  const handleAiZipQuestionsGenerated = (updatedZip: StoredZipLesson, addedCount: number) => {
    onZipLessonUpdated?.(updatedZip);
    const total = updatedZip.questions.length;
    const startIdx = Math.max(0, total - Math.max(1, addedCount));
    const pickedIndices = Array.from({ length: total - startIdx }, (_, k) => startIdx + k);
    if (pickedIndices.length > 0) {
      const nextConfig = {
        zipId,
        userId: uid,
        difficultyFilter: 'all' as ZipDifficultyFilter,
        requestedCount: pickedIndices.length,
        questionIndices: pickedIndices,
        generatedAt: Date.now(),
      };
      saveZipGeneratedQcm(nextConfig);
      setGeneratedConfig(nextConfig);

      clearZipQcmAttempt(uid, zipId);
      clearZipQcmTimer(uid, zipId);
      setAnswers({});
      setSubmitted(false);
      setScore(0);
      setReviewFilter('all');
      setDrillMode(false);
      setDrillAnswers({});
      setDrillChecked({});

      const nextDur = Math.max(180, pickedIndices.length * 60);
      setTimerPreset('auto');
      setTimerDurationSec(nextDur);
      setTimerRemainingSec(nextDur);
      setTimerRunning(false);
      setTimerHasStarted(false);

      setShowAiGenerator(false);
      setViewMode('quiz');
      onAttemptChange?.();
    }
  };

  const handleSelectOption = (origIdx: number, optIdx: number) => {
    if (submitted) return;
    const nextAnswers = { ...answers, [String(origIdx)]: optIdx };
    const now = Date.now();
    localUpdatedAtRef.current = now;
    setAnswers(nextAnswers);
    saveZipQcmAttempt({
      zipId,
      userId: uid,
      answers: nextAnswers,
      submitted: false,
      score: 0,
      totalQuestions,
      updatedAt: now,
    });
    onAttemptChange?.();

    if (roomId && userId) {
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
      syncTimerRef.current = window.setTimeout(() => {
        syncTimerRef.current = null;
        enqueueSyncAttempt({
          answers: nextAnswers,
          score: 0,
          totalQuestions,
          submitted: false,
        });
      }, 900);
    }
  };

  const handleSubmitAttempt = () => {
    if (submitted || answeredCount === 0) return;
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    let nextScore = 0;
    activeIndices.forEach((origIdx) => {
      if (answers[String(origIdx)] === questions[origIdx]?.correct) {
        nextScore += 1;
      }
    });
    const now = Date.now();
    localUpdatedAtRef.current = now;
    setScore(nextScore);
    setSubmitted(true);
    setTimerRunning(false);
    setTimerHasStarted(false);
    clearZipQcmTimer(uid, zipId);
    saveZipQcmAttempt({
      zipId,
      userId: uid,
      answers,
      submitted: true,
      score: nextScore,
      totalQuestions,
      updatedAt: now,
    });
    enqueueSyncAttempt({
      answers,
      score: nextScore,
      totalQuestions,
      submitted: true,
    });
    onAttemptChange?.();
  };

  const handleStopTimer = () => {
    const resetSec = timerPreset === 'auto' ? defaultAutoDuration : Number(timerPreset);
    setTimerRunning(false);
    setTimerHasStarted(false);
    setTimerDurationSec(resetSec);
    setTimerRemainingSec(resetSec);
    clearZipQcmTimer(uid, zipId);
  };

  const handleRetake = () => {
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    retakingRef.current = true;
    window.setTimeout(() => {
      retakingRef.current = false;
    }, 1500);

    setAnswers({});
    setSubmitted(false);
    setScore(0);
    setReviewFilter('all');
    setDrillMode(false);
    setDrillAnswers({});
    setDrillChecked({});
    clearZipQcmAttempt(uid, zipId);
    handleStopTimer();
    if (roomId && userId) {
      writeChainRef.current = writeChainRef.current
        .then(() => deleteZipAttemptFromRoom(roomId, zipId, userId))
        .catch(() => {});
    }
    onAttemptChange?.();
  };

  const handleSelectTimerPreset = (preset: TimerPresetKey) => {
    if (timerRunning) return;
    const sec = preset === 'auto' ? defaultAutoDuration : Number(preset);
    setTimerPreset(preset);
    setTimerDurationSec(sec);
    setTimerRemainingSec(sec);
    setTimerHasStarted(false);
    clearZipQcmTimer(uid, zipId);
  };

  const handleStartOrResumeTimer = () => {
    const baseRem = timerRemainingSec > 0 ? timerRemainingSec : timerDurationSec;
    setTimerHasStarted(true);
    setTimerRunning(true);
    setTimerRemainingSec(baseRem);
    saveZipQcmTimer({
      zipId,
      userId: uid,
      durationSec: timerDurationSec,
      remainingSec: baseRem,
      running: true,
      lastTickMs: Date.now(),
      updatedAt: Date.now(),
    });
  };

  const handlePauseTimer = () => {
    setTimerRunning(false);
    saveZipQcmTimer({
      zipId,
      userId: uid,
      durationSec: timerDurationSec,
      remainingSec: timerRemainingSec,
      running: false,
      lastTickMs: null,
      updatedAt: Date.now(),
    });
  };

  const countChoices = [5, 10, 15, 20].filter((n) => n < genAvailablePoolCount);

  return (
    <div className="space-y-4">
      {/* Studio QCM Header & Course Switcher */}
      <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <h1 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight">
              Studio QCM
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {questions.length} question{questions.length > 1 ? 's' : ''} disponible
              {questions.length > 1 ? 's' : ''} dans ce cours · Facile · Moyen · Difficile
            </p>
          </div>
          {courseSwitcher}
        </div>
      </div>

      {viewMode === 'generator' ? (
        /* QCM GENERATOR PANEL (local course bank + Gemini AI generator up to 50 QCM) */
        <div className="space-y-4 animate-settle">
          {zipLesson && user && (
            showAiGenerator || questions.length === 0 ? (
              <GeminiQcmGeneratorCard
                roomId={roomId}
                user={user}
                target={{ kind: 'zip', zip: zipLesson }}
                onClose={questions.length > 0 ? () => setShowAiGenerator(false) : undefined}
                onGeneratedZipQuestions={handleAiZipQuestionsGenerated}
              />
            ) : (
              <div className="bg-rose-50/70 dark:bg-rose-950/25 border border-rose-200/85 dark:border-rose-500/25 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5 min-w-0">
                  <div className="inline-flex items-center gap-1.5 text-xs font-bold text-rose-800 dark:text-rose-300">
                    <Sparkles className="w-3.5 h-3.5 shrink-0" />
                    <span>Créer de nouveaux QCM avec Gemini (QCS · Vrai/Faux · max 50)</span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Générez jusqu’à 50 nouvelles questions à partir de ce cours PDF sans répéter les {questions.length} existantes.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAiGenerator(true)}
                  className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl shadow-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Générer avec Gemini</span>
                </button>
              </div>
            )
          )}

          {questions.length > 0 && (
        <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-6 space-y-5 animate-settle">
          <div className="space-y-1">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-rose-700 dark:text-rose-400 truncate">
              {matiere}
            </div>
            <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-slate-100 font-display">
              Générer QCM — {lessonTitle}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Choisissez le niveau et le nombre de questions à extraire depuis la banque du cours.
            </p>
          </div>

          {(submitted || partnerAttempts.length > 0) && (
            <div className="rounded-xl border border-stone-200/80 dark:border-white/[0.08] bg-stone-50/75 dark:bg-[#0b0e14] p-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300">
                <Users className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
                Résultats du salon :
              </span>
              {submitted && (
                <span className="tabular-nums text-slate-700 dark:text-slate-300">
                  Vous :{' '}
                  <strong className="text-emerald-700 dark:text-emerald-400">
                    {myNoteOn20}/20 ({score}/{totalQuestions})
                  </strong>
                </span>
              )}
              {partnerAttempts.map((pa) => {
                const paNote = formatScoreOn20(pa.score, pa.totalQuestions);
                return (
                  <span key={pa.userId} className="tabular-nums text-slate-700 dark:text-slate-300">
                    {pa.displayName} :{' '}
                    <strong className="text-slate-900 dark:text-slate-100">
                      {pa.submitted
                        ? `${paNote}/20 (${pa.score}/${pa.totalQuestions})`
                        : `En cours (${pa.answeredCount}/${pa.totalQuestions})`}
                    </strong>
                  </span>
                );
              })}
            </div>
          )}

          {/* Clear Divider Preview of Available Questions by Difficulty */}
          <div className="rounded-xl border border-stone-200/80 dark:border-white/[0.08] bg-stone-50/75 dark:bg-[#0b0e14] p-3.5 space-y-2.5">
            <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              Répartition des questions dans ce cours
            </div>
            <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-0">
              <div className="flex-1 flex items-center justify-between sm:justify-start gap-2 sm:pr-3">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                  <span className="w-2 h-2 rounded-full bg-emerald-500" />
                  Facile · <span dir="rtl" className="font-arabic">سهل</span>
                </span>
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                  {countsByDifficulty.facile} Q
                </span>
              </div>

              <div className="h-px sm:h-5 sm:w-px bg-stone-200 dark:bg-white/[0.12] shrink-0" />

              <div className="flex-1 flex items-center justify-between sm:justify-start gap-2 sm:px-3">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700 dark:text-amber-400">
                  <span className="w-2 h-2 rounded-full bg-amber-500" />
                  Moyen · <span dir="rtl" className="font-arabic">متوسط</span>
                </span>
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                  {countsByDifficulty.moyen} Q
                </span>
              </div>

              <div className="h-px sm:h-5 sm:w-px bg-stone-200 dark:bg-white/[0.12] shrink-0" />

              <div className="flex-1 flex items-center justify-between sm:justify-start gap-2 sm:pl-3">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-rose-700 dark:text-rose-400">
                  <span className="w-2 h-2 rounded-full bg-rose-600" />
                  Difficile · <span dir="rtl" className="font-arabic">صعب</span>
                </span>
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                  {countsByDifficulty.difficile} Q
                </span>
              </div>
            </div>
          </div>

          {/* Difficulty Filter */}
          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
              Niveau des questions
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(
                [
                  { id: 'all', label: `Tous (${questions.length})` },
                  { id: 'facile', label: `Facile (${countsByDifficulty.facile})` },
                  { id: 'moyen', label: `Moyen (${countsByDifficulty.moyen})` },
                  { id: 'difficile', label: `Difficile (${countsByDifficulty.difficile})` },
                ] as { id: ZipDifficultyFilter; label: string }[]
              ).map((opt) => {
                const disabled = opt.id !== 'all' && countsByDifficulty[opt.id] === 0;
                const active = genDifficulty === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      setGenDifficulty(opt.id);
                      setGenCount('all');
                    }}
                    className={`min-h-[40px] px-3 py-2 text-xs font-semibold rounded-xl border transition-colors tabular-nums cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      active
                        ? 'bg-rose-700 text-white border-rose-700'
                        : 'bg-stone-50 dark:bg-[#0b0e14] text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06]'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Question Count */}
          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
              Nombre de questions à afficher
            </label>
            <div className="flex flex-wrap items-center gap-2">
              {countChoices.map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setGenCount(n)}
                  className={`min-h-[38px] px-3.5 py-1.5 text-xs font-semibold rounded-xl border tabular-nums transition-colors cursor-pointer ${
                    genCount === n
                      ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                      : 'bg-stone-50 dark:bg-[#0b0e14] text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06]'
                  }`}
                >
                  {n} questions
                </button>
              ))}
              <button
                type="button"
                onClick={() => setGenCount('all')}
                className={`min-h-[38px] px-3.5 py-1.5 text-xs font-semibold rounded-xl border tabular-nums transition-colors cursor-pointer ${
                  genCount === 'all'
                    ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                    : 'bg-stone-50 dark:bg-[#0b0e14] text-slate-700 dark:text-slate-200 border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06]'
                }`}
              >
                Toutes ({genAvailablePoolCount})
              </button>
            </div>
          </div>

          <div className="pt-2 border-t border-stone-100 dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-3">
            {generatedConfig ? (
              <button
                type="button"
                onClick={() => setViewMode('quiz')}
                className="min-h-[42px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>
                  {submitted
                    ? `Voir le QCM corrigé (${myNoteOn20}/20)`
                    : answeredCount > 0
                    ? `Reprendre (${answeredCount}/${totalQuestions})`
                    : `Ouvrir le QCM (${totalQuestions} Q)`}
                </span>
              </button>
            ) : (
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Les questions seront triées : Facile → Moyen → Difficile
              </span>
            )}

            <button
              type="button"
              disabled={genAvailablePoolCount === 0}
              onClick={handleGenerateLocalQcm}
              className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-xs sm:text-sm font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-50 rounded-xl shadow-xs transition-colors cursor-pointer"
            >
              <ListChecks className="w-4 h-4" />
              <span>Générer le QCM</span>
            </button>
          </div>
        </div>
          )}
        </div>
      ) : (
        <>
          {/* Active Quiz Pill + Button to return to Generator */}
          <div className="w-full max-w-full min-w-0 flex flex-wrap items-center justify-between gap-2 pb-1">
            <div className="inline-flex items-center gap-2 overflow-x-auto no-scrollbar">
              <span className="min-h-[38px] px-3.5 py-2 text-xs font-medium rounded-xl border bg-rose-700 text-white border-rose-700 whitespace-nowrap shrink-0 inline-flex items-center gap-2">
                <span>
                  {totalQuestions} Q ·{' '}
                  {generatedConfig?.difficultyFilter && generatedConfig.difficultyFilter !== 'all'
                    ? DIFFICULTY_META[generatedConfig.difficultyFilter].label
                    : 'Facile · Moyen · Difficile'}
                </span>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {zipLesson && user && (
                <button
                  type="button"
                  onClick={() => {
                    setDrillMode(false);
                    setShowAiGenerator(true);
                    setViewMode('generator');
                  }}
                  className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors cursor-pointer shrink-0"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Générer IA (Gemini)</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setDrillMode(false);
                  setShowAiGenerator(false);
                  setViewMode('generator');
                }}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] rounded-xl transition-colors cursor-pointer shrink-0"
              >
                <SlidersHorizontal className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
                <span>Générer un nouveau QCM</span>
              </button>
            </div>
          </div>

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
                          submitted
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-700 dark:text-rose-400'
                        }`}
                      />
                    </svg>
                    <span className="absolute text-[10px] font-bold tabular-nums text-slate-900 dark:text-slate-100">
                      {submitted ? `${myNoteOn20}/20` : `${ringPct}%`}
                    </span>
                  </div>

                  <div className="space-y-0.5 min-w-0">
                    <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display leading-snug break-words line-clamp-2">
                      {lessonTitle}
                    </h2>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      <span>
                        {totalQuestions} questions · Note /20 · {matiere}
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
                          submitted
                            ? 'text-emerald-700 dark:text-emerald-400 font-bold'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {submitted
                          ? `Note : ${myNoteOn20}/20 (${score}/${totalQuestions} justes)`
                          : answeredCount > 0
                          ? `En cours (${answeredCount}/${totalQuestions} réponses)`
                          : `Non commencé (0/${totalQuestions})`}
                      </strong>
                    </span>
                  </div>

                  {partnerAttempts.map((pa) => {
                    const partnerNoteOn20 = formatScoreOn20(pa.score, pa.totalQuestions);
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
                            ? `Note : ${partnerNoteOn20}/20 (${pa.score}/${pa.totalQuestions})`
                            : `En cours (${pa.answeredCount}/${pa.totalQuestions})`}
                        </strong>
                      </div>
                    );
                  })}

                  {submitted && (
                    <button
                      type="button"
                      onClick={handleRetake}
                      className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Refaire
                    </button>
                  )}
                </div>
              </div>

              {/* Optional Exam Timer (Chrono examen) - pre-submission */}
              {!submitted && (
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
                            { key: 'auto', label: `Auto (${Math.max(3, totalQuestions)}m)` },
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
                          <span>
                            {timerHasStarted && timerRemainingSec > 0 ? 'Reprendre' : 'Démarrer chrono'}
                          </span>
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
                        disabled={answeredCount === 0}
                        onClick={handleSubmitAttempt}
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
              {submitted && (
                <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="w-4 h-4" />
                      {myScorePct >= 80 ? 'Excellent !' : myScorePct >= 50 ? 'Bravo !' : 'On continue !'}{' '}
                      <span className="tabular-nums">
                        {myNoteOn20}/20 ({score}/{totalQuestions} bonnes réponses)
                      </span>
                    </span>
                    <span className="text-slate-500 dark:text-slate-400">
                      {myScorePct >= 75
                        ? 'Très bien maîtrisé — filtrez vos erreurs ou passez au module suivant.'
                        : 'Consultez les corrections ou lancez une révision ciblée.'}
                    </span>
                  </div>

                  {partnerAttempts.length > 0 && (
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3 py-2 rounded-xl bg-stone-50 dark:bg-[#0b0e14] border border-stone-200/80 dark:border-white/[0.08] text-xs">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-slate-600 dark:text-slate-300">
                        <Users className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
                        Salon :
                      </span>
                      {partnerAttempts.map((pa) => {
                        const partnerNoteOn20 = formatScoreOn20(pa.score, pa.totalQuestions);
                        return (
                          <span
                            key={pa.userId}
                            className="tabular-nums text-slate-700 dark:text-slate-300"
                          >
                            {pa.displayName} :{' '}
                            <strong className="text-slate-900 dark:text-slate-100">
                              {pa.submitted
                                ? `${partnerNoteOn20}/20 (${pa.score}/${pa.totalQuestions})`
                                : `En cours (${pa.answeredCount}/${pa.totalQuestions})`}
                            </strong>
                          </span>
                        );
                      })}
                    </div>
                  )}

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
                </div>
              )}

              {!submitted && answeredCount > 0 && (
                <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-slate-600 dark:text-slate-300 tabular-nums">
                    En cours ·{' '}
                    <strong className="text-slate-900 dark:text-slate-100">
                      {answeredCount}/{totalQuestions}
                    </strong>{' '}
                    {answeredCount > 1 ? 'réponses enregistrées' : 'réponse enregistrée'}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (firstUnansweredOrigIdx >= 0) {
                        questionRefs.current[firstUnansweredOrigIdx]?.scrollIntoView({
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
                    {firstUnansweredDisplayPos >= 0
                      ? `Continuer (Q${firstUnansweredDisplayPos + 1})`
                      : 'Aller à Valider'}
                  </button>
                </div>
              )}
            </div>

            {/* FOCUSED MISSED-QUESTIONS DRILL MODE */}
            {submitted && drillMode ? (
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

                {wrongIndices.map((origIdx, idxInList) => {
                  const q = questions[origIdx];
                  const prevQ = idxInList > 0 ? questions[wrongIndices[idxInList - 1]] : null;
                  const diff = q.difficulty || 'moyen';
                  const showDivider = !prevQ || (prevQ.difficulty || 'moyen') !== diff;
                  const chosen = drillAnswers[origIdx];
                  const checked = Boolean(drillChecked[origIdx]);
                  const mastered = checked && chosen === q.correct;
                  const displayNum = displayNumberMap.get(origIdx) || origIdx + 1;

                  return (
                    <React.Fragment key={origIdx}>
                      {showDivider && (
                        <DifficultyDivider difficulty={diff} count={drillDifficultyTotals[diff]} />
                      )}
                      <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 space-y-3.5">
                        <div className="flex items-start justify-between gap-4">
                          <div className="space-y-1">
                            <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                              Question {displayNum} · {DIFFICULTY_META[diff].label}
                            </div>
                            <p
                              dir="auto"
                              className="text-sm sm:text-base font-semibold text-slate-900 dark:text-slate-100 leading-relaxed"
                            >
                              {q.q}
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
                            const chosenNow = chosen === optIdx;
                            const isRightOpt = optIdx === q.correct;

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
                                onClick={() => setDrillAnswers((prev) => ({ ...prev, [origIdx]: optIdx }))}
                                className={`w-full min-h-[48px] text-left px-4 py-2.5 text-sm border rounded-xl transition-all duration-150 flex items-center gap-3 cursor-pointer disabled:cursor-default ${optClass}`}
                              >
                                <span
                                  className={`inline-flex items-center justify-center w-6 h-6 rounded-md border text-xs font-semibold tabular-nums shrink-0 transition-colors ${badgeClass}`}
                                >
                                  {String.fromCharCode(65 + optIdx)}
                                </span>
                                <span dir="auto" className="leading-snug">
                                  {opt}
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          {!checked ? (
                            <button
                              type="button"
                              disabled={typeof chosen !== 'number'}
                              onClick={() => setDrillChecked((prev) => ({ ...prev, [origIdx]: true }))}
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
                                  delete next[origIdx];
                                  return next;
                                });
                                setDrillAnswers((prev) => {
                                  const next = { ...prev };
                                  delete next[origIdx];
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

                        {checked && q.explication && (
                          <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] text-xs">
                            <p
                              dir="auto"
                              className="text-slate-700 dark:text-slate-300 leading-relaxed bg-stone-50/90 dark:bg-[#0b0e14] border-l-2 border-rose-600/70 dark:border-rose-400/70 rounded-r-xl px-3.5 py-2.5"
                            >
                              <strong className="text-slate-900 dark:text-slate-100">
                                Correction :{' '}
                              </strong>
                              {q.explication}
                            </p>
                          </div>
                        )}
                      </div>
                    </React.Fragment>
                  );
                })}
              </div>
            ) : (
              /* ALL QUESTIONS VERTICAL FLOW GROUPED BY DIFFICULTY WITH CLEAR DIVIDERS */
              <>
                <div className="space-y-4">
                  {displayedIndices.length > 0 ? (
                    displayedIndices.map((origIdx, idxInList) => {
                      const q = questions[origIdx];
                      const prevQ =
                        idxInList > 0 ? questions[displayedIndices[idxInList - 1]] : null;
                      const diff = q.difficulty || 'moyen';
                      const showDivider = !prevQ || (prevQ.difficulty || 'moyen') !== diff;

                      const myChoice = answers[String(origIdx)];
                      const isCorrect = submitted && myChoice === q.correct;
                      const displayNum = displayNumberMap.get(origIdx) || idxInList + 1;

                      return (
                        <React.Fragment key={origIdx}>
                          {showDivider && (
                            <DifficultyDivider
                              difficulty={diff}
                              count={displayedDifficultyTotals[diff]}
                            />
                          )}
                          <div
                            ref={(el) => {
                              questionRefs.current[origIdx] = el;
                            }}
                            className="scroll-mt-20 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                          >
                            <div className="flex items-start justify-between gap-4">
                              <div className="space-y-1">
                                <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                                  Question {displayNum} · {DIFFICULTY_META[diff].label}
                                </div>
                                <p
                                  dir="auto"
                                  className="text-sm sm:text-base font-semibold text-slate-900 dark:text-slate-100 leading-relaxed"
                                >
                                  {q.q}
                                </p>
                              </div>
                              {submitted && (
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
                                const chosenByMe = myChoice === optIdx;
                                const isRightOption = optIdx === q.correct;

                                let optClass =
                                  'border-stone-200 dark:border-white/[0.08] bg-stone-50/70 dark:bg-[#0b0e14] hover:bg-stone-100/80 dark:hover:bg-white/[0.05] text-slate-800 dark:text-slate-200';
                                let badgeClass =
                                  'bg-white dark:bg-[#121722] border-stone-200 dark:border-white/[0.1] text-slate-700 dark:text-slate-300';

                                if (!submitted && chosenByMe) {
                                  optClass =
                                    'border-rose-600 dark:border-rose-500 bg-rose-50/80 dark:bg-rose-950/35 text-rose-950 dark:text-rose-100 font-medium ring-1 ring-rose-600/20';
                                  badgeClass = 'bg-rose-700 border-rose-700 text-white';
                                } else if (submitted) {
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
                                    disabled={submitted}
                                    onClick={() => handleSelectOption(origIdx, optIdx)}
                                    className={`w-full min-h-[48px] text-left px-4 py-2.5 text-sm border rounded-xl transition-all duration-150 flex items-center justify-between gap-3 cursor-pointer disabled:cursor-default ${optClass}`}
                                  >
                                    <span className="flex items-start gap-3">
                                      <span
                                        className={`inline-flex items-center justify-center w-6 h-6 rounded-md border text-xs font-semibold tabular-nums shrink-0 mt-0.5 transition-colors ${badgeClass}`}
                                      >
                                        {String.fromCharCode(65 + optIdx)}
                                      </span>
                                      <span dir="auto" className="leading-snug">
                                        {opt}
                                      </span>
                                    </span>
                                  </button>
                                );
                              })}
                            </div>

                            {submitted && q.explication && (
                              <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] text-xs">
                                <p
                                  dir="auto"
                                  className="text-slate-700 dark:text-slate-300 leading-relaxed bg-stone-50/90 dark:bg-[#0b0e14] border-l-2 border-rose-600/70 dark:border-rose-400/70 rounded-r-xl px-3.5 py-2.5"
                                >
                                  <strong className="text-slate-900 dark:text-slate-100">
                                    Correction :{' '}
                                  </strong>
                                  {q.explication}
                                </p>
                              </div>
                            )}
                          </div>
                        </React.Fragment>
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

                {/* Bottom Submit / Results Card */}
                <div
                  ref={submitCardRef}
                  className="scroll-mt-20 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  {submitted ? (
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
                              {myNoteOn20}/20 ({score}/{totalQuestions})
                            </span>
                          </span>
                        </div>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Les corrections détaillées sont affichées sous chaque question.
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
                          {answeredCount}/{totalQuestions} questions répondues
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
                            : answeredCount === 0
                            ? 'Répondez aux questions ci-dessus puis validez ici.'
                            : `Il reste ${remainingCount} question${remainingCount > 1 ? 's' : ''} sans réponse.`}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={handleSubmitAttempt}
                        disabled={answeredCount === 0}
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
        </>
      )}
    </div>
  );
};
