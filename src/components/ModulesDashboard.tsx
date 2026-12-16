import React, { useDeferredValue, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  Clock,
  FileArchive,
  ListChecks,
  Plus,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { doc, setDoc, deleteDoc, serverTimestamp } from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { commitOfflineSafe, db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  getLatestInProgressZipQcm,
  type ActiveQcmResumeInfo,
} from '../lib/offlineCache';
import { getLessonTimestampSeconds } from '../lib/lessonSort';
import {
  formatQcmRemainingTime,
  resolveLessonModuleId,
  resolveQcmModuleId,
} from '../lib/qcmLifecycle';
import {
  normalizeSearchText,
  searchModulesAndLessons,
  splitSearchTerms,
} from '../lib/searchUtils';
import { resolveZipLessonModuleId } from '../lib/zipLessonImporter';
import type { ThemeMode } from '../lib/theme';
import type { ModuleColorKey } from '../constants/defaultModules';
import {
  getModuleCover,
  MODULE_COLOR_OPTIONS,
  splitModuleTitle,
} from '../constants/moduleCovers';
import { ModuleCoverBackdrop } from './ModuleCoverBackdrop';
import type {
  LessonDocument,
  ModuleItem,
  QcmDocument,
  RoomMember,
  StudyRoom,
} from '../types/cahier';
import type { StoredZipLesson } from '../types/zipLesson';

interface ModulesDashboardProps {
  roomId: string;
  user: User;
  room: StudyRoom;
  members: RoomMember[];
  modules: ModuleItem[];
  lessons: LessonDocument[];
  zipLessons?: StoredZipLesson[];
  qcms: QcmDocument[];
  themeMode?: ThemeMode;
  isDark?: boolean;
  onChangeThemeMode?: (next: ThemeMode) => void;
  onOpenRoom: () => void;
  onSelectModule: (moduleId: string) => void;
  onResumeLesson: (moduleId: string, lessonId: string) => void;
  onOpenQcmForLesson: (moduleId: string, lessonId: string) => void;
  onOpenQcmForZip?: (moduleId: string, zipId: string) => void;
  onOpenZipLesson?: (moduleId: string, zipId: string, mode?: 'lesson' | 'quiz') => void;
  onImportZip?: () => void;
  inProgressQcm?: ActiveQcmResumeInfo | null;
  onResumeInProgressQcm?: (info: ActiveQcmResumeInfo) => void;
}

function renderHighlightedWords(text: string, terms: string[]): React.ReactNode {
  if (!text || terms.length === 0) return text;
  const parts = text.split(/(\s+)/);
  return parts.map((part, idx) => {
    if (!part.trim()) return part;
    const normPart = normalizeSearchText(part);
    const matched = terms.some((t) => normPart.includes(t));
    if (!matched) return part;
    return (
      <mark
        key={idx}
        className="bg-amber-200/85 dark:bg-amber-500/30 text-slate-950 dark:text-amber-100 rounded px-0.5"
      >
        {part}
      </mark>
    );
  });
}

export const ModulesDashboard: React.FC<ModulesDashboardProps> = ({
  roomId,
  user,
  room,
  members,
  modules,
  lessons,
  zipLessons = [],
  qcms,
  onOpenRoom,
  onSelectModule,
  onResumeLesson,
  onOpenQcmForLesson,
  onOpenQcmForZip,
  onOpenZipLesson,
  onImportZip,
  inProgressQcm,
  onResumeInProgressQcm,
}) => {
  const [showAdd, setShowAdd] = useState(false);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<ModuleColorKey>('rose');
  const [saving, setSaving] = useState(false);
  const [confirmDeleteModId, setConfirmDeleteModId] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    if (!confirmDeleteModId) return;
    const t = window.setTimeout(() => setConfirmDeleteModId(''), 3000);
    return () => window.clearTimeout(t);
  }, [confirmDeleteModId]);

  const handleAddModule = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim().slice(0, 160);
    if (!trimmed || saving) return;

    setSaving(true);
    const modId = `mod_${Date.now()}`;
    const path = `rooms/${roomId}/modules/${modId}`;

    try {
      await commitOfflineSafe(
        setDoc(doc(db, 'rooms', roomId, 'modules', modId), {
          name: trimmed,
          color: newColor,
          order: Math.min(100, modules.length + 1),
          createdBy: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      setNewName('');
      setShowAdd(false);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteModule = async (modId: string) => {
    if (confirmDeleteModId !== modId) {
      setConfirmDeleteModId(modId);
      return;
    }
    setConfirmDeleteModId('');
    const path = `rooms/${roomId}/modules/${modId}`;
    try {
      await commitOfflineSafe(deleteDoc(doc(db, 'rooms', roomId, 'modules', modId)));
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, path);
    }
  };

  const {
    moduleStatsById,
    totalOrphanCount,
    totalLessonsCount,
    totalQuizCount,
  } = useMemo(() => {
    const stats = new Map<string, { count: number; qcmCount: number }>();
    for (const mod of modules) {
      stats.set(mod.id, { count: 0, qcmCount: 0 });
    }
    let orphanCount = 0;

    for (const l of lessons) {
      const modId = resolveLessonModuleId(l, modules);
      if (modId === '__other__') {
        orphanCount += 1;
      } else {
        const entry = stats.get(modId);
        if (entry) entry.count += 1;
        else orphanCount += 1;
      }
    }

    let zipQuizCount = 0;
    for (const z of zipLessons) {
      if (z.questions.length > 0) zipQuizCount += 1;
      const modId = resolveZipLessonModuleId(z, modules);
      if (modId === '__other__') {
        orphanCount += 1;
      } else {
        const entry = stats.get(modId);
        if (entry) {
          entry.count += 1;
          if (z.questions.length > 0) entry.qcmCount += 1;
        } else {
          orphanCount += 1;
        }
      }
    }

    for (const q of qcms) {
      const modId = resolveQcmModuleId(q, lessons, modules);
      const entry = stats.get(modId);
      if (entry) entry.qcmCount += 1;
    }

    return {
      moduleStatsById: stats,
      totalOrphanCount: orphanCount,
      totalLessonsCount: lessons.length + zipLessons.length,
      totalQuizCount: qcms.length + zipQuizCount,
    };
  }, [modules, lessons, zipLessons, qcms]);

  const latestFirestoreLesson = lessons[0] || null;
  const latestZipLesson = useMemo(() => {
    if (zipLessons.length === 0) return null;
    return [...zipLessons].sort(
      (a, b) => (b.updatedAt || b.importedAt || 0) - (a.updatedAt || a.importedAt || 0)
    )[0];
  }, [zipLessons]);

  const latestFirestoreMs = latestFirestoreLesson
    ? getLessonTimestampSeconds(latestFirestoreLesson.createdAt) * 1000
    : 0;
  const latestZipMs = latestZipLesson
    ? latestZipLesson.updatedAt || latestZipLesson.importedAt || 0
    : 0;
  const useLatestZip = Boolean(
    latestZipLesson && (!latestFirestoreLesson || latestZipMs >= latestFirestoreMs)
  );

  const latestLesson = useLatestZip ? null : latestFirestoreLesson;
  const latestLessonTargetModuleId = latestLesson
    ? resolveLessonModuleId(latestLesson, modules)
    : '__other__';
  const latestLessonModule =
    latestLesson && latestLessonTargetModuleId !== '__other__'
      ? modules.find((m) => m.id === latestLessonTargetModuleId) || null
      : null;

  const activeLatestZip = useLatestZip ? latestZipLesson : null;
  const latestZipModId = activeLatestZip
    ? resolveZipLessonModuleId(activeLatestZip, modules)
    : '__other__';
  const latestZipModule = activeLatestZip
    ? modules.find((m) => m.id === latestZipModId) || null
    : null;

  const latestEntryCover = activeLatestZip
    ? getModuleCover(
        latestZipModule?.name || activeLatestZip.matiere,
        latestZipModule?.color || 'slate',
        latestZipModule?.id || '__other__'
      )
    : latestLesson
    ? getModuleCover(
        latestLessonModule?.name || latestLesson.subject,
        latestLessonModule?.color || 'slate',
        latestLessonModule?.id || '__other__'
      )
    : null;

  const inProgressZipQcm = useMemo(
    () => getLatestInProgressZipQcm(user.uid, zipLessons),
    [user.uid, zipLessons]
  );
  const preferZipResume = Boolean(
    inProgressZipQcm &&
      (!inProgressQcm || !onResumeInProgressQcm || inProgressZipQcm.updatedAt > inProgressQcm.updatedAt)
  );
  const resumeZipModId = inProgressZipQcm
    ? resolveZipLessonModuleId(
        zipLessons.find((z) => z.id === inProgressZipQcm.zipId) || {
          moduleId: inProgressZipQcm.moduleId,
          module: inProgressZipQcm.matiere,
          matiere: inProgressZipQcm.matiere,
          titre: inProgressZipQcm.titre,
        },
        modules
      )
    : '';
  const resumeZipModule = resumeZipModId
    ? modules.find((m) => m.id === resumeZipModId) || null
    : null;
  const resumeZipCover = inProgressZipQcm
    ? getModuleCover(
        resumeZipModule?.name || inProgressZipQcm.matiere,
        resumeZipModule?.color || 'amber',
        resumeZipModule?.id
      )
    : null;

  const qcmObj = inProgressQcm ? qcms.find((q) => q.id === inProgressQcm.qcmId) || null : null;
  const qcmLesson = inProgressQcm
    ? lessons.find((l) => l.id === inProgressQcm.lessonId) || null
    : null;
  const qcmModuleId = qcmObj
    ? resolveQcmModuleId(qcmObj, lessons, modules)
    : qcmLesson
    ? resolveLessonModuleId(qcmLesson, modules)
    : '';
  const qcmModule = modules.find((m) => m.id === qcmModuleId) || null;
  const qcmCover = inProgressQcm
    ? getModuleCover(
        qcmModule?.name || qcmLesson?.subject || inProgressQcm.lessonTitle,
        qcmModule?.color || 'amber',
        qcmModule?.id
      )
    : null;

  const trimmedSearch = searchQuery.trim();
  const deferredSearch = useDeferredValue(trimmedSearch);
  const isSearching = trimmedSearch.length > 0;
  const searchTerms = useMemo(() => splitSearchTerms(deferredSearch), [deferredSearch]);
  const searchResults = useMemo(() => {
    if (!deferredSearch) {
      return { matchingModules: [] as ModuleItem[], lessonHits: [] };
    }
    return searchModulesAndLessons({
      query: deferredSearch,
      modules,
      lessons,
    });
  }, [deferredSearch, modules, lessons]);

  const zipSearchHits = useMemo(() => {
    if (!isSearching || searchTerms.length === 0) {
      return [] as {
        zip: StoredZipLesson;
        snippets: { text: string; isDarija: boolean }[];
      }[];
    }
    const arabicRegex = /[\u0600-\u06FF]/;
    const results: {
      zip: StoredZipLesson;
      snippets: { text: string; isDarija: boolean }[];
    }[] = [];

    for (const z of zipLessons) {
      const metaHay = normalizeSearchText(`${z.titre} ${z.matiere} ${z.module || ''}`);
      const qTexts = z.questions.map((q) =>
        `${q.q} ${(q.options || []).join(' ')} ${q.explication || ''}`
      );
      const fullHay = normalizeSearchText(`${metaHay} ${qTexts.join(' ')}`);
      if (!searchTerms.every((t) => fullHay.includes(t))) continue;

      const snippets: { text: string; isDarija: boolean }[] = [];
      for (const q of z.questions) {
        if (snippets.length >= 2) break;
        const qNorm = normalizeSearchText(q.q);
        const expNorm = normalizeSearchText(q.explication || '');
        if (searchTerms.some((t) => qNorm.includes(t))) {
          snippets.push({ text: q.q, isDarija: arabicRegex.test(q.q) });
        } else if (q.explication && searchTerms.some((t) => expNorm.includes(t))) {
          snippets.push({
            text: `${q.q} — ${q.explication}`,
            isDarija: arabicRegex.test(q.explication),
          });
        }
      }

      results.push({ zip: z, snippets });
    }
    return results;
  }, [isSearching, searchTerms, zipLessons]);

  const previewCover = getModuleCover(newName, newColor);
  const previewTitleParts = splitModuleTitle(newName || 'Nouveau module');
  const firstName = (user.displayName || 'Étudiant').split(' ')[0];
  const orphanCover = getModuleCover('Autres cours', 'rose', '__other__');

  return (
    <div className="space-y-6 animate-settle">
      {/* Unboxed Editorial Header */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pt-1">
        <div className="space-y-1.5 min-w-0">
          <p className="text-xs font-medium text-rose-700 dark:text-rose-400 truncate">
            Bonjour {firstName} · {room.name}
          </p>
          <h1 className="text-3xl sm:text-4xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight leading-none [text-wrap:balance]">
            Mes Cahiers
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 tabular-nums pt-0.5">
            {modules.length} {modules.length > 1 ? 'modules' : 'module'} · {totalLessonsCount} cours ·{' '}
            {totalQuizCount} QCM · {members.length}/5 membres
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenRoom}
            className="group min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] shadow-[0_1px_2px_rgba(15,23,42,0.04)] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
          >
            <Users
              className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors"
              strokeWidth={1.75}
            />
            <span className="tabular-nums">{members.length < 2 ? 'Inviter' : `${members.length}/5`}</span>
          </button>

          {onImportZip && (
            <button
              type="button"
              onClick={onImportZip}
              className="min-h-[42px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-xl bg-rose-700 hover:bg-rose-800 text-white shadow-[0_4px_14px_-6px_rgba(190,18,60,0.5)] active:scale-[0.97] transition-all whitespace-nowrap cursor-pointer"
            >
              <FileArchive className="w-3.5 h-3.5" strokeWidth={2} />
              <span>Importer ZIP</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowAdd((v) => !v)}
            aria-expanded={showAdd}
            className={`min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl border shadow-[0_1px_2px_rgba(15,23,42,0.04)] active:scale-[0.97] transition-all whitespace-nowrap cursor-pointer ${
              showAdd
                ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                : 'bg-white dark:bg-[#121722] text-slate-800 dark:text-slate-100 border-stone-200/90 dark:border-white/[0.1] hover:border-stone-300 dark:hover:border-white/[0.2] hover:bg-stone-50 dark:hover:bg-white/[0.08]'
            }`}
          >
            <Plus
              className={`w-3.5 h-3.5 transition-transform duration-200 ${
                showAdd ? 'rotate-45' : ''
              }`}
              strokeWidth={2.1}
            />
            <span>Module</span>
          </button>
        </div>
      </header>

      {/* Global Instant Search Bar (FR + Darija accent/tashkeel-insensitive) */}
      <div className="relative">
        <Search
          className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-500"
          strokeWidth={1.85}
        />
        <input
          type="search"
          dir="auto"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && searchQuery) {
              setSearchQuery('');
            }
          }}
          placeholder="Recherche instantanée : module, cours, notion en français ou الدارجة..."
          aria-label="Rechercher un module, un cours ou un extrait en français ou Darija"
          className="w-full min-h-[46px] pl-10 pr-11 py-2.5 text-sm bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-stone-200/90 dark:border-white/[0.09] rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] focus:outline-none focus:ring-2 focus:ring-rose-600/80 transition-shadow"
        />
        {isSearching && (
          <button
            type="button"
            onClick={() => setSearchQuery('')}
            aria-label="Effacer la recherche"
            className="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 inline-flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.08] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Streamlined Create Module Drawer */}
      {showAdd && (
        <form
          onSubmit={handleAddModule}
          className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.09] rounded-2xl p-4 sm:p-5 space-y-4 shadow-xs animate-settle"
        >
          <div className="flex flex-col sm:flex-row gap-4 sm:items-center">
            {/* Live cover preview */}
            <div className="relative w-full sm:w-36 h-22 rounded-xl overflow-hidden shrink-0 ring-1 ring-inset ring-white/12">
              <ModuleCoverBackdrop cover={previewCover} alt={previewTitleParts.title} />
              <div className="relative z-10 h-full p-2.5 flex items-end">
                <span className="text-[11px] font-display font-bold text-white truncate max-w-[85%]">
                  {previewTitleParts.title}
                </span>
              </div>
            </div>

            <div className="flex-1 min-w-0 space-y-3">
              <div>
                <label
                  htmlFor="new-module-name"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Nom du module
                </label>
                <input
                  id="new-module-name"
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Ex: IPS2 - Pharmacologie générale"
                  maxLength={160}
                  autoFocus
                  required
                  className="w-full min-h-[42px] px-3.5 py-2 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                  className="flex items-center gap-2"
                  role="group"
                  aria-label="Thème visuel du cahier"
                >
                  <span className="text-xs text-slate-500 dark:text-slate-400 mr-0.5">Fond</span>
                  {MODULE_COLOR_OPTIONS.map((c) => {
                    const active = newColor === c.key;
                    return (
                      <button
                        key={c.key}
                        type="button"
                        onClick={() => setNewColor(c.key)}
                        aria-label={c.label}
                        aria-pressed={active}
                        title={c.label}
                        className={`w-6 h-6 rounded-full ${c.swatchClass} transition-transform flex items-center justify-center ${
                          active
                            ? 'ring-2 ring-offset-2 ring-slate-900 dark:ring-white ring-offset-white dark:ring-offset-[#121722] scale-110'
                            : 'opacity-75 hover:opacity-100 hover:scale-105'
                        }`}
                      >
                        {active && <Check className="w-3 h-3 text-white stroke-[3]" />}
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-2 ml-auto">
                  <button
                    type="button"
                    onClick={() => setShowAdd(false)}
                    className="min-h-[38px] px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl transition-colors"
                  >
                    Annuler
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="min-h-[38px] px-4 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-60 rounded-xl transition-colors"
                  >
                    {saving ? 'Ajout...' : 'Créer'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </form>
      )}

      {/* Ranked Instant Search Results */}
      {isSearching ? (
        <section aria-label="Résultats de recherche" className="space-y-5 animate-settle">
          <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums px-0.5">
            <span>
              {searchResults.matchingModules.length} module
              {searchResults.matchingModules.length > 1 ? 's' : ''} ·{' '}
              {searchResults.lessonHits.length + zipSearchHits.length} cours trouvé
              {searchResults.lessonHits.length + zipSearchHits.length > 1 ? 's' : ''}
            </span>
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="font-medium text-rose-700 dark:text-rose-400 hover:underline cursor-pointer"
            >
              Tout afficher
            </button>
          </div>

          {searchResults.matchingModules.length > 0 && (
            <div className="space-y-2.5">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-0.5">
                Modules correspondants
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {searchResults.matchingModules.map((mod) => {
                  const modStats = moduleStatsById.get(mod.id) || { count: 0, qcmCount: 0 };
                  const modLessonsCount = modStats.count;
                  const modQcmsCount = modStats.qcmCount;
                  const cover = getModuleCover(mod.name, mod.color, mod.id);
                  const { kicker, title } = splitModuleTitle(mod.name);
                  return (
                    <button
                      key={mod.id}
                      type="button"
                      onClick={() => onSelectModule(mod.id)}
                      className={`group relative h-28 rounded-2xl overflow-hidden ${cover.gradient} text-left px-4 py-3.5 flex flex-col justify-between shadow-xs hover:-translate-y-0.5 transition-all cursor-pointer`}
                    >
                      <ModuleCoverBackdrop cover={cover} alt={title} compact interactive />
                      <div className="relative z-10 text-[10.5px] uppercase tracking-wider text-white/70 truncate">
                        {kicker || 'Module'}
                      </div>
                      <div className="relative z-10 flex items-end justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-sm font-bold text-white font-display truncate">
                            {title}
                          </div>
                          <div className="text-[11px] text-white/75 tabular-nums">
                            {modLessonsCount} cours
                            {modQcmsCount > 0 ? ` · ${modQcmsCount} QCM` : ''}
                          </div>
                        </div>
                        <ChevronRight className="w-4 h-4 text-white/75 group-hover:translate-x-0.5 transition-transform shrink-0" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {searchResults.lessonHits.length > 0 && (
            <div className="space-y-2.5">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-0.5">
                Cours & extraits correspondants
              </h2>
              <div className="space-y-2.5">
                {searchResults.lessonHits.map(({ lesson, moduleId, moduleName, snippets }) => {
                  const modLabel = splitModuleTitle(moduleName).title;
                  return (
                    <article
                      key={lesson.id}
                      className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="text-[11px] font-medium text-rose-700 dark:text-rose-400 truncate">
                            {modLabel}
                          </div>
                          <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                            {renderHighlightedWords(lesson.title, searchTerms)}
                          </h3>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => onOpenQcmForLesson(moduleId, lesson.id)}
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50 dark:bg-white/[0.05] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.1] rounded-xl transition-colors cursor-pointer"
                          >
                            <ListChecks className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                            <span>QCM</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onResumeLesson(moduleId, lesson.id)}
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 rounded-xl transition-colors cursor-pointer"
                          >
                            <BookOpen className="w-3.5 h-3.5" />
                            <span>Ouvrir</span>
                          </button>
                        </div>
                      </div>

                      {snippets.length > 0 && (
                        <div className="space-y-2 pt-2 border-t border-stone-100 dark:border-white/[0.06]">
                          {snippets.map((sn, sIdx) => (
                            <div
                              key={sIdx}
                              dir={sn.isDarija ? 'rtl' : 'ltr'}
                              className={`text-xs leading-relaxed rounded-xl px-3 py-2 bg-stone-50/85 dark:bg-white/[0.03] border border-stone-200/60 dark:border-white/[0.06] ${
                                sn.isDarija ? 'font-arabic text-right' : 'text-left'
                              }`}
                            >
                              {sn.sectionTitle && (
                                <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-0.5">
                                  {renderHighlightedWords(sn.sectionTitle, searchTerms)}
                                </div>
                              )}
                              <p className="text-slate-600 dark:text-slate-400">
                                {renderHighlightedWords(sn.text, searchTerms)}
                              </p>
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </div>
          )}

          {zipSearchHits.length > 0 && onOpenZipLesson && (
            <div className="space-y-2.5">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-0.5">
                Leçons ZIP correspondantes
              </h2>
              <div className="space-y-2.5">
                {zipSearchHits.map(({ zip, snippets }) => {
                  const targetModId = resolveZipLessonModuleId(zip, modules);
                  const targetMod = modules.find((m) => m.id === targetModId);
                  const modLabel = targetMod ? splitModuleTitle(targetMod.name).title : zip.matiere;
                  return (
                    <article
                      key={zip.storageKey || `${zip.roomId || 'local'}_${zip.id}`}
                      className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="text-[11px] font-medium text-rose-700 dark:text-rose-400 truncate">
                            {modLabel}
                            {zip.questions.length > 0 ? ` · ${zip.questions.length} QCM` : ''}
                            {zip.schemas.length > 0
                              ? ` · ${zip.schemas.length} schéma${zip.schemas.length > 1 ? 's' : ''}`
                              : ''}
                          </div>
                          <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                            {renderHighlightedWords(zip.titre, searchTerms)}
                          </h3>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={zip.questions.length === 0}
                            onClick={() =>
                              onOpenQcmForZip
                                ? onOpenQcmForZip(targetModId, zip.id)
                                : onOpenZipLesson(targetModId, zip.id, 'quiz')
                            }
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50 dark:bg-white/[0.05] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.1] disabled:opacity-50 rounded-xl transition-colors cursor-pointer"
                          >
                            <ListChecks className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                            <span>QCM</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenZipLesson(targetModId, zip.id, 'lesson')}
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 rounded-xl transition-colors cursor-pointer"
                          >
                            <BookOpen className="w-3.5 h-3.5" />
                            <span>Ouvrir</span>
                          </button>
                        </div>
                      </div>

                      {snippets.length > 0 && (
                        <div className="space-y-2 pt-2 border-t border-stone-100 dark:border-white/[0.06]">
                          {snippets.map((sn, sIdx) => (
                            <div
                              key={sIdx}
                              dir={sn.isDarija ? 'rtl' : 'ltr'}
                              className={`text-xs leading-relaxed rounded-xl px-3 py-2 bg-stone-50/85 dark:bg-white/[0.03] border border-stone-200/60 dark:border-white/[0.06] ${
                                sn.isDarija ? 'font-arabic text-right' : 'text-left'
                              }`}
                            >
                              <p className="text-slate-600 dark:text-slate-400 line-clamp-2">
                                {renderHighlightedWords(sn.text, searchTerms)}
                              </p>
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </div>
          )}

          {searchResults.matchingModules.length === 0 &&
            searchResults.lessonHits.length === 0 &&
            zipSearchHits.length === 0 && (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center space-y-3">
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Aucun résultat pour « {trimmedSearch} »
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Essayez un mot-clé en français ou en دارجة (sans tenir compte des accents).
              </p>
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="min-h-[38px] px-4 py-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 rounded-xl transition-colors cursor-pointer"
              >
                Effacer la recherche
              </button>
            </div>
          )}
        </section>
      ) : (
        <>
          {/* Single Unified "Continuer" Strip */}
          {!showAdd && preferZipResume && inProgressZipQcm && onOpenQcmForZip ? (
            <section className="bg-amber-50/75 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-500/20 rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
              <div className="flex items-center gap-3.5 min-w-0">
                {resumeZipCover && (
                  <div className="relative hidden sm:block w-14 h-12 rounded-xl overflow-hidden shrink-0 ring-1 ring-inset ring-black/10 dark:ring-white/10">
                    <ModuleCoverBackdrop
                      cover={resumeZipCover}
                      alt={inProgressZipQcm.titre}
                      compact
                      scrim={false}
                    />
                  </div>
                )}
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold text-amber-800 dark:text-amber-300 tabular-nums">
                    <span>
                      QCM en cours · {inProgressZipQcm.answeredCount}/{inProgressZipQcm.totalQuestions}{' '}
                      répondues
                    </span>
                  </div>
                  <div className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                    {inProgressZipQcm.titre}
                  </div>
                  <div className="text-xs text-slate-600 dark:text-slate-400 truncate">
                    {inProgressZipQcm.matiere}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {onOpenZipLesson && (
                  <button
                    type="button"
                    onClick={() => onOpenZipLesson(resumeZipModId, inProgressZipQcm.zipId, 'lesson')}
                    className="min-h-[40px] px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-black/5 dark:hover:bg-white/[0.06] rounded-xl transition-colors whitespace-nowrap cursor-pointer"
                  >
                    Ouvrir le cours
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenQcmForZip(resumeZipModId, inProgressZipQcm.zipId)}
                  className="group flex-1 sm:flex-none min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 dark:bg-amber-600 dark:hover:bg-amber-500 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                >
                  <span>Reprendre</span>
                  <ArrowRight
                    className="w-3.5 h-3.5 transition-transform duration-200 group-hover:translate-x-0.5"
                    strokeWidth={2}
                  />
                </button>
              </div>
            </section>
          ) : !showAdd && inProgressQcm && onResumeInProgressQcm ? (
            <section className="bg-amber-50/75 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-500/20 rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
              <div className="flex items-center gap-3.5 min-w-0">
                {qcmCover && (
                  <div className="relative hidden sm:block w-14 h-12 rounded-xl overflow-hidden shrink-0 ring-1 ring-inset ring-black/10 dark:ring-white/10">
                    <ModuleCoverBackdrop
                      cover={qcmCover}
                      alt={inProgressQcm.lessonTitle}
                      compact
                      scrim={false}
                    />
                  </div>
                )}
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold text-amber-800 dark:text-amber-300 tabular-nums">
                    <span>
                      QCM en cours · {inProgressQcm.answeredCount}/{inProgressQcm.totalQuestions}{' '}
                      répondues
                    </span>
                    {qcmObj && (
                      <span className="inline-flex items-center gap-1 text-amber-700/80 dark:text-amber-300/80 font-medium">
                        <Clock className="w-3 h-3" />
                        {formatQcmRemainingTime(qcmObj)}
                      </span>
                    )}
                  </div>
                  <div className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                    {inProgressQcm.title}
                  </div>
                  <div className="text-xs text-slate-600 dark:text-slate-400 truncate">
                    {inProgressQcm.lessonTitle}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {latestLesson && latestLesson.id !== inProgressQcm.lessonId && (
                  <button
                    type="button"
                    onClick={() => onResumeLesson(latestLessonTargetModuleId, latestLesson.id)}
                    className="min-h-[40px] px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-black/5 dark:hover:bg-white/[0.06] rounded-xl transition-colors whitespace-nowrap"
                  >
                    Dernier cours
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onResumeInProgressQcm(inProgressQcm)}
                  className="group flex-1 sm:flex-none min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 dark:bg-amber-600 dark:hover:bg-amber-500 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                >
                  <span>Reprendre</span>
                  <ArrowRight
                    className="w-3.5 h-3.5 transition-transform duration-200 group-hover:translate-x-0.5"
                    strokeWidth={2}
                  />
                </button>
              </div>
            </section>
          ) : !showAdd && activeLatestZip && latestEntryCover && onOpenZipLesson ? (
            <section className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 shadow-[0_2px_8px_-4px_rgba(15,23,42,0.08)] dark:shadow-[0_12px_32px_-16px_rgba(0,0,0,0.65)]">
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="relative hidden sm:block w-14 h-12 rounded-xl overflow-hidden shrink-0 ring-1 ring-inset ring-black/10 dark:ring-white/10">
                  <ModuleCoverBackdrop
                    cover={latestEntryCover}
                    alt={activeLatestZip.titre}
                    compact
                    scrim={false}
                  />
                </div>
                <div className="min-w-0 space-y-0.5">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate tabular-nums">
                    Dernière séance ·{' '}
                    {splitModuleTitle(latestZipModule?.name || activeLatestZip.matiere).title}
                  </div>
                  <div className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                    {activeLatestZip.titre}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {activeLatestZip.questions.length > 0 && onOpenQcmForZip && (
                  <button
                    type="button"
                    onClick={() => onOpenQcmForZip(latestZipModId, activeLatestZip.id)}
                    className="group min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50 dark:bg-white/[0.05] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.11] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                  >
                    <ListChecks
                      className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors"
                      strokeWidth={1.75}
                    />
                    <span>QCM</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenZipLesson(latestZipModId, activeLatestZip.id, 'lesson')}
                  className="group flex-1 sm:flex-none min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                >
                  <span>Ouvrir</span>
                  <ArrowRight
                    className="w-3.5 h-3.5 transition-transform duration-200 group-hover:translate-x-0.5"
                    strokeWidth={2}
                  />
                </button>
              </div>
            </section>
          ) : !showAdd && latestLesson && latestEntryCover ? (
            <section className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 shadow-[0_2px_8px_-4px_rgba(15,23,42,0.08)] dark:shadow-[0_12px_32px_-16px_rgba(0,0,0,0.65)]">
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="relative hidden sm:block w-14 h-12 rounded-xl overflow-hidden shrink-0 ring-1 ring-inset ring-black/10 dark:ring-white/10">
                  <ModuleCoverBackdrop
                    cover={latestEntryCover}
                    alt={latestLesson.title}
                    compact
                    scrim={false}
                  />
                </div>
                <div className="min-w-0 space-y-0.5">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate tabular-nums">
                    Dernière séance ·{' '}
                    {splitModuleTitle(latestLessonModule?.name || latestLesson.subject).title}
                  </div>
                  <div className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                    {latestLesson.title}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => onOpenQcmForLesson(latestLessonTargetModuleId, latestLesson.id)}
                  className="group min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50 dark:bg-white/[0.05] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.11] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                >
                  <ListChecks
                    className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors"
                    strokeWidth={1.75}
                  />
                  <span>QCM</span>
                </button>
                <button
                  type="button"
                  onClick={() => onResumeLesson(latestLessonTargetModuleId, latestLesson.id)}
                  className="group flex-1 sm:flex-none min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                >
                  <span>Ouvrir</span>
                  <ArrowRight
                    className="w-3.5 h-3.5 transition-transform duration-200 group-hover:translate-x-0.5"
                    strokeWidth={2}
                  />
                </button>
              </div>
            </section>
          ) : null}

          {/* Unified Dark-Studio Frosted-Glass Module Gallery */}
          <section aria-label="Modules">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5">
              {modules.map((mod, idx) => {
                const modStats = moduleStatsById.get(mod.id) || { count: 0, qcmCount: 0 };
                const count = modStats.count;
                const moduleQcmCount = modStats.qcmCount;
                const cover = getModuleCover(mod.name, mod.color, mod.id);
                const { kicker, title } = splitModuleTitle(mod.name);
                const numLabel = String(idx + 1).padStart(2, '0');
                const isConfirmingDelete = confirmDeleteModId === mod.id;

                return (
                  <article
                    key={mod.id}
                    className={`cv-auto group relative h-38 sm:h-48 rounded-2xl overflow-hidden ${cover.gradient} shadow-[0_6px_20px_-10px_rgba(15,23,42,0.28)] dark:shadow-[0_12px_32px_-12px_rgba(0,0,0,0.75)] hover:shadow-[0_18px_36px_-14px_rgba(15,23,42,0.38)] dark:hover:shadow-[0_22px_44px_-14px_rgba(0,0,0,0.9)] hover:-translate-y-0.5 active:scale-[0.99] transition-[transform,box-shadow] duration-150`}
                  >
                    <ModuleCoverBackdrop cover={cover} alt={title} interactive />

                    {/* Subtle glass hairline frame */}
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-white/10 group-hover:ring-white/25 transition-all duration-300"
                    />

                    <button
                      type="button"
                      onClick={() => onSelectModule(mod.id)}
                      className="relative z-10 w-full h-full px-5 py-4 flex flex-col justify-between text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-rose-400 rounded-2xl"
                    >
                      {/* Top quiet index & optional program kicker */}
                      <div className="flex items-center justify-between gap-2 pr-10">
                        <span className="text-[11px] font-medium tracking-wider uppercase text-white/65 tabular-nums">
                          {kicker ? `${numLabel} · ${kicker}` : numLabel}
                        </span>
                      </div>

                      {/* Bottom anchored title positioned comfortably in the clear left zone */}
                      <div className="space-y-2">
                        <h2 className="max-w-[82%] text-base sm:text-[17px] font-bold text-white font-display leading-snug line-clamp-2 [text-wrap:balance]">
                          {title}
                        </h2>

                        <div className="flex items-center justify-between gap-2 text-xs text-white/75 tabular-nums">
                          <span className="truncate">
                            {count === 0
                              ? moduleQcmCount > 0
                                ? `${moduleQcmCount} QCM`
                                : 'Prêt à remplir'
                              : moduleQcmCount > 0
                              ? `${count} cours · ${moduleQcmCount} QCM`
                              : `${count} cours`}
                          </span>
                          <ChevronRight
                            className="w-4 h-4 text-white/70 group-hover:text-white group-hover:translate-x-1 transition-all duration-200 shrink-0"
                            strokeWidth={1.9}
                          />
                        </div>
                      </div>
                    </button>

                    {count === 0 && (
                      <button
                        type="button"
                        onClick={() => handleDeleteModule(mod.id)}
                        title={
                          isConfirmingDelete
                            ? 'Appuyez encore pour supprimer ce module'
                            : 'Supprimer ce module'
                        }
                        aria-label={
                          isConfirmingDelete
                            ? 'Confirmer la suppression du module'
                            : 'Supprimer ce module'
                        }
                        className={`absolute top-3 right-3 z-20 min-h-[34px] rounded-xl text-white flex items-center justify-center gap-1 text-[11px] font-semibold backdrop-blur-xs transition-all ${
                          isConfirmingDelete
                            ? 'px-2.5 bg-red-600 opacity-100 shadow-sm'
                            : 'w-[34px] bg-black/35 hover:bg-red-600/90 opacity-85 lg:opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                        }`}
                      >
                        {isConfirmingDelete ? (
                          <>
                            <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
                            <span>Confirmer</span>
                          </>
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                        )}
                      </button>
                    )}
                  </article>
                );
              })}

              {totalOrphanCount > 0 && (
                <article
                  className={`cv-auto group relative h-38 sm:h-48 rounded-2xl overflow-hidden ${orphanCover.gradient} shadow-[0_6px_20px_-10px_rgba(15,23,42,0.28)] dark:shadow-[0_12px_32px_-12px_rgba(0,0,0,0.75)] hover:shadow-[0_18px_36px_-14px_rgba(15,23,42,0.38)] dark:hover:shadow-[0_22px_44px_-14px_rgba(0,0,0,0.9)] hover:-translate-y-0.5 active:scale-[0.99] transition-[transform,box-shadow] duration-150`}
                >
                  <ModuleCoverBackdrop cover={orphanCover} alt="Autres cours" interactive />
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-white/10 group-hover:ring-white/25 transition-all duration-300"
                  />
                  <button
                    type="button"
                    onClick={() => onSelectModule('__other__')}
                    className="relative z-10 w-full h-full px-5 py-4 flex flex-col justify-between text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-rose-400 rounded-2xl cursor-pointer"
                  >
                    <span className="text-[11px] font-medium tracking-wider uppercase text-white/65">
                      Divers
                    </span>
                    <div className="space-y-2">
                      <h2 className="max-w-[82%] text-base sm:text-[17px] font-bold text-white font-display leading-snug">
                        Autres cours
                      </h2>
                      <div className="flex items-center justify-between gap-2 text-xs text-white/75 tabular-nums">
                        <span className="truncate">{totalOrphanCount} cours</span>
                        <ChevronRight
                          className="w-4 h-4 text-white/70 group-hover:text-white group-hover:translate-x-1 transition-all duration-200 shrink-0"
                          strokeWidth={1.9}
                        />
                      </div>
                    </div>
                  </button>
                </article>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
};
