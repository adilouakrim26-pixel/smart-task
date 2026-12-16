import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Download,
  Headphones,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Volume2,
} from 'lucide-react';
import { getPodcastAudio } from '../lib/podcastAudioStore';
import type { LessonDocument, PodcastData } from '../types/cahier';

interface PodcastViewProps {
  roomId: string;
  lesson: LessonDocument;
  onSavePodcast?: (podcast: PodcastData) => Promise<void>;
  onBackToCahier: () => void;
  onOpenQcm?: () => void;
}

const SPEED_OPTIONS = [0.85, 1, 1.2, 1.5] as const;

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const PodcastView: React.FC<PodcastViewProps> = ({
  roomId,
  lesson,
  onBackToCahier,
  onOpenQcm,
}) => {
  const podcast = lesson.cahierData.podcast;

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [audioUrl, setAudioUrl] = useState<string>('');
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [checkingCache, setCheckingCache] = useState<boolean>(true);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [error, setError] = useState<string | null>(null);
  const [showAudit, setShowAudit] = useState<boolean>(false);

  // Hydrate cached WAV audio from IndexedDB for offline playback
  useEffect(() => {
    let active = true;
    let objectUrlToRevoke = '';

    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setError(null);
    setCheckingCache(true);

    if (!podcast) {
      setAudioUrl('');
      setAudioBlob(null);
      setCheckingCache(false);
      return;
    }

    getPodcastAudio(roomId, lesson.id, podcast.id)
      .then((blob) => {
        if (!active) return;
        if (blob && blob.size > 44) {
          objectUrlToRevoke = URL.createObjectURL(blob);
          setAudioBlob(blob);
          setAudioUrl(objectUrlToRevoke);
        } else {
          setAudioBlob(null);
          setAudioUrl('');
        }
      })
      .finally(() => {
        if (active) setCheckingCache(false);
      });

    return () => {
      active = false;
      if (objectUrlToRevoke) {
        URL.revokeObjectURL(objectUrlToRevoke);
      }
    };
  }, [roomId, lesson.id, podcast?.id]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, audioUrl]);

  // Estimate timeline offsets per dialogue turn based on spoken character weights
  const turnOffsets = useMemo(() => {
    const turns = podcast?.turns ?? [];
    if (turns.length === 0) return [];
    const totalChars = turns.reduce((sum, t) => sum + Math.max(10, t.spokenText.length), 0);
    let acc = 0;
    return turns.map((t) => {
      const startRatio = acc / totalChars;
      acc += Math.max(10, t.spokenText.length);
      const endRatio = acc / totalChars;
      return { id: t.id, startRatio, endRatio };
    });
  }, [podcast?.turns]);

  const activeTurnIndex = useMemo(() => {
    if (!duration || duration <= 0 || turnOffsets.length === 0) return -1;
    if (!isPlaying && currentTime === 0) return -1;
    const ratio = Math.min(0.9999, Math.max(0, currentTime / duration));
    const idx = turnOffsets.findIndex((o) => ratio >= o.startRatio && ratio < o.endRatio);
    return idx >= 0 ? idx : turnOffsets.length - 1;
  }, [currentTime, duration, isPlaying, turnOffsets]);

  const togglePlayPause = async () => {
    const el = audioRef.current;
    if (!el || !audioUrl) return;
    if (isPlaying) {
      el.pause();
    } else {
      try {
        await el.play();
      } catch {
        setError('Impossible de lancer la lecture audio sur ce navigateur.');
      }
    }
  };

  const seekBy = (deltaSec: number) => {
    const el = audioRef.current;
    if (!el || !duration) return;
    const next = Math.min(duration, Math.max(0, el.currentTime + deltaSec));
    el.currentTime = next;
    setCurrentTime(next);
  };

  const handleSeekInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const el = audioRef.current;
    const next = Number(e.target.value);
    if (el) {
      el.currentTime = next;
    }
    setCurrentTime(next);
  };

  const handleJumpToTurn = async (turnIndex: number) => {
    const el = audioRef.current;
    if (!el || !audioUrl || !duration || !turnOffsets[turnIndex]) return;
    const targetTime = turnOffsets[turnIndex].startRatio * duration;
    el.currentTime = targetTime;
    setCurrentTime(targetTime);
    if (!isPlaying) {
      try {
        await el.play();
      } catch {
        // Ignore autoplay restrictions
      }
    }
  };

  const handleDownloadAudio = () => {
    if (!audioBlob || !podcast) return;
    const url = URL.createObjectURL(audioBlob);
    const link = document.createElement('a');
    const safeTitle = (lesson.cahierData.lessonTitle || 'Podcast')
      .replace(/[^a-zA-Z0-9\u0600-\u06FF_-]+/g, '_')
      .slice(0, 48);
    link.href = url;
    link.download = `Podcast_${safeTitle}.wav`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (!podcast) {
    return (
      <div className="animate-settle bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 sm:p-10 text-center space-y-5">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 flex items-center justify-center text-rose-700 dark:text-rose-400">
          <Headphones className="w-7 h-7" />
        </div>

        <div className="space-y-2 max-w-lg mx-auto">
          <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100 font-display text-balance">
            Aucun podcast enregistré pour ce cours
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
            Les podcasts déjà sauvegardés restent disponibles à l&apos;écoute, mais aucune nouvelle
            génération audio n&apos;est effectuée.
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={onBackToCahier}
            className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] rounded-xl transition-colors whitespace-nowrap shrink-0"
          >
            <BookOpen className="w-4 h-4" />
            <span>Retour au Cahier</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 animate-settle">
      {/* Audio Studio Player */}
      <div className="no-print bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 sm:p-6 space-y-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              <span className="font-semibold text-rose-700 dark:text-rose-400">
                Podcast bilingue
              </span>
              <span aria-hidden="true">·</span>
              <span>Adil &amp; Khadija</span>
              <span aria-hidden="true">·</span>
              <span>{podcast.turns.length} répliques</span>
              {audioUrl && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                    Sauvegardé hors ligne
                  </span>
                </>
              )}
            </div>
            <h2 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-slate-100 font-display text-balance">
              {podcast.title}
            </h2>
            {podcast.titleDarija && (
              <p
                dir="rtl"
                className="font-arabic text-sm font-semibold text-blue-700 dark:text-blue-400"
              >
                {podcast.titleDarija}
              </p>
            )}
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed max-w-2xl">
              {podcast.summary}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {podcast.audit && (
              <button
                type="button"
                onClick={() => setShowAudit((v) => !v)}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.07] hover:bg-stone-200 dark:hover:bg-white/[0.12] rounded-xl transition-colors whitespace-nowrap shrink-0"
              >
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>
                  Vérifié ({podcast.audit.coveredSections}/{podcast.audit.totalSections})
                </span>
                {showAudit ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
              </button>
            )}
            {audioUrl && (
              <button
                type="button"
                onClick={handleDownloadAudio}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] rounded-xl transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                Télécharger (.wav)
              </button>
            )}
          </div>
        </div>

        {showAudit && podcast.audit && (
          <div className="border-t border-stone-100 dark:border-white/[0.06] pt-4 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs text-slate-700 dark:text-slate-300">
            <div className="space-y-1">
              <div className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                1. شمولية الدرس ({podcast.audit.coveredSections}/{podcast.audit.totalSections} فقرات
                {podcast.audit.missingItemsAdded > 0 &&
                  ` · +${podcast.audit.missingItemsAdded} تفاصيل مضافة`}
                )
              </div>
              <p dir="auto" className="leading-relaxed font-arabic">
                {podcast.audit.completenessNote}
              </p>
            </div>
            <div className="space-y-1">
              <div className="font-semibold text-slate-900 dark:text-slate-100">
                2. وضوح النطق والدارجة المغربية
              </div>
              <p dir="auto" className="leading-relaxed font-arabic">
                {podcast.audit.pronunciationNote}
              </p>
            </div>
          </div>
        )}

        {error && (
          <div
            dir="auto"
            className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-800 dark:text-red-200 text-xs rounded-xl px-4 py-2.5 leading-relaxed flex flex-wrap items-center justify-between gap-2.5"
          >
            <span className="font-arabic flex-1 min-w-[180px]">{error}</span>
          </div>
        )}

        {checkingCache ? (
          <div className="bg-stone-50 dark:bg-white/[0.04] border border-stone-200 dark:border-white/[0.08] rounded-xl px-4 py-4 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            <span>Chargement de l&apos;audio local...</span>
          </div>
        ) : audioUrl ? (
          <div className="bg-stone-50/80 dark:bg-white/[0.03] border border-stone-200/80 dark:border-white/[0.08] rounded-2xl p-4 space-y-3.5">
            <audio
              ref={audioRef}
              src={audioUrl}
              preload="metadata"
              onLoadedMetadata={(e) => {
                setDuration(e.currentTarget.duration || 0);
              }}
              onTimeUpdate={(e) => {
                setCurrentTime(e.currentTarget.currentTime);
              }}
              onPlay={() => setIsPlaying(true)}
              onPause={() => setIsPlaying(false)}
              onEnded={() => setIsPlaying(false)}
            />

            <div className="flex flex-wrap items-center gap-3 sm:gap-4">
              <button
                type="button"
                onClick={togglePlayPause}
                aria-label={isPlaying ? 'Mettre en pause' : 'Lire le podcast'}
                className="w-12 h-12 rounded-xl bg-rose-700 hover:bg-rose-800 active:scale-[0.98] text-white flex items-center justify-center transition-all shrink-0"
              >
                {isPlaying ? (
                  <Pause className="w-5 h-5" />
                ) : (
                  <Play className="w-5 h-5 ml-0.5" />
                )}
              </button>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => seekBy(-10)}
                  aria-label="Reculer de 10 secondes"
                  className="min-h-[38px] px-2.5 inline-flex items-center gap-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl transition-colors whitespace-nowrap"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  10s
                </button>
                <button
                  type="button"
                  onClick={() => seekBy(10)}
                  aria-label="Avancer de 10 secondes"
                  className="min-h-[38px] px-2.5 inline-flex items-center gap-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl transition-colors whitespace-nowrap"
                >
                  10s
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="flex-1 min-w-[180px] space-y-1">
                <input
                  type="range"
                  aria-label="Progression du podcast"
                  min={0}
                  max={duration || 1}
                  step={0.1}
                  value={Math.min(currentTime, duration || 1)}
                  onChange={handleSeekInput}
                  className="w-full accent-rose-700 dark:accent-rose-500 cursor-pointer"
                />
                <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  <span>{formatTime(currentTime)}</span>
                  <span>{formatTime(duration)}</span>
                </div>
              </div>

              <div className="inline-flex items-center p-0.5 bg-white dark:bg-[#121722] border border-stone-200 dark:border-white/[0.1] rounded-xl shrink-0">
                {SPEED_OPTIONS.map((rate) => (
                  <button
                    key={rate}
                    type="button"
                    onClick={() => setPlaybackRate(rate)}
                    className={`min-h-[32px] px-2 text-[11px] font-mono tabular-nums font-semibold rounded-lg transition-colors whitespace-nowrap ${
                      playbackRate === rate
                        ? 'bg-rose-700 text-white'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    {rate}x
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <div className="bg-stone-50 dark:bg-white/[0.04] border border-stone-200 dark:border-white/[0.08] rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                <Volume2 className="w-4 h-4 text-rose-700 dark:text-rose-400" />
                <span>Script disponible ci-dessous</span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                L&apos;audio n&apos;est pas stocké sur cet appareil, mais la transcription complète reste lisible hors ligne.
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Interactive Bilingual Transcript */}
      <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl overflow-hidden shadow-xs">
        <div className="px-5 py-3.5 border-b border-stone-100 dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 font-display">
            Transcription du dialogue · نص الحوار
          </h3>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            {audioUrl
              ? 'Touchez une réplique pour écouter à ce moment'
              : 'Français + Darija marocaine'}
          </span>
        </div>

        <div className="divide-y divide-stone-100 dark:divide-white/[0.06]">
          {podcast.turns.map((turn, idx) => {
            const isAdil = turn.speaker === 'Adil' || turn.speaker === 'Karim';
            const isActive = idx === activeTurnIndex;

            return (
              <button
                key={turn.id || idx}
                type="button"
                onClick={() => handleJumpToTurn(idx)}
                disabled={!audioUrl}
                className={`w-full text-left px-5 py-4 transition-colors block ${
                  isActive
                    ? 'bg-rose-50/70 dark:bg-rose-950/25'
                    : audioUrl
                      ? 'hover:bg-stone-50/80 dark:hover:bg-white/[0.03]'
                      : ''
                }`}
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1.5 text-xs">
                  <span
                    className={`font-bold ${
                      isAdil
                        ? 'text-rose-700 dark:text-rose-400'
                        : 'text-blue-700 dark:text-blue-400'
                    }`}
                  >
                    {isAdil ? 'Adil' : 'Khadija'}
                  </span>
                  {turn.sectionTitle && (
                    <>
                      <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
                        ·
                      </span>
                      <span className="text-slate-500 dark:text-slate-400 truncate max-w-[320px]">
                        {turn.sectionTitle}
                      </span>
                    </>
                  )}
                  {isActive && (
                    <>
                      <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
                        ·
                      </span>
                      <span className="text-rose-700 dark:text-rose-400 font-semibold">
                        En lecture
                      </span>
                    </>
                  )}
                </div>

                <p
                  dir="auto"
                  className="text-sm sm:text-[15px] leading-relaxed text-slate-800 dark:text-slate-200 font-arabic"
                >
                  {turn.displayText}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Bottom Action Handoff */}
      <div className="no-print bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBackToCahier}
          className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.05] rounded-xl transition-colors whitespace-nowrap"
        >
          <BookOpen className="w-4 h-4" />
          Revenir au Cahier bilingue
        </button>

        {onOpenQcm && (
          <button
            type="button"
            onClick={onOpenQcm}
            className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors whitespace-nowrap"
          >
            <CheckSquare className="w-4 h-4" />
            Tester mes connaissances en QCM
          </button>
        )}
      </div>
    </div>
  );
};
