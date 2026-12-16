import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownAZ,
  ArrowLeft,
  ArrowUpDown,
  BookCopy,
  BookOpen,
  Check,
  Clock,
  CloudUpload,
  FileText,
  FolderInput,
  GitBranch,
  Headphones,
  LayoutGrid,
  ListChecks,
  Loader2,
  LogOut,
  Megaphone,
  Pencil,
  RefreshCw,
  Shield,
  Trash2,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import { onAuthStateChanged, signOut, type User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  serverTimestamp,
} from 'firebase/firestore';
import { auth, commitOfflineSafe, db, handleFirestoreError, OperationType } from './lib/firebase';
import { getUtf8ByteLength, MAX_FIRESTORE_CAHIER_BYTES, reloadAppFresh } from './lib/apiClient';
import { deletePodcastAudio } from './lib/podcastAudioStore';
import {
  clearAllZipQcmState,
  getActiveQcmResume,
  getCachedActiveRoomId,
  getCachedRoomData,
  getCachedRooms,
  purgeLocalQcmArtifacts,
  purgeStaleQcmLocalCache,
  saveCachedRoomData,
  saveCachedRooms,
  setActiveQcmTabState,
  setCachedActiveRoomId,
  type ActiveQcmResumeInfo,
} from './lib/offlineCache';
import {
  QCM_TTL_MS,
  getQcmCreatedAtMs,
  isModuleWideQcm,
  isQcmExpired,
  resolveLessonModuleId,
  resolveQcmModuleId,
} from './lib/qcmLifecycle';
import {
  findMatchingZipModuleId,
  parseZipLessonFile,
  resolveZipLessonModuleId,
} from './lib/zipLessonImporter';
import { deleteZipLesson, getAllZipLessons, saveZipLesson } from './lib/zipLessonsStore';
import {
  computeArrayBufferSha256,
  deleteZipLessonFromRoom,
  downloadZipLessonPdfFromRoom,
  updateZipLessonModuleInRoom,
  uploadZipLessonToRoom,
  zipDocToPartialLesson,
  type FirestoreZipLessonDoc,
} from './lib/zipRoomSync';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AuthAndRoomGate } from './components/AuthAndRoomGate';
import { ModulesDashboard } from './components/ModulesDashboard';
import { ModuleCoverBanner } from './components/ModuleCoverBanner';
import type { QcmEntryView } from './components/QcmWorkspace';
import { OfflineIndicator } from './components/OfflineIndicator';
import { AppUpdateNotice } from './components/AppUpdateNotice';
import { PullToRefresh } from './components/PullToRefresh';
import { ThemeToggle } from './components/ThemeToggle';
import { useAppUpdate } from './lib/appVersion';
import type {
  BatchZipAssignment,
  PendingBatchZipItem,
} from './components/ZipImportStatusModal';

const CahierNotebook = lazy(() =>
  import('./components/CahierNotebook').then((m) => ({ default: m.CahierNotebook }))
);
const MindMapView = lazy(() =>
  import('./components/MindMapView').then((m) => ({ default: m.MindMapView }))
);
const PodcastView = lazy(() =>
  import('./components/PodcastView').then((m) => ({ default: m.PodcastView }))
);
const PolycopView = lazy(() =>
  import('./components/PolycopView').then((m) => ({ default: m.PolycopView }))
);
const QcmWorkspace = lazy(() =>
  import('./components/QcmWorkspace').then((m) => ({ default: m.QcmWorkspace }))
);
const RoomPanel = lazy(() =>
  import('./components/RoomPanel').then((m) => ({ default: m.RoomPanel }))
);
const AdminPanel = lazy(() =>
  import('./components/AdminPanel').then((m) => ({ default: m.AdminPanel }))
);
const ZipImportStatusModal = lazy(() =>
  import('./components/ZipImportStatusModal').then((m) => ({ default: m.ZipImportStatusModal }))
);
const ZipLessonViewer = lazy(() =>
  import('./components/ZipLessonViewer').then((m) => ({ default: m.ZipLessonViewer }))
);
import {
  applyThemeToDocument,
  getStoredThemeMode,
  getStoredThemeSchedule,
  isNightBySchedule,
  resolveIsDark,
  saveThemeMode,
  saveThemeSchedule,
  subscribeScheduledTheme,
  type ThemeMode,
  type ThemeSchedule,
} from './lib/theme';
import {
  getStoredLessonSortMode,
  saveLessonSortMode,
  sortLessonsByMode,
  zipToSortLessonProxy,
  type LessonSortMode,
} from './lib/lessonSort';
import { DEFAULT_APP_SETTINGS, isSuperAdminUser } from './constants/admin';
import { DEFAULT_CAHIER_RULES } from './constants/defaultRules';
import { DEFAULT_IPS1_MODULES } from './constants/defaultModules';
import { MODULE_COLOR_OPTIONS, splitModuleTitle } from './constants/moduleCovers';
import appLogo from './assets/images/app_logo_cahier_1796723859847.jpg';
import type {
  AppSettings,
  CahierData,
  LessonDocument,
  MindMapData,
  ModuleItem,
  PodcastData,
  QcmDocument,
  RoomMember,
  StudyRoom,
} from './types/cahier';
import type { StoredZipLesson } from './types/zipLesson';

type ActiveTab = 'modules' | 'polycop' | 'qcm' | 'room' | 'admin';
type LessonViewMode = 'cahier' | 'mindmap' | 'podcast';

function ViewLoadingFallback() {
  return (
    <div className="py-16 flex items-center justify-center">
      <Loader2 className="w-5 h-5 animate-spin text-rose-700 dark:text-rose-400" />
    </div>
  );
}

function getInitialRoomCodeFromUrl(): string {
  const params = new URLSearchParams(window.location.search);
  return (params.get('room') || '').trim().toUpperCase();
}

function MonCahierApp() {
  const [themeMode, setThemeMode] = useState<ThemeMode>(getStoredThemeMode);
  const [themeSchedule, setThemeSchedule] = useState<ThemeSchedule>(getStoredThemeSchedule);
  const [scheduledDark, setScheduledDark] = useState<boolean>(() =>
    isNightBySchedule(new Date(), getStoredThemeSchedule())
  );
  const isDark = resolveIsDark(themeMode, scheduledDark);
  const hasThemeMountedRef = useRef(false);
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [existingRooms, setExistingRooms] = useState<StudyRoom[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string>('');
  const [room, setRoom] = useState<StudyRoom | null>(null);
  const [members, setMembers] = useState<RoomMember[]>([]);
  const [modules, setModules] = useState<ModuleItem[]>([]);
  const [lessons, setLessons] = useState<LessonDocument[]>([]);
  const [qcms, setQcms] = useState<QcmDocument[]>([]);
  const [selectedModuleId, setSelectedModuleId] = useState<string>('');
  const [selectedLessonId, setSelectedLessonId] = useState<string>('');
  const [lessonViewMode, setLessonViewMode] = useState<LessonViewMode>('cahier');
  const [cahierFocusHint, setCahierFocusHint] = useState<string>('');
  const [cahierFocusTrigger, setCahierFocusTrigger] = useState<number>(0);
  const [activeTab, setActiveTab] = useState<ActiveTab>('modules');
  const [polycopModuleId, setPolycopModuleId] = useState<string>('all');
  const [showExitHint, setShowExitHint] = useState(false);
  const [confirmDeleteLessonId, setConfirmDeleteLessonId] = useState<string>('');
  const [editingLessonId, setEditingLessonId] = useState<string>('');
  const [editingLessonTitle, setEditingLessonTitle] = useState<string>('');
  const [preferredQcmId, setPreferredQcmId] = useState<string>('');
  const [preferredZipId, setPreferredZipId] = useState<string>('');
  const [qcmEntryView, setQcmEntryView] = useState<QcmEntryView>('modules');
  const [qcmEntryTrigger, setQcmEntryTrigger] = useState<number>(0);
  const [resumeTick, setResumeTick] = useState<number>(0);
  const [appSettings, setAppSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [dismissedAnnouncement, setDismissedAnnouncement] = useState<string>('');
  const [standaloneAdmin, setStandaloneAdmin] = useState<boolean>(false);
  const [lessonSortMode, setLessonSortMode] = useState<LessonSortMode>(getStoredLessonSortMode);
  const [zipLessons, setZipLessons] = useState<StoredZipLesson[]>([]);
  const [selectedZipLessonId, setSelectedZipLessonId] = useState<string>('');
  const [selectedZipMode, setSelectedZipMode] = useState<'lesson' | 'schemas' | 'quiz'>('lesson');
  const [zipImporting, setZipImporting] = useState<boolean>(false);
  const [zipSyncing, setZipSyncing] = useState<boolean>(false);
  const [zipSyncProgress, setZipSyncProgress] = useState<{ current: number; total: number } | null>(
    null
  );
  const [zipImportError, setZipImportError] = useState<string | null>(null);
  const [pendingZipImport, setPendingZipImport] = useState<{
    lesson: StoredZipLesson;
    suggestedModuleId: string;
    isMoveOnly?: boolean;
  } | null>(null);
  const [pendingBatchZipImport, setPendingBatchZipImport] = useState<
    PendingBatchZipItem[] | null
  >(null);
  const [batchZipWarnings, setBatchZipWarnings] = useState<string[]>([]);
  const [confirmDeleteZipId, setConfirmDeleteZipId] = useState<string>('');
  const [zipSaveNotice, setZipSaveNotice] = useState<string | null>(null);
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const modulesRef = useRef<ModuleItem[]>([]);
  modulesRef.current = modules;
  const zipLessonsRef = useRef<StoredZipLesson[]>([]);
  zipLessonsRef.current = zipLessons;
  const initialZipLoadPromiseRef = useRef<Promise<StoredZipLesson[]> | null>(null);
  const activeRoomIdRef = useRef<string>('');
  activeRoomIdRef.current = activeRoomId;
  const downloadingZipKeysRef = useRef<Set<string>>(new Set());
  const zipHydrationQueueRef = useRef<{ roomId: string; lesson: StoredZipLesson }[]>([]);
  const activeZipHydrationsRef = useRef<number>(0);
  const flushingZipUploadsRef = useRef<boolean>(false);
  const roomOwnerIdRef = useRef<string>('');
  const ensuredMemberRoomsRef = useRef<Set<string>>(new Set());

  const handleSetLessonSortMode = (next: LessonSortMode) => {
    setLessonSortMode(next);
    saveLessonSortMode(next);
  };

  const isAdmin = isSuperAdminUser(user);

  const seededRoomsRef = useRef<Set<string>>(new Set());
  const historyInitRoomRef = useRef<string>('');
  const restoredQcmRoomRef = useRef<string>('');
  const qcmBackHandlerRef = useRef<(() => boolean) | null>(null);
  const purgedExpiredQcmIdsRef = useRef<Set<string>>(new Set());
  const rawQcmsRef = useRef<QcmDocument[]>([]);
  const processQcmsRef = useRef<(list: QcmDocument[], syncUnlisted?: boolean) => void>(() => {});
  const exitTimerRef = useRef<number | null>(null);
  const navStateRef = useRef({
    activeTab,
    selectedModuleId,
    selectedLessonId,
    selectedZipLessonId,
    lessonViewMode,
    hasZipOverlay: false,
  });
  navStateRef.current = {
    activeTab,
    selectedModuleId,
    selectedLessonId,
    selectedZipLessonId,
    lessonViewMode,
    hasZipOverlay: Boolean(
      pendingZipImport || pendingBatchZipImport || zipImportError
    ),
  };

  const initialUrlRoom = getInitialRoomCodeFromUrl();
  const {
    updateAvailable: swUpdateAvailable,
    refreshing: refreshingApp,
    triggerRefresh: handleManualAppRefresh,
  } = useAppUpdate();

  // Subscribe live to time-based Day/Night schedule (default 20:00 -> 08:00 dark, 08:00 -> 20:00 light)
  useEffect(() => {
    return subscribeScheduledTheme(themeSchedule, (isNight) => {
      setScheduledDark(isNight);
    });
  }, [themeSchedule]);

  useEffect(() => {
    applyThemeToDocument(isDark, hasThemeMountedRef.current);
    hasThemeMountedRef.current = true;
  }, [isDark]);

  // Load locally imported ZIP lessons from IndexedDB on startup (cached promise avoids redundant reads)
  useEffect(() => {
    let active = true;
    const loadPromise = getAllZipLessons();
    initialZipLoadPromiseRef.current = loadPromise;
    void loadPromise.then((items) => {
      if (active) {
        zipLessonsRef.current = items;
        setZipLessons(items);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!confirmDeleteZipId) return;
    const t = window.setTimeout(() => setConfirmDeleteZipId(''), 3000);
    return () => window.clearTimeout(t);
  }, [confirmDeleteZipId]);

  useEffect(() => {
    if (!zipSaveNotice) return;
    const t = window.setTimeout(() => setZipSaveNotice(null), 3500);
    return () => window.clearTimeout(t);
  }, [zipSaveNotice]);

  const handleTriggerZipImport = () => {
    setZipImportError(null);
    setBatchZipWarnings([]);
    if (zipInputRef.current) {
      zipInputRef.current.value = '';
      zipInputRef.current.click();
    }
  };

  const createRoomModule = (rawName: string): string => {
    const moduleName = (rawName || 'Nouveau module').trim().slice(0, 160);
    const normalized = moduleName.toLowerCase();
    const existing = modulesRef.current.find(
      (m) => m.name.trim().toLowerCase() === normalized
    );
    if (existing) return existing.id;

    const modId =
      'mod_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    const nextOrder = Math.min(
      100,
      modulesRef.current.reduce(
        (m, x) => Math.max(m, Number.isFinite(x.order) ? x.order : 0),
        -1
      ) + 1
    );
    const nextColor =
      MODULE_COLOR_OPTIONS[modulesRef.current.length % MODULE_COLOR_OPTIONS.length].key;

    const newModule: ModuleItem = {
      id: modId,
      name: moduleName,
      color: nextColor,
      order: nextOrder,
      createdBy: user?.uid || 'local',
    };
    const nextMods = [...modulesRef.current, newModule];
    modulesRef.current = nextMods;
    setModules(nextMods);

    if (user && room) {
      saveCachedRoomData(room.id, { modules: nextMods });
      void commitOfflineSafe(
        setDoc(doc(db, 'rooms', room.id, 'modules', modId), {
          name: moduleName,
          color: nextColor,
          order: nextOrder,
          createdBy: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    }
    return modId;
  };

  const isSameZipEntry = (
    a: Pick<StoredZipLesson, 'id' | 'roomId'>,
    b: Pick<StoredZipLesson, 'id' | 'roomId'>
  ) => a.id === b.id && (a.roomId || '') === (b.roomId || '');

  const formatZipSyncError = (err: unknown): string => {
    if (err instanceof Error) {
      const msg = err.message || '';
      if (msg.includes('permission-denied') || msg.includes('PERMISSION_DENIED')) {
        return 'Synchronisation refusée : vérifiez que votre compte est vérifié et membre du salon.';
      }
      if (!msg.startsWith('{')) return msg;
    }
    return 'Impossible de synchroniser cette leçon avec le salon.';
  };

  const hydrateZipPdfFromRoom = async (
    targetRoomId: string,
    lessonShell: StoredZipLesson
  ): Promise<void> => {
    const dedupKey = `${targetRoomId}::${lessonShell.id}::${lessonShell.pdfSha256 || 'latest'}`;
    if (downloadingZipKeysRef.current.has(dedupKey)) return;
    downloadingZipKeysRef.current.add(dedupKey);

    try {
      const pdfData = await downloadZipLessonPdfFromRoom(
        targetRoomId,
        lessonShell.id,
        lessonShell.pdfChunkCount,
        lessonShell.pdfByteLength
      );
      const pdfSha256 = lessonShell.pdfSha256 || (await computeArrayBufferSha256(pdfData));
      const fullLesson: StoredZipLesson = {
        ...lessonShell,
        roomId: targetRoomId,
        pdfData,
        pdfSha256,
        isDownloadingPdf: false,
        syncedAt: Date.now(),
        syncPending: false,
      };
      await saveZipLesson(fullLesson);
      if (activeRoomIdRef.current !== targetRoomId) return;
      setZipLessons((prev) => [
        fullLesson,
        ...prev.filter((z) => !isSameZipEntry(z, fullLesson)),
      ]);
    } catch {
      setZipLessons((prev) =>
        prev.map((z) =>
          isSameZipEntry(z, lessonShell) ? { ...z, isDownloadingPdf: false } : z
        )
      );
    } finally {
      downloadingZipKeysRef.current.delete(dedupKey);
    }
  };

  const pumpZipHydrationQueue = () => {
    const MAX_CONCURRENT_ZIP_HYDRATIONS = 2;
    while (
      activeZipHydrationsRef.current < MAX_CONCURRENT_ZIP_HYDRATIONS &&
      zipHydrationQueueRef.current.length > 0
    ) {
      const next = zipHydrationQueueRef.current.shift();
      if (!next) continue;
      if (activeRoomIdRef.current !== next.roomId) continue;
      activeZipHydrationsRef.current += 1;
      void hydrateZipPdfFromRoom(next.roomId, next.lesson).finally(() => {
        activeZipHydrationsRef.current = Math.max(0, activeZipHydrationsRef.current - 1);
        pumpZipHydrationQueue();
      });
    }
  };

  const enqueueZipPdfHydration = (targetRoomId: string, lessonShell: StoredZipLesson) => {
    const dedupKey = `${targetRoomId}::${lessonShell.id}::${lessonShell.pdfSha256 || 'latest'}`;
    if (downloadingZipKeysRef.current.has(dedupKey)) return;
    const alreadyQueued = zipHydrationQueueRef.current.some(
      (item) =>
        item.roomId === targetRoomId &&
        item.lesson.id === lessonShell.id &&
        (item.lesson.pdfSha256 || 'latest') === (lessonShell.pdfSha256 || 'latest')
    );
    if (alreadyQueued) return;
    zipHydrationQueueRef.current.push({ roomId: targetRoomId, lesson: lessonShell });
    pumpZipHydrationQueue();
  };

  const handleZipFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    setZipImporting(true);
    setZipImportError(null);
    setPendingZipImport(null);
    setPendingBatchZipImport(null);
    setBatchZipWarnings([]);

    try {
      // Single ZIP file keeps the exact fast 1-course dialog flow
      if (files.length === 1) {
        const parsed = await parseZipLessonFile(files[0]);
        const currentModules = modulesRef.current;

        if (user && room) {
          const matchedId = findMatchingZipModuleId(parsed, currentModules);
          const suggested =
            matchedId ||
            (parsed.module?.trim() ? '__new__' : currentModules[0]?.id || '__new__');
          setPendingZipImport({
            lesson: parsed,
            suggestedModuleId: suggested,
          });
          return;
        }

        // Standalone (outside a room): save directly to IndexedDB and open
        await saveZipLesson(parsed);
        setZipLessons((prev) => [parsed, ...prev.filter((z) => !isSameZipEntry(z, parsed))]);
        setSelectedLessonId('');
        setSelectedZipLessonId(parsed.id);
        setSelectedZipMode('lesson');
        setActiveTab('modules');
        return;
      }

      // Multi-file batch ZIP import
      const currentModules = modulesRef.current;
      const validItems: PendingBatchZipItem[] = [];
      const warnings: string[] = [];
      const seenIds = new Set<string>();

      for (const file of files) {
        try {
          const parsed = await parseZipLessonFile(file);
          if (seenIds.has(parsed.id)) {
            warnings.push(`${file.name} : doublon ignoré (${parsed.id})`);
            continue;
          }
          seenIds.add(parsed.id);
          const matchedId = findMatchingZipModuleId(parsed, currentModules);
          const suggested =
            matchedId ||
            (parsed.module?.trim() ? '__new__' : currentModules[0]?.id || '__new__');
          validItems.push({
            fileName: file.name,
            lesson: parsed,
            suggestedModuleId: suggested,
          });
        } catch (fileErr) {
          const msg =
            fileErr instanceof Error ? fileErr.message : 'Fichier ZIP invalide.';
          warnings.push(`${file.name} : ${msg}`);
        }
      }

      if (validItems.length === 0) {
        setZipImportError(
          warnings.join('\n') || 'Aucun fichier ZIP valide trouvé dans votre sélection.'
        );
        return;
      }

      if (user && room) {
        setBatchZipWarnings(warnings);
        setPendingBatchZipImport(validItems);
        return;
      }

      // Standalone batch save outside room
      for (const item of validItems) {
        await saveZipLesson(item.lesson);
      }
      setZipLessons((prev) => {
        const added = validItems.map((v) => v.lesson);
        const kept = prev.filter((z) => !added.some((a) => isSameZipEntry(z, a)));
        return [...added, ...kept];
      });
      setSelectedLessonId('');
      setSelectedZipLessonId(validItems[0].lesson.id);
      setSelectedZipMode('lesson');
      setActiveTab('modules');
      setZipSaveNotice(
        `${validItems.length} leçons importées localement` +
          (warnings.length > 0 ? ` (${warnings.length} ignorée${warnings.length > 1 ? 's' : ''})` : '')
      );
    } catch (err) {
      setZipImportError(
        err instanceof Error
          ? err.message
          : 'Impossible de lire ce fichier ZIP. Vérifiez son contenu.'
      );
    } finally {
      setZipImporting(false);
    }
  };

  const handleConfirmZipModuleSave = async (targetModuleId: string, newModuleName?: string) => {
    if (!pendingZipImport) return;
    const { lesson: parsed, isMoveOnly } = pendingZipImport;
    setPendingZipImport(null);

    try {
      const finalModId =
        targetModuleId === '__new__'
          ? createRoomModule(newModuleName || parsed.module || parsed.matiere)
          : targetModuleId;

      const targetModObj = modulesRef.current.find((m) => m.id === finalModId);
      const targetModTitle = targetModObj?.name || newModuleName || parsed.matiere;

      const hasActiveSalon = Boolean(user && room);
      const targetRoomId = room?.id || parsed.roomId;

      if (hasActiveSalon && user && room) {
        const isAlreadySyncedMove = Boolean(
          isMoveOnly && parsed.roomId === room.id && parsed.syncedAt && !parsed.syncPending
        );

        const localDraft: StoredZipLesson = {
          ...parsed,
          roomId: room.id,
          moduleId: finalModId,
          updatedAt: Date.now(),
          createdBy: parsed.createdBy || user.uid,
          creatorName: parsed.creatorName || user.displayName || 'Étudiant',
          syncPending: !isAlreadySyncedMove && parsed.syncPending !== false,
        };

        await saveZipLesson(localDraft);
        if (!parsed.roomId) {
          await deleteZipLesson(parsed.id, undefined);
        }
        setZipLessons((prev) => [
          localDraft,
          ...prev.filter((z) => !isSameZipEntry(z, localDraft) && !isSameZipEntry(z, parsed)),
        ]);

        setConfirmDeleteZipId('');
        setSelectedModuleId(finalModId);
        setSelectedLessonId('');
        setSelectedZipLessonId('');
        setSelectedZipMode('lesson');
        setActiveTab('modules');

        if (isAlreadySyncedMove) {
          await updateZipLessonModuleInRoom(room.id, localDraft.id, finalModId);
          setZipSaveNotice(`Leçon déplacée et synchronisée dans « ${targetModTitle} »`);
        } else {
          setZipSyncing(true);
          setZipSyncProgress(null);
          try {
            const synced = await uploadZipLessonToRoom(room.id, user, localDraft);
            await saveZipLesson(synced);
            setZipLessons((prev) => [
              synced,
              ...prev.filter((z) => !isSameZipEntry(z, synced)),
            ]);
            setZipSaveNotice(
              synced.syncPending
                ? `Enregistrée hors ligne — sync auto dès connexion`
                : isMoveOnly
                  ? `Leçon partagée avec le salon dans « ${targetModTitle} »`
                  : `Leçon synchronisée avec le salon « ${targetModTitle} »`
            );
          } finally {
            setZipSyncing(false);
            setZipSyncProgress(null);
          }
        }
        return;
      }

      const updated: StoredZipLesson = {
        ...parsed,
        ...(targetRoomId ? { roomId: targetRoomId } : {}),
        moduleId: finalModId,
        updatedAt: Date.now(),
      };
      await saveZipLesson(updated);
      setZipLessons((prev) => [updated, ...prev.filter((z) => !isSameZipEntry(z, updated))]);

      setConfirmDeleteZipId('');
      setSelectedModuleId(finalModId);
      setSelectedLessonId('');
      setSelectedZipLessonId('');
      setSelectedZipMode('lesson');
      setActiveTab('modules');
      setZipSaveNotice(
        isMoveOnly
          ? `Leçon déplacée dans « ${targetModTitle} »`
          : `Leçon enregistrée dans « ${targetModTitle} »`
      );
    } catch (err) {
      setZipImportError(formatZipSyncError(err));
    }
  };

  const handleConfirmBatchZipSave = async (assignments: BatchZipAssignment[]) => {
    if (assignments.length === 0) return;
    setPendingBatchZipImport(null);
    setBatchZipWarnings([]);

    try {
      const prepared: StoredZipLesson[] = [];
      let lastModId = '';

      for (const item of assignments) {
        const finalModId =
          item.targetModuleId === '__new__'
            ? createRoomModule(
                item.newModuleName || item.lesson.module || item.lesson.matiere
              )
            : item.targetModuleId;
        lastModId = finalModId;

        const localDraft: StoredZipLesson = {
          ...item.lesson,
          ...(user && room ? { roomId: room.id } : {}),
          moduleId: finalModId,
          updatedAt: Date.now(),
          createdBy: item.lesson.createdBy || user?.uid || 'local',
          creatorName: item.lesson.creatorName || user?.displayName || 'Étudiant',
          syncPending: Boolean(user && room),
        };
        await saveZipLesson(localDraft);
        prepared.push(localDraft);
      }

      setZipLessons((prev) => [
        ...prepared,
        ...prev.filter((z) => !prepared.some((p) => isSameZipEntry(z, p))),
      ]);
      setConfirmDeleteZipId('');
      if (lastModId) setSelectedModuleId(lastModId);
      setSelectedLessonId('');
      setSelectedZipLessonId('');
      setSelectedZipMode('lesson');
      setActiveTab('modules');

      if (user && room) {
        setZipSyncing(true);
        setZipSyncProgress({ current: 0, total: prepared.length });
        let syncedCount = 0;
        let pendingCount = 0;
        try {
          for (let i = 0; i < prepared.length; i++) {
            setZipSyncProgress({ current: i + 1, total: prepared.length });
            const synced = await uploadZipLessonToRoom(room.id, user, prepared[i]);
            await saveZipLesson(synced);
            if (synced.syncPending) pendingCount += 1;
            else syncedCount += 1;
            setZipLessons((prev) => [
              synced,
              ...prev.filter((z) => !isSameZipEntry(z, synced)),
            ]);
          }
          setZipSaveNotice(
            pendingCount === 0
              ? `${syncedCount} leçons synchronisées avec le salon`
              : `${syncedCount} synchronisées · ${pendingCount} en attente de connexion`
          );
        } finally {
          setZipSyncing(false);
          setZipSyncProgress(null);
        }
      } else {
        setZipSaveNotice(`${prepared.length} leçons enregistrées`);
      }
    } catch (err) {
      setZipImportError(formatZipSyncError(err));
    }
  };

  const handleSyncSingleZipToRoom = async (zip: StoredZipLesson) => {
    if (!user || !room) return;
    if (!(zip.pdfData instanceof ArrayBuffer) || zip.pdfData.byteLength < 16) {
      setZipImportError('Le PDF de cette leçon n’est pas disponible localement pour l’envoi.');
      return;
    }
    const targetModId = resolveZipLessonModuleId(zip, modulesRef.current);
    const localWithRoom: StoredZipLesson = {
      ...zip,
      roomId: room.id,
      moduleId: zip.moduleId || (targetModId !== '__other__' ? targetModId : ''),
      syncPending: true,
      updatedAt: Date.now(),
      createdBy: zip.createdBy || user.uid,
      creatorName: zip.creatorName || user.displayName || 'Étudiant',
    };
    setZipSyncing(true);
    setZipImportError(null);
    try {
      await saveZipLesson(localWithRoom);
      if (!zip.roomId) {
        await deleteZipLesson(zip.id, undefined);
      }
      const synced = await uploadZipLessonToRoom(room.id, user, localWithRoom);
      await saveZipLesson(synced);
      setZipLessons((prev) => [
        synced,
        ...prev.filter((z) => !isSameZipEntry(z, synced) && !isSameZipEntry(z, zip)),
      ]);
      setZipSaveNotice(
        synced.syncPending
          ? 'En attente de réseau — sera synchronisée avec le salon'
          : `Leçon « ${synced.titre} » partagée avec le salon`
      );
    } catch (err) {
      setZipImportError(formatZipSyncError(err));
    } finally {
      setZipSyncing(false);
    }
  };

  const handleDeleteZipLesson = async (zipId: string) => {
    if (confirmDeleteZipId !== zipId) {
      setConfirmDeleteZipId(zipId);
      return;
    }
    setConfirmDeleteZipId('');
    await handleDeleteZipLessonDirect(zipId);
  };

  const handleDeleteZipLessonDirect = async (zipId: string) => {
    const scopeList =
      activeRoomId && room
        ? zipLessons.filter((z) => z.roomId === activeRoomId || !z.roomId)
        : zipLessons;
    const target = scopeList.find((z) => z.id === zipId) || zipLessons.find((z) => z.id === zipId);
    const targetRoomId = target?.roomId;

    await deleteZipLesson(zipId, targetRoomId);
    clearAllZipQcmState(user?.uid || 'anon', zipId);
    setZipLessons((prev) =>
      prev.filter((z) => !isSameZipEntry(z, { id: zipId, roomId: targetRoomId }))
    );
    if (selectedZipLessonId === zipId) {
      setSelectedZipLessonId('');
    }
    if (preferredZipId === zipId) {
      setPreferredZipId('');
    }

    if (targetRoomId && user) {
      await deleteZipLessonFromRoom(targetRoomId, zipId).catch(() => {});
    }
  };

  const handleSetThemeMode = (next: ThemeMode) => {
    setThemeMode(next);
    saveThemeMode(next);
  };

  const handleSetThemeSchedule = (next: ThemeSchedule) => {
    const saved = saveThemeSchedule(next);
    setThemeSchedule(saved);
    setScheduledDark(isNightBySchedule(new Date(), saved));
  };

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (u) => {
      setUser(u);
      setAuthLoading(false);
      if (u) {
        const cachedRooms = getCachedRooms(u.uid);
        if (cachedRooms.length > 0) {
          setExistingRooms(cachedRooms);
        }
        const cachedRoomId = getCachedActiveRoomId(u.uid);
        if (cachedRoomId && !initialUrlRoom) {
          setActiveRoomId(cachedRoomId);
        }

        try {
          const userRef = doc(db, 'users', u.uid);
          const userSnap = await getDoc(userRef);
          if (userSnap.exists()) {
            const data = userSnap.data() as { activeRoomId?: string; displayName?: string; email?: string };
            if (data.activeRoomId && !initialUrlRoom) {
              setActiveRoomId(data.activeRoomId);
              setCachedActiveRoomId(u.uid, data.activeRoomId);
            }
            if (navigator.onLine && u.emailVerified && (!data.displayName || !data.email)) {
              await updateDoc(userRef, {
                displayName: (u.displayName || data.displayName || 'Étudiant').slice(0, 120),
                email: (u.email || data.email || 'user@example.com').slice(0, 200),
                updatedAt: serverTimestamp(),
              }).catch(() => {});
            }
          } else if (navigator.onLine && u.emailVerified) {
            await setDoc(userRef, {
              uid: u.uid,
              displayName: (u.displayName || 'Étudiant').slice(0, 120),
              email: (u.email || 'user@example.com').slice(0, 200),
              activeRoomId: cachedRoomId || '',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        } catch {
          // Offline or initial lookup before profile exists — cachedRoomId already restored
        }
      } else {
        setActiveRoomId('');
        setRoom(null);
        setModules([]);
        setLessons([]);
        setQcms([]);
        setStandaloneAdmin(false);
        setAppSettings(DEFAULT_APP_SETTINGS);
      }
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!user) return;
    const roomsQuery = query(
      collection(db, 'rooms'),
      where('memberUids', 'array-contains', user.uid),
      limit(20)
    );
    const unsub = onSnapshot(
      roomsQuery,
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<StudyRoom, 'id'>),
        }));
        if (list.length > 0 || navigator.onLine) {
          setExistingRooms(list);
          saveCachedRooms(user.uid, list);
        }
      },
      (err) => {
        if (navigator.onLine) {
          console.warn('Rooms list listener warning:', err);
        }
      }
    );
    return () => unsub();
  }, [user]);

  // Subscribe once to global admin settings (announcement, maintenance, locks)
  useEffect(() => {
    if (!user || !user.emailVerified) {
      setAppSettings(DEFAULT_APP_SETTINGS);
      return;
    }
    const unsub = onSnapshot(
      doc(db, 'appSettings', 'global'),
      (snap) => {
        if (!snap.exists()) {
          setAppSettings(DEFAULT_APP_SETTINGS);
          return;
        }
        const data = snap.data() as Partial<AppSettings>;
        setAppSettings({
          announcement: typeof data.announcement === 'string' ? data.announcement : '',
          maintenanceMode: Boolean(data.maintenanceMode),
          maintenanceMessage:
            typeof data.maintenanceMessage === 'string' && data.maintenanceMessage.trim()
              ? data.maintenanceMessage
              : DEFAULT_APP_SETTINGS.maintenanceMessage,
          allowNewRooms: data.allowNewRooms !== false,
          allowUploads: data.allowUploads !== false,
          updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : '',
          updatedAt: data.updatedAt,
        });
      },
      () => {
        // Non-fatal fallback to defaults if offline or doc unreadable
      }
    );
    return () => unsub();
  }, [user]);

  // Defensive guard: never allow non-admin state to sit on 'admin' tab
  useEffect(() => {
    if (!isAdmin) {
      if (activeTab === 'admin') setActiveTab('modules');
      if (standaloneAdmin) setStandaloneAdmin(false);
    }
  }, [isAdmin, activeTab, standaloneAdmin]);

  useEffect(() => {
    if (!user || !activeRoomId) {
      setRoom(null);
      setMembers([]);
      setModules([]);
      setLessons([]);
      setQcms([]);
      rawQcmsRef.current = [];
      processQcmsRef.current = () => {};
      return;
    }

    setCachedActiveRoomId(user.uid, activeRoomId);
    purgedExpiredQcmIdsRef.current.clear();
    roomOwnerIdRef.current = '';
    zipHydrationQueueRef.current = zipHydrationQueueRef.current.filter(
      (item) => item.roomId === activeRoomId
    );

    const handleRoomAccessLost = (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('permission-denied') || msg.includes('PERMISSION_DENIED')) {
        if (!isSuperAdminUser(user) && activeRoomIdRef.current === activeRoomId) {
          setCachedActiveRoomId(user.uid, '');
          setRoom(null);
          setActiveRoomId('');
          return;
        }
      }
      if (navigator.onLine) {
        console.warn('Firestore room listener warning:', msg);
      }
    };

    const applyQcmLifecycle = (
      rawList: QcmDocument[],
      syncUnlistedCache = false,
      skipStateIfNoExpiry = false
    ) => {
      const nowMs = Date.now();
      const active: QcmDocument[] = [];
      const expired: QcmDocument[] = [];
      for (const q of rawList) {
        if (isQcmExpired(q, nowMs)) {
          expired.push(q);
        } else {
          active.push(q);
        }
      }

      if (skipStateIfNoExpiry && expired.length === 0) {
        return;
      }

      rawQcmsRef.current = active;
      setQcms(active);
      saveCachedRoomData(activeRoomId, { qcms: active });

      const activeIds = new Set(active.map((q) => q.id));
      purgeStaleQcmLocalCache(
        activeRoomId,
        user.uid,
        expired.map((q) => q.id),
        syncUnlistedCache ? activeIds : undefined
      );

      if (expired.length > 0) {
        setResumeTick((t) => t + 1);
        if (navigator.onLine) {
          for (const exp of expired) {
            if (purgedExpiredQcmIdsRef.current.has(exp.id)) continue;
            const isCreatorOrOwner =
              exp.createdBy === user.uid || roomOwnerIdRef.current === user.uid;
            const pastGrace = nowMs - getQcmCreatedAtMs(exp) > QCM_TTL_MS + 120_000;
            purgedExpiredQcmIdsRef.current.add(exp.id);
            void deleteDoc(
              doc(db, 'rooms', activeRoomId, 'qcms', exp.id, 'attempts', user.uid)
            ).catch(() => {});
            // Stagger parent QCM deletion (creator/owner first, teammates after 2m grace) to avoid 4-way collisions
            if (isCreatorOrOwner || pastGrace) {
              void deleteDoc(doc(db, 'rooms', activeRoomId, 'qcms', exp.id)).catch(() => {});
            }
          }
        }
      }
    };

    processQcmsRef.current = applyQcmLifecycle;

    // Instant offline/cold-boot hydration before Firestore snapshots emit
    const cached = getCachedRoomData(activeRoomId);
    if (cached) {
      if (cached.room) {
        roomOwnerIdRef.current = cached.room.ownerId || '';
        setRoom(cached.room);
      }
      if (cached.members.length > 0) setMembers(cached.members);
      if (cached.modules.length > 0) setModules(cached.modules);
      if (cached.lessons.length > 0) setLessons(cached.lessons);
      if (cached.qcms.length > 0) {
        applyQcmLifecycle(cached.qcms, false, false);
      }
    }

    const unsubRoom = onSnapshot(
      doc(db, 'rooms', activeRoomId),
      (snap) => {
        if (!snap.exists()) {
          if (!navigator.onLine && getCachedRoomData(activeRoomId)?.room) {
            return;
          }
          setCachedActiveRoomId(user.uid, '');
          setRoom(null);
          setActiveRoomId('');
          return;
        }
        const data = { id: snap.id, ...(snap.data() as Omit<StudyRoom, 'id'>) };
        const isMember = Array.isArray(data.memberUids) && data.memberUids.includes(user.uid);
        if (!isMember && !isSuperAdminUser(user) && !snap.metadata.fromCache) {
          setCachedActiveRoomId(user.uid, '');
          setRoom(null);
          setActiveRoomId('');
          return;
        }
        roomOwnerIdRef.current = data.ownerId || '';
        setRoom(data);
        saveCachedRoomData(activeRoomId, { room: data });
      },
      handleRoomAccessLost
    );

    const unsubMembers = onSnapshot(
      query(collection(db, 'rooms', activeRoomId, 'members'), limit(10)),
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<RoomMember, 'id'>),
        }));
        if (list.length > 0 || !snap.metadata.fromCache) {
          setMembers(list);
          saveCachedRoomData(activeRoomId, { members: list });
        }

        // Auto-repair missing member profile once per room session when 4-5 users join concurrently
        const ensureKey = `${activeRoomId}:${user.uid}`;
        if (
          !snap.metadata.fromCache &&
          navigator.onLine &&
          user.emailVerified &&
          !ensuredMemberRoomsRef.current.has(ensureKey)
        ) {
          ensuredMemberRoomsRef.current.add(ensureKey);
          const hasMe = list.some((m) => m.uid === user.uid || m.id === user.uid);
          if (!hasMe) {
            void setDoc(doc(db, 'rooms', activeRoomId, 'members', user.uid), {
              uid: user.uid,
              displayName: (user.displayName || 'Partenaire').slice(0, 120) || 'Partenaire',
              role: roomOwnerIdRef.current === user.uid ? 'owner' : 'partner',
              joinedAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            }).catch(() => {});
          }
        }
      },
      handleRoomAccessLost
    );

    const unsubModules = onSnapshot(
      query(collection(db, 'rooms', activeRoomId, 'modules'), orderBy('order', 'asc'), limit(100)),
      async (snap) => {
        if (
          snap.empty &&
          !snap.metadata.fromCache &&
          navigator.onLine &&
          !seededRoomsRef.current.has(activeRoomId)
        ) {
          seededRoomsRef.current.add(activeRoomId);
          try {
            const batch = writeBatch(db);
            for (const mod of DEFAULT_IPS1_MODULES) {
              batch.set(doc(db, 'rooms', activeRoomId, 'modules', mod.id), {
                name: mod.name,
                color: mod.color,
                order: mod.order,
                createdBy: user.uid,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            }
            await batch.commit();
          } catch (seedErr) {
            console.warn('Default module seeding skipped/retried:', seedErr);
          }
          return;
        }
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<ModuleItem, 'id'>),
        }));
        if (list.length > 0 || !snap.metadata.fromCache) {
          setModules(list);
          saveCachedRoomData(activeRoomId, { modules: list });
        }
      },
      handleRoomAccessLost
    );

    const unsubLessons = onSnapshot(
      query(collection(db, 'rooms', activeRoomId, 'lessons'), orderBy('createdAt', 'desc'), limit(150)),
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<LessonDocument, 'id'>),
        }));
        if (list.length > 0 || !snap.metadata.fromCache) {
          setLessons(list);
          saveCachedRoomData(activeRoomId, { lessons: list });
        }
      },
      handleRoomAccessLost
    );

    const unsubQcms = onSnapshot(
      query(collection(db, 'rooms', activeRoomId, 'qcms'), orderBy('createdAt', 'desc'), limit(200)),
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<QcmDocument, 'id'>),
        }));
        if (list.length > 0 || !snap.metadata.fromCache) {
          applyQcmLifecycle(list, !snap.metadata.fromCache, false);
        }
      },
      handleRoomAccessLost
    );

    const unsubZipLessons = onSnapshot(
      query(
        collection(db, 'rooms', activeRoomId, 'zipLessons'),
        orderBy('updatedAt', 'desc'),
        limit(100)
      ),
      async (snap) => {
        if (initialZipLoadPromiseRef.current) {
          await initialZipLoadPromiseRef.current;
          initialZipLoadPromiseRef.current = null;
        }
        if (activeRoomIdRef.current !== activeRoomId) return;

        const allLocal = zipLessonsRef.current;
        const roomLocalMap = new Map<string, StoredZipLesson>();
        for (const item of allLocal) {
          if (item.roomId === activeRoomId) {
            roomLocalMap.set(item.id, item);
          }
        }

        const remoteIds = new Set<string>();
        const nextSyncedForRoom: StoredZipLesson[] = [];

        for (const docSnap of snap.docs) {
          const data = docSnap.data() as FirestoreZipLessonDoc;
          const zipId = data.zipId || docSnap.id;
          remoteIds.add(zipId);
          const localExisting = roomLocalMap.get(zipId) || null;

          if (localExisting?.syncPending) {
            nextSyncedForRoom.push(localExisting);
            continue;
          }

          const partial = zipDocToPartialLesson(docSnap.id, data, localExisting);
          nextSyncedForRoom.push(partial);

          if (!partial.isDownloadingPdf && localExisting) {
            const metaChanged =
              localExisting.moduleId !== partial.moduleId ||
              localExisting.titre !== partial.titre ||
              localExisting.matiere !== partial.matiere ||
              localExisting.questions.length !== partial.questions.length ||
              localExisting.updatedAt !== partial.updatedAt;
            if (metaChanged) {
              void saveZipLesson(partial);
            }
          } else {
            enqueueZipPdfHydration(activeRoomId, partial);
          }
        }

        for (const localItem of roomLocalMap.values()) {
          if (localItem.syncPending && !remoteIds.has(localItem.id)) {
            nextSyncedForRoom.push(localItem);
          }
        }

        if (!snap.metadata.fromCache) {
          for (const localItem of roomLocalMap.values()) {
            if (!localItem.syncPending && !remoteIds.has(localItem.id)) {
              void deleteZipLesson(localItem.id, activeRoomId);
              clearAllZipQcmState(user.uid, localItem.id);
            }
          }
        }

        if (activeRoomIdRef.current !== activeRoomId) return;

        setZipLessons((prev) => {
          const otherItems = prev.filter((z) => z.roomId !== activeRoomId);
          const merged = [...nextSyncedForRoom, ...otherItems];
          merged.sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
          return merged;
        });
      },
      handleRoomAccessLost
    );

    const flushPendingZipUploads = async () => {
      if (!navigator.onLine || !user.emailVerified || flushingZipUploadsRef.current) return;
      flushingZipUploadsRef.current = true;
      try {
        const localAll = await getAllZipLessons();
        const pending = localAll.filter(
          (z) =>
            z.roomId === activeRoomId &&
            z.syncPending &&
            z.pdfData instanceof ArrayBuffer &&
            z.pdfData.byteLength >= 16
        );
        for (const item of pending) {
          try {
            const synced = await uploadZipLessonToRoom(activeRoomId, user, item);
            if (!synced.syncPending) {
              await saveZipLesson(synced);
              if (activeRoomIdRef.current === activeRoomId) {
                setZipLessons((prev) => [
                  synced,
                  ...prev.filter((z) => !isSameZipEntry(z, synced)),
                ]);
              }
            }
          } catch {
            // Keep pending in IndexedDB for next retry
          }
        }
      } finally {
        flushingZipUploadsRef.current = false;
      }
    };

    void flushPendingZipUploads();

    const sweepExpired = () => {
      applyQcmLifecycle(rawQcmsRef.current, false, true);
    };
    const expiryTimer = window.setInterval(sweepExpired, 60_000);
    const onVisibilitySweep = () => {
      if (document.visibilityState === 'visible') {
        sweepExpired();
        void flushPendingZipUploads();
      }
    };
    const onOnlineSync = () => {
      void flushPendingZipUploads();
    };
    document.addEventListener('visibilitychange', onVisibilitySweep);
    window.addEventListener('online', onOnlineSync);

    return () => {
      window.clearInterval(expiryTimer);
      document.removeEventListener('visibilitychange', onVisibilitySweep);
      window.removeEventListener('online', onOnlineSync);
      unsubRoom();
      unsubMembers();
      unsubModules();
      unsubLessons();
      unsubQcms();
      unsubZipLessons();
    };
  }, [user, activeRoomId]);

  useEffect(() => {
    if (!confirmDeleteLessonId) return;
    const t = window.setTimeout(() => setConfirmDeleteLessonId(''), 3000);
    return () => window.clearTimeout(t);
  }, [confirmDeleteLessonId]);

  // Sync Android/mobile Back button cleanly across Gate ZIP reader, modals, and room navigation
  useEffect(() => {
    const scopeKey = user && activeRoomId && room ? room.id : 'gate';

    if (historyInitRoomRef.current !== scopeKey) {
      historyInitRoomRef.current = scopeKey;
      window.history.replaceState({ mcRoot: true }, '');
      window.history.pushState({ mcGuard: true }, '');
    }

    const handlePopState = (event: PopStateEvent) => {
      const state = event.state as { mcRoot?: boolean; mcGuard?: boolean } | null;

      if (exitTimerRef.current) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      setShowExitHint(false);

      if (state?.mcRoot) {
        const cur = navStateRef.current;

        if (cur.hasZipOverlay) {
          setZipImportError(null);
          setPendingZipImport(null);
          setPendingBatchZipImport(null);
          setBatchZipWarnings([]);
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        if (scopeKey === 'gate') {
          if (cur.selectedZipLessonId) {
            setSelectedZipLessonId('');
            window.history.pushState({ mcGuard: true }, '');
          }
          return;
        }

        if (cur.activeTab === 'modules' && cur.selectedModuleId && cur.selectedZipLessonId) {
          setSelectedZipLessonId('');
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        if (cur.activeTab === 'modules' && cur.selectedModuleId && cur.selectedLessonId) {
          setSelectedLessonId('');
          setLessonViewMode('cahier');
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        if (cur.activeTab === 'qcm' && qcmBackHandlerRef.current?.()) {
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        if (cur.activeTab !== 'modules' || cur.selectedModuleId) {
          setActiveTab('modules');
          setSelectedModuleId('');
          setSelectedLessonId('');
          setLessonViewMode('cahier');
          window.history.pushState({ mcGuard: true }, '');
          return;
        }

        // At normal home screen: warn once, exit if Back is pressed again within 2.5s
        setShowExitHint(true);
        exitTimerRef.current = window.setTimeout(() => {
          setShowExitHint(false);
          window.history.pushState({ mcGuard: true }, '');
        }, 2500);
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (exitTimerRef.current) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [user, activeRoomId, room?.id]);

  // Restore unfinished QCM directly if the user closed/reloaded while answering it
  useEffect(() => {
    if (!user || !activeRoomId || !room) return;
    if (restoredQcmRoomRef.current === activeRoomId) return;
    if (lessons.length === 0 && qcms.length === 0) return;

    const saved = getActiveQcmResume(activeRoomId, user.uid);
    if (!saved) {
      restoredQcmRoomRef.current = activeRoomId;
      return;
    }

    const targetQcm = qcms.find((q) => q.id === saved.qcmId);
    const directLesson = lessons.find((l) => l.id === saved.lessonId);
    const targetLesson =
      directLesson ||
      (targetQcm && isModuleWideQcm(targetQcm)
        ? lessons.find(
            (l) =>
              resolveLessonModuleId(l, modules) ===
              resolveQcmModuleId(targetQcm, lessons, modules)
          )
        : undefined);

    if (targetQcm && targetLesson) {
      restoredQcmRoomRef.current = activeRoomId;
      if (saved.wasOnQcmTab && saved.answeredCount > 0) {
        setSelectedModuleId(resolveLessonModuleId(targetLesson, modules));
        setSelectedLessonId(targetLesson.id);
        setPreferredQcmId(targetQcm.id);
        setQcmEntryView('quiz');
        setQcmEntryTrigger((n) => n + 1);
        setActiveTab('qcm');
      }
    }
  }, [user, activeRoomId, room?.id, lessons, qcms, modules]);

  // Persist whether the user is currently on the QCM tab (only after initial room check)
  useEffect(() => {
    if (!user || !activeRoomId) return;
    if (restoredQcmRoomRef.current !== activeRoomId) return;
    setActiveQcmTabState(activeRoomId, user.uid, activeTab === 'qcm');
  }, [user, activeRoomId, activeTab, resumeTick]);

  const handleAdminJumpToRoom = (
    targetRoomId: string,
    targetModuleId?: string,
    targetLessonId?: string
  ) => {
    restoredQcmRoomRef.current = '';
    setStandaloneAdmin(false);
    setActiveRoomId(targetRoomId);
    setSelectedModuleId(targetModuleId || '');
    setSelectedLessonId(targetLessonId || '');
    setPreferredQcmId('');
    setLessonViewMode('cahier');
    setActiveTab('modules');
  };

  function mNameMatches(subject: string | undefined, modName: string): boolean {
    return (subject || '').trim().toLowerCase() === modName.trim().toLowerCase();
  }

  const activeModule: ModuleItem | null =
    modules.find((m) => m.id === selectedModuleId) ||
    (selectedModuleId === '__other__'
      ? {
          id: '__other__',
          name: 'Autres cours',
          color: 'slate',
          order: 9999,
          createdBy: user?.uid || 'local',
        }
      : null);

  const visibleZipLessons = useMemo(
    () => (room ? zipLessons.filter((z) => z.roomId === room.id || !z.roomId) : zipLessons),
    [zipLessons, room?.id]
  );

  const moduleZipLessons = useMemo(
    () =>
      activeModule
        ? visibleZipLessons.filter((z) => resolveZipLessonModuleId(z, modules) === activeModule.id)
        : [],
    [activeModule, visibleZipLessons, modules]
  );

  const { sortedModuleResult, orderedModuleCourses, moduleLessons } = useMemo(() => {
    const rawModuleLessons = activeModule
      ? activeModule.id === '__other__'
        ? lessons.filter(
            (l) =>
              !(l.moduleId && modules.some((m) => m.id === l.moduleId)) &&
              !modules.some(
                (m) => m.name.trim().toLowerCase() === (l.subject || '').trim().toLowerCase()
              )
          )
        : lessons.filter(
            (l) =>
              l.moduleId === activeModule.id ||
              (!l.moduleId && mNameMatches(l.subject, activeModule.name))
          )
      : lessons;

    const mixedEntries: {
      proxyId: string;
      kind: 'lesson' | 'zip';
      lesson?: LessonDocument;
      zip?: StoredZipLesson;
      sortItem: LessonDocument;
    }[] = [
      ...rawModuleLessons.map((l) => ({
        proxyId: `lesson:${l.id}`,
        kind: 'lesson' as const,
        lesson: l,
        sortItem: { ...l, id: `lesson:${l.id}` },
      })),
      ...moduleZipLessons.map((z) => ({
        proxyId: `zip:${z.id}`,
        kind: 'zip' as const,
        zip: z,
        sortItem: zipToSortLessonProxy({ ...z, id: `zip:${z.id}` }),
      })),
    ];

    const sorted = activeModule
      ? sortLessonsByMode(
          mixedEntries.map((m) => m.sortItem),
          lessonSortMode
        )
      : {
          lessons: mixedEntries.map((m) => m.sortItem),
          detectedSequenceCount: 0,
          detectedPedagogicalCount: 0,
        };

    const mixedByProxyId = new Map(mixedEntries.map((m) => [m.proxyId, m]));
    const ordered = sorted.lessons
      .map((item) => mixedByProxyId.get(item.id))
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));

    const modLessons = ordered
      .map((c) => c.lesson)
      .filter((l): l is LessonDocument => Boolean(l));

    return {
      sortedModuleResult: sorted,
      orderedModuleCourses: ordered,
      moduleLessons: modLessons,
    };
  }, [activeModule, lessons, modules, moduleZipLessons, lessonSortMode]);

  const activeQcmResume: ActiveQcmResumeInfo | null = useMemo(() => {
    void resumeTick;
    if (!room?.id || !user?.uid) return null;
    const saved = getActiveQcmResume(room.id, user.uid);
    if (!saved || saved.answeredCount <= 0) return null;
    const targetQcm = qcms.find((q) => q.id === saved.qcmId) || null;
    if (!targetQcm) return null;
    const lessonExists = lessons.some((l) => l.id === saved.lessonId);
    const moduleFallbackExists =
      isModuleWideQcm(targetQcm) &&
      lessons.some(
        (l) =>
          resolveLessonModuleId(l, modules) ===
          resolveQcmModuleId(targetQcm, lessons, modules)
      );
    return lessonExists || moduleFallbackExists ? saved : null;
  }, [resumeTick, room?.id, user?.uid, qcms, lessons, modules]);

  // Maintenance gate for non-admin accounts (super admin always retains full access)
  if (user && appSettings.maintenanceMode && !isAdmin) {
    return (
      <div className="min-h-screen bg-[#f8f6f2] dark:bg-[#090c12] flex flex-col items-center justify-center px-4 py-12 text-slate-900 dark:text-slate-100">
        <div className="max-w-md w-full bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-8 text-center space-y-5">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800/60 flex items-center justify-center text-amber-600 dark:text-amber-400">
            <Wrench className="w-5 h-5" />
          </div>
          <div className="space-y-2">
            <h1 className="text-xl font-bold font-display">Maintenance en cours</h1>
            <p dir="auto" className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              {appSettings.maintenanceMessage || DEFAULT_APP_SETTINGS.maintenanceMessage}
            </p>
          </div>
          <div className="pt-2 flex items-center justify-center gap-2">
            <ThemeToggle
              mode={themeMode}
              isDark={isDark}
              onChangeMode={handleSetThemeMode}
              variant="compact"
            />
            <button
              type="button"
              onClick={() => void signOut(auth)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 dark:hover:bg-stone-100 active:scale-[0.97] rounded-xl transition-all cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" strokeWidth={1.85} />
              <span>Se déconnecter</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Standalone Admin shell when super admin opens Admin from room picker screen
  if (user && isAdmin && standaloneAdmin && (!activeRoomId || !room)) {
    return (
      <div className="min-h-screen bg-[#f8f6f2] dark:bg-[#090c12] text-slate-900 dark:text-slate-100 pb-12">
        <header className="bg-[#f8f6f2]/95 dark:bg-[#090c12]/95 backdrop-blur-sm border-b border-stone-200/80 dark:border-white/[0.08] sticky top-0 z-20">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-2.5 text-lg font-bold tracking-tight font-display whitespace-nowrap shrink-0">
              <img
                src={appLogo}
                alt="Mon Cahier"
                referrerPolicy="no-referrer"
                className="w-7 h-7 rounded-lg object-cover ring-1 ring-black/10 dark:ring-white/15 shrink-0"
              />
              <span>Mon Cahier</span>
              <span className="text-[11px] font-bold tracking-wide text-rose-700 dark:text-rose-400">v1.9</span>
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleManualAppRefresh}
                disabled={refreshingApp}
                title={swUpdateAvailable ? 'Mise à jour prête — actualiser' : 'Actualiser et vérifier les mises à jour'}
                aria-label="Actualiser et vérifier les mises à jour"
                className="group relative inline-flex items-center justify-center w-[38px] h-[38px] rounded-xl bg-white dark:bg-[#121722] hover:bg-stone-50 dark:hover:bg-white/[0.08] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-stone-200/90 dark:border-white/[0.1] shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all duration-200 active:scale-95 cursor-pointer shrink-0 disabled:opacity-70"
              >
                <RefreshCw
                  className={`w-4 h-4 transition-transform duration-300 ${
                    refreshingApp ? 'animate-spin text-rose-700 dark:text-rose-400' : 'group-hover:rotate-45'
                  }`}
                  strokeWidth={1.85}
                />
                {swUpdateAvailable && !refreshingApp && (
                  <span className="absolute top-1.5 right-1.5 flex h-2 w-2">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-500 opacity-80" />
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-rose-600 ring-2 ring-white dark:ring-[#121722]" />
                  </span>
                )}
              </button>
              <ThemeToggle
                mode={themeMode}
                isDark={isDark}
                onChangeMode={handleSetThemeMode}
                variant="compact"
              />
              <button
                type="button"
                onClick={() => setStandaloneAdmin(false)}
                className="group min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.06] active:scale-[0.97] rounded-xl transition-all cursor-pointer"
              >
                <ArrowLeft
                  className="w-3.5 h-3.5 transition-transform duration-200 group-hover:-translate-x-0.5"
                  strokeWidth={1.85}
                />
                <span>Salons</span>
              </button>
            </div>
          </div>
        </header>
        <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
          <Suspense fallback={<ViewLoadingFallback />}>
            <AdminPanel
              user={user}
              currentRoomId=""
              appSettings={appSettings}
              onJumpToRoom={handleAdminJumpToRoom}
            />
          </Suspense>
        </main>
      </div>
    );
  }

  const hasZipModalState = Boolean(
    zipImporting ||
      zipSyncing ||
      zipImportError ||
      pendingZipImport ||
      pendingBatchZipImport
  );

  const zipOverlays = (
    <>
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        multiple
        className="hidden"
        onChange={handleZipFileChange}
      />
      {hasZipModalState && (
        <Suspense fallback={null}>
          <ZipImportStatusModal
            importing={zipImporting}
            syncing={zipSyncing}
            syncProgress={zipSyncProgress}
            inRoom={Boolean(user && room)}
            error={zipImportError}
            pendingLesson={pendingZipImport?.lesson || null}
            pendingBatch={pendingBatchZipImport}
            batchWarnings={batchZipWarnings}
            modules={modules}
            suggestedModuleId={pendingZipImport?.suggestedModuleId || ''}
            isMoveOnly={Boolean(pendingZipImport?.isMoveOnly)}
            onConfirmSave={(targetModId, newModName) => {
              void handleConfirmZipModuleSave(targetModId, newModName);
            }}
            onConfirmBatchSave={(assignments) => {
              void handleConfirmBatchZipSave(assignments);
            }}
            onRetryPick={() => {
              setZipImportError(null);
              handleTriggerZipImport();
            }}
            onClose={() => {
              setZipImportError(null);
              setPendingZipImport(null);
              setPendingBatchZipImport(null);
              setBatchZipWarnings([]);
            }}
          />
        </Suspense>
      )}
    </>
  );

  if (!user || !activeRoomId || !room) {
    const gateOpenedZip = selectedZipLessonId
      ? zipLessons.find((z) => z.id === selectedZipLessonId) || null
      : null;

    if (gateOpenedZip) {
      return (
        <div className="min-h-dvh w-full max-w-full overflow-x-clip text-slate-900 dark:text-slate-100 pb-12">
          {zipOverlays}
          <header className="no-print bg-[#f7f6f3]/95 dark:bg-[#090c12]/95 backdrop-blur-sm border-b border-stone-200/80 dark:border-white/[0.07] sticky top-0 z-20">
            <div className="max-w-5xl mx-auto px-3.5 sm:px-6 h-14 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setSelectedZipLessonId('')}
                className="group inline-flex items-center gap-2.5 text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 font-display whitespace-nowrap shrink-0 cursor-pointer"
              >
                <img
                  src={appLogo}
                  alt=""
                  aria-hidden="true"
                  referrerPolicy="no-referrer"
                  className="w-7 h-7 rounded-lg object-cover ring-1 ring-black/10 dark:ring-white/15 shrink-0"
                />
                <span>Mon Cahier</span>
                <span className="text-[11px] font-bold tracking-wide text-rose-700 dark:text-rose-400">v1.9</span>
              </button>
              <div className="shrink-0 flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleManualAppRefresh}
                  disabled={refreshingApp}
                  title={swUpdateAvailable ? 'Mise à jour prête — actualiser' : 'Actualiser et vérifier les mises à jour'}
                  aria-label="Actualiser et vérifier les mises à jour"
                  className="group relative inline-flex items-center justify-center w-[38px] h-[38px] rounded-xl bg-white dark:bg-[#121722] hover:bg-stone-50 dark:hover:bg-white/[0.08] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-stone-200/90 dark:border-white/[0.1] shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all duration-200 active:scale-95 cursor-pointer shrink-0 disabled:opacity-70"
                >
                  <RefreshCw
                    className={`w-4 h-4 transition-transform duration-300 ${
                      refreshingApp ? 'animate-spin text-rose-700 dark:text-rose-400' : 'group-hover:rotate-45'
                    }`}
                    strokeWidth={1.85}
                  />
                  {swUpdateAvailable && !refreshingApp && (
                    <span className="absolute top-1.5 right-1.5 flex h-2 w-2">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-500 opacity-80" />
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-rose-600 ring-2 ring-white dark:ring-[#121722]" />
                    </span>
                  )}
                </button>
                <ThemeToggle
                  mode={themeMode}
                  isDark={isDark}
                  onChangeMode={handleSetThemeMode}
                  variant="icon"
                />
              </div>
            </div>
          </header>
          <main className="w-full max-w-5xl min-w-0 mx-auto px-3.5 sm:px-6 py-5 sm:py-8">
            <Suspense fallback={<ViewLoadingFallback />}>
              <ZipLessonViewer
                lesson={gateOpenedZip}
                initialMode={selectedZipMode}
                backLabel="Accueil"
                userId={user?.uid || ''}
                themeMode={themeMode}
                isDark={isDark}
                onChangeThemeMode={handleSetThemeMode}
                onBack={() => setSelectedZipLessonId('')}
              />
            </Suspense>
          </main>
        </div>
      );
    }

    return (
      <>
        {zipOverlays}
        <AuthAndRoomGate
          user={user}
          authLoading={authLoading}
          existingRooms={existingRooms}
          initialRoomCode={initialUrlRoom}
          themeMode={themeMode}
          isDark={isDark}
          onChangeThemeMode={handleSetThemeMode}
          allowNewRooms={isAdmin || appSettings.allowNewRooms}
          onOpenAdmin={isAdmin ? () => setStandaloneAdmin(true) : undefined}
          zipLessons={zipLessons}
          onImportZip={handleTriggerZipImport}
          onOpenZipLesson={(zipId, mode = 'lesson') => {
            setSelectedZipLessonId(zipId);
            setSelectedZipMode(mode);
            if (!window.history.state?.mcGuard) {
              window.history.pushState({ mcGuard: true }, '');
            }
          }}
          onDeleteZipLesson={(zipId) => void handleDeleteZipLessonDirect(zipId)}
          onSelectRoom={(id) => {
            restoredQcmRoomRef.current = '';
            setStandaloneAdmin(false);
            setActiveRoomId(id);
            setSelectedModuleId('');
            setSelectedLessonId('');
            setSelectedZipLessonId('');
            setPreferredQcmId('');
            setPreferredZipId('');
            setLessonViewMode('cahier');
            setActiveTab('modules');
          }}
        />
      </>
    );
  }

  const openedLesson =
    activeModule && selectedLessonId
      ? moduleLessons.find((l) => l.id === selectedLessonId) ||
        lessons.find((l) => l.id === selectedLessonId) ||
        null
      : null;

  const activeLesson =
    moduleLessons.find((l) => l.id === selectedLessonId) ||
    lessons.find((l) => l.id === selectedLessonId) ||
    moduleLessons[0] ||
    null;

  const openedZipLesson =
    activeModule && selectedZipLessonId
      ? moduleZipLessons.find((z) => z.id === selectedZipLessonId) ||
        visibleZipLessons.find((z) => z.id === selectedZipLessonId) ||
        null
      : null;

  const ensureHistoryGuard = () => {
    if (exitTimerRef.current) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    setShowExitHint(false);
    if (!window.history.state?.mcGuard) {
      window.history.pushState({ mcGuard: true }, '');
    }
  };

  const handleSelectModule = (moduleId: string) => {
    setConfirmDeleteZipId('');
    setSelectedModuleId(moduleId);
    setSelectedLessonId('');
    setSelectedZipLessonId('');
    setLessonViewMode('cahier');
    setActiveTab('modules');
    ensureHistoryGuard();
  };

  const handleOpenZipLesson = (
    moduleId: string,
    zipId: string,
    mode: 'lesson' | 'schemas' | 'quiz' = 'lesson'
  ) => {
    setSelectedModuleId(moduleId);
    setSelectedLessonId('');
    setSelectedZipLessonId(zipId);
    setSelectedZipMode(mode);
    setActiveTab('modules');
    ensureHistoryGuard();
  };

  const handleResumeLesson = (moduleId: string, lessonId: string, sectionHint?: string) => {
    setSelectedModuleId(moduleId);
    setSelectedLessonId(lessonId);
    setSelectedZipLessonId('');
    setLessonViewMode('cahier');
    setActiveTab('modules');
    if (sectionHint && sectionHint.trim()) {
      setCahierFocusHint(sectionHint.trim());
      setCahierFocusTrigger((t) => t + 1);
    } else {
      setCahierFocusHint('');
    }
    ensureHistoryGuard();
  };

  const handleOpenQcmForLesson = (moduleId: string, lessonId: string) => {
    setSelectedModuleId(moduleId);
    setSelectedLessonId(lessonId);
    setPreferredQcmId('');
    setPreferredZipId('');
    setQcmEntryView('quiz');
    setQcmEntryTrigger((n) => n + 1);
    setLessonViewMode('cahier');
    setActiveTab('qcm');
    restoredQcmRoomRef.current = room.id;
    setActiveQcmTabState(room.id, user.uid, true);
    ensureHistoryGuard();
  };

  const handleOpenQcmForZip = (moduleId: string, zipId: string) => {
    setSelectedModuleId(moduleId);
    setPreferredQcmId('');
    setPreferredZipId(zipId);
    setQcmEntryView('quiz');
    setQcmEntryTrigger((n) => n + 1);
    setLessonViewMode('cahier');
    setActiveTab('qcm');
    restoredQcmRoomRef.current = room.id;
    setActiveQcmTabState(room.id, user.uid, true);
    ensureHistoryGuard();
  };

  const handleOpenQcmForActiveLesson = () => {
    if (!activeLesson) {
      handleSwitchTab('qcm');
      return;
    }
    const modId = activeModule?.id || resolveLessonModuleId(activeLesson, modules);
    handleOpenQcmForLesson(modId, activeLesson.id);
  };

  const handleOpenModuleQcm = (modId: string) => {
    const modFirstLesson =
      lessons.find((l) => resolveLessonModuleId(l, modules) === modId) || null;
    setSelectedModuleId(modId);
    if (modFirstLesson) {
      setSelectedLessonId(modFirstLesson.id);
    }
    setPreferredQcmId('');
    setPreferredZipId('');
    setQcmEntryView('module');
    setQcmEntryTrigger((n) => n + 1);
    setLessonViewMode('cahier');
    setActiveTab('qcm');
    restoredQcmRoomRef.current = room.id;
    setActiveQcmTabState(room.id, user.uid, true);
    ensureHistoryGuard();
  };

  const handleResumeInProgressQcm = (info: ActiveQcmResumeInfo) => {
    const qcmObj = qcms.find((q) => q.id === info.qcmId);
    const directLesson = lessons.find((l) => l.id === info.lessonId);
    const targetModId = qcmObj
      ? resolveQcmModuleId(qcmObj, lessons, modules)
      : directLesson
      ? resolveLessonModuleId(directLesson, modules)
      : '';
    const lesson =
      directLesson ||
      lessons.find((l) => resolveLessonModuleId(l, modules) === targetModId) ||
      null;
    setSelectedModuleId(targetModId || (lesson ? '__other__' : ''));
    setSelectedLessonId(lesson?.id || info.lessonId);
    setPreferredQcmId(info.qcmId);
    setPreferredZipId('');
    setQcmEntryView('quiz');
    setQcmEntryTrigger((n) => n + 1);
    setLessonViewMode('cahier');
    setActiveTab('qcm');
    restoredQcmRoomRef.current = room.id;
    setActiveQcmTabState(room.id, user.uid, true);
    ensureHistoryGuard();
  };

  const handleSelectLesson = (lessonId: string, viewMode: LessonViewMode = 'cahier') => {
    setSelectedZipLessonId('');
    setSelectedLessonId(lessonId);
    setLessonViewMode(viewMode);
    ensureHistoryGuard();
  };

  const handleSwitchLessonViewMode = (mode: LessonViewMode) => {
    if (mode === lessonViewMode) return;
    setLessonViewMode(mode);
  };

  const handleSaveMindMap = async (lesson: LessonDocument, mindMap: MindMapData) => {
    const path = `rooms/${room.id}/lessons/${lesson.id}`;
    const updatedCahierData = {
      ...lesson.cahierData,
      mindMap,
    };

    if (getUtf8ByteLength(updatedCahierData) > MAX_FIRESTORE_CAHIER_BYTES) {
      throw new Error(
        'حجم هاد الدرس كبير بزاف (قريب من 1 MB). مسح 1 أو 2 صور من الدفتر أولاً عاد احفظ الخريطة الذهنية.'
      );
    }

    // Optimistic local state + offline cache immediately
    setLessons((prev) => {
      const next = prev.map((l) =>
        l.id === lesson.id ? { ...l, cahierData: updatedCahierData } : l
      );
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });

    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', room.id, 'lessons', lesson.id), {
          cahierData: updatedCahierData,
          updatedAt: serverTimestamp(),
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
      throw err;
    }
  };

  const handleSavePodcast = async (lesson: LessonDocument, podcast: PodcastData) => {
    const path = `rooms/${room.id}/lessons/${lesson.id}`;
    const updatedCahierData = {
      ...lesson.cahierData,
      podcast,
    };

    if (getUtf8ByteLength(updatedCahierData) > MAX_FIRESTORE_CAHIER_BYTES) {
      throw new Error(
        'حجم هاد الدرس كبير بزاف (قريب من 1 MB). مسح 1 أو 2 صور من الدفتر أولاً عاد احفظ البودكاست.'
      );
    }

    setLessons((prev) => {
      const next = prev.map((l) =>
        l.id === lesson.id ? { ...l, cahierData: updatedCahierData } : l
      );
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });

    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', room.id, 'lessons', lesson.id), {
          cahierData: updatedCahierData,
          updatedAt: serverTimestamp(),
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
      throw err;
    }
  };

  const handleUpdateCahierData = async (lesson: LessonDocument, updatedCahierData: CahierData) => {
    const path = `rooms/${room.id}/lessons/${lesson.id}`;
    if (getUtf8ByteLength(updatedCahierData) > MAX_FIRESTORE_CAHIER_BYTES) {
      throw new Error(
        'الدرس عامر بزاف بالصور دابا (حد 1 MB). مسح شي صورة غير مهمة قبل ما تزيد أخرى.'
      );
    }

    setLessons((prev) => {
      const next = prev.map((l) =>
        l.id === lesson.id ? { ...l, cahierData: updatedCahierData } : l
      );
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });

    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', room.id, 'lessons', lesson.id), {
          cahierData: updatedCahierData,
          updatedAt: serverTimestamp(),
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
      throw err;
    }
  };

  const handleDeleteQcm = async (qcmId: string) => {
    const path = `rooms/${room.id}/qcms/${qcmId}`;
    purgeLocalQcmArtifacts(room.id, user.uid, qcmId);
    setQcms((prev) => {
      const next = prev.filter((q) => q.id !== qcmId);
      rawQcmsRef.current = next;
      saveCachedRoomData(room.id, { qcms: next });
      return next;
    });
    setResumeTick((t) => t + 1);

    try {
      await deleteDoc(
        doc(db, 'rooms', room.id, 'qcms', qcmId, 'attempts', user.uid)
      ).catch(() => {});
      await commitOfflineSafe(deleteDoc(doc(db, 'rooms', room.id, 'qcms', qcmId)));
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, path);
    }
  };

  const handleDeleteLesson = async (lessonId: string) => {
    if (confirmDeleteLessonId !== lessonId) {
      setConfirmDeleteLessonId(lessonId);
      return;
    }
    setConfirmDeleteLessonId('');
    const path = `rooms/${room.id}/lessons/${lessonId}`;
    const targetLesson = lessons.find((l) => l.id === lessonId);
    const targetModId = resolveLessonModuleId(targetLesson, modules);
    const remainingInModule = lessons.filter(
      (l) => l.id !== lessonId && resolveLessonModuleId(l, modules) === targetModId
    );
    const linkedQcms = qcms.filter((q) => {
      if (isModuleWideQcm(q)) {
        return (
          remainingInModule.length === 0 &&
          resolveQcmModuleId(q, lessons, modules) === targetModId
        );
      }
      return q.lessonId === lessonId;
    });
    const deleteQcmIds = new Set(linkedQcms.map((q) => q.id));

    setLessons((prev) => {
      const next = prev.filter((l) => l.id !== lessonId);
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });
    if (linkedQcms.length > 0) {
      setQcms((prev) => {
        const next = prev.filter((q) => !deleteQcmIds.has(q.id));
        rawQcmsRef.current = next;
        saveCachedRoomData(room.id, { qcms: next });
        return next;
      });
    }

    try {
      await commitOfflineSafe(deleteDoc(doc(db, 'rooms', room.id, 'lessons', lessonId)));
      if (selectedLessonId === lessonId) {
        setSelectedLessonId('');
      }
      // Clean up orphaned QCMs, local quiz drafts/timers, and cached local podcast WAV audio for this lesson
      await Promise.allSettled([
        deletePodcastAudio(room.id, lessonId),
        ...linkedQcms.map(async (q) => {
          purgeLocalQcmArtifacts(room.id, user.uid, q.id);
          await deleteDoc(
            doc(db, 'rooms', room.id, 'qcms', q.id, 'attempts', user.uid)
          ).catch(() => {});
          await commitOfflineSafe(deleteDoc(doc(db, 'rooms', room.id, 'qcms', q.id)));
        }),
      ]);
      if (linkedQcms.length > 0) {
        setResumeTick((t) => t + 1);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, path);
    }
  };

  const handleRenameLesson = async (lesson: LessonDocument) => {
    const trimmed = editingLessonTitle.trim().slice(0, 200);
    if (!trimmed) return;
    setEditingLessonId('');
    if (trimmed === lesson.title) return;

    const path = `rooms/${room.id}/lessons/${lesson.id}`;
    const updatedCahierData = {
      ...lesson.cahierData,
      lessonTitle: trimmed,
    };

    setLessons((prev) => {
      const next = prev.map((l) =>
        l.id === lesson.id ? { ...l, title: trimmed, cahierData: updatedCahierData } : l
      );
      saveCachedRoomData(room.id, { lessons: next });
      return next;
    });

    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'rooms', room.id, 'lessons', lesson.id), {
          title: trimmed,
          cahierData: updatedCahierData,
          updatedAt: serverTimestamp(),
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  };

  const handleOpenPolycop = (moduleId: string = 'all') => {
    setPolycopModuleId(moduleId);
    setLessonViewMode('cahier');
    setActiveTab('polycop');
    ensureHistoryGuard();
  };

  const handleSwitchTab = (tabId: ActiveTab) => {
    if (tabId === 'admin' && !isAdmin) return;
    setConfirmDeleteZipId('');
    restoredQcmRoomRef.current = room.id;
    if (tabId === 'modules') {
      setSelectedModuleId('');
      setSelectedLessonId('');
      setSelectedZipLessonId('');
    }
    if (tabId === 'polycop') {
      setPolycopModuleId('all');
    }
    if (tabId === 'qcm') {
      setPreferredQcmId('');
      setPreferredZipId('');
      setQcmEntryView('modules');
      setQcmEntryTrigger((n) => n + 1);
    }
    setActiveQcmTabState(room.id, user.uid, tabId === 'qcm');
    setLessonViewMode('cahier');
    setActiveTab(tabId);
    ensureHistoryGuard();
  };

  const handleBackToModules = () => {
    setConfirmDeleteZipId('');
    setSelectedModuleId('');
    setSelectedLessonId('');
    setSelectedZipLessonId('');
    setLessonViewMode('cahier');
    setActiveTab('modules');
    ensureHistoryGuard();
  };

  const handleBackToModuleLessons = () => {
    setConfirmDeleteZipId('');
    setSelectedLessonId('');
    setSelectedZipLessonId('');
    setLessonViewMode('cahier');
    setActiveTab('modules');
    ensureHistoryGuard();
  };

  const navItems: { id: ActiveTab; label: string; icon: typeof LayoutGrid }[] = [
    { id: 'modules', label: 'Modules', icon: LayoutGrid },
    { id: 'qcm', label: 'QCM', icon: ListChecks },
    { id: 'polycop', label: 'Polycop', icon: BookCopy },
    { id: 'room', label: 'Salon', icon: Users },
    ...(isAdmin ? [{ id: 'admin' as ActiveTab, label: 'Admin', icon: Shield }] : []),
  ];

  const activeAnnouncement = appSettings.announcement.trim();
  const showAnnouncement = Boolean(
    activeAnnouncement && dismissedAnnouncement !== activeAnnouncement
  );

  return (
    <div className="min-h-dvh w-full max-w-full overflow-x-clip text-slate-900 dark:text-slate-100 pb-24 md:pb-12">
      {zipOverlays}
      {/* Three-Zone Top Bar Contract */}
      <header className="no-print bg-[#f7f6f3]/95 dark:bg-[#090c12]/95 backdrop-blur-sm border-b border-stone-200/80 dark:border-white/[0.07] sticky top-0 z-20">
        <div className="max-w-5xl mx-auto px-3.5 sm:px-6 h-14 flex items-center justify-between gap-2 sm:gap-3 md:gap-6">
          {/* Zone 1: Brand mark & wordmark */}
          <button
            type="button"
            onClick={handleBackToModules}
            className="group inline-flex items-center gap-2.5 text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 font-display whitespace-nowrap shrink-0 cursor-pointer"
          >
            <img
              src={appLogo}
              alt=""
              aria-hidden="true"
              referrerPolicy="no-referrer"
              className="w-7 h-7 rounded-lg object-cover ring-1 ring-black/10 dark:ring-white/15 shadow-xs transition-transform duration-200 ease-out group-hover:scale-105 shrink-0"
            />
            <span>Mon Cahier</span>
            <span className="px-1.5 py-0.5 rounded-md bg-rose-700/10 dark:bg-rose-400/15 text-[10.5px] font-bold tracking-wide text-rose-700 dark:text-rose-400">
              v1.9
            </span>
          </button>

          {/* Zone 2: Clean single-line navigation links ordered by daily study priority */}
          <nav
            aria-label="Navigation principale"
            className="hidden md:flex items-center gap-5 lg:gap-6 h-full text-[13.5px] font-medium text-slate-600 dark:text-slate-400"
          >
            {navItems.map(({ id, label, icon: Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleSwitchTab(id)}
                  aria-current={active ? 'page' : undefined}
                  className={`group relative h-full inline-flex items-center gap-1.5 px-0.5 transition-colors duration-200 whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'text-slate-950 dark:text-white font-semibold'
                      : 'hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 transition-all duration-200 ease-out ${
                      active
                        ? 'text-rose-700 dark:text-rose-400 scale-105'
                        : 'text-slate-400 dark:text-slate-500 group-hover:text-slate-700 dark:group-hover:text-slate-300 group-hover:-translate-y-px'
                    }`}
                    strokeWidth={active ? 2.15 : 1.7}
                  />
                  <span>{label}</span>
                  <span
                    aria-hidden="true"
                    className={`absolute bottom-0 left-0 right-0 h-[2px] rounded-t-full transition-all duration-200 ease-out ${
                      active
                        ? 'bg-rose-700 dark:bg-rose-400 opacity-100 scale-x-100'
                        : 'bg-slate-300 dark:bg-white/25 opacity-0 scale-x-50 group-hover:opacity-60 group-hover:scale-x-75'
                    }`}
                  />
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Refresh & Theme quick toggle */}
          <div className="shrink-0 flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleManualAppRefresh}
              disabled={refreshingApp}
              title={swUpdateAvailable ? 'Mise à jour prête — actualiser' : 'Actualiser et vérifier les mises à jour'}
              aria-label="Actualiser et vérifier les mises à jour"
              className="group relative inline-flex items-center justify-center w-[38px] h-[38px] rounded-xl bg-white dark:bg-[#121722] hover:bg-stone-50 dark:hover:bg-white/[0.08] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-stone-200/90 dark:border-white/[0.1] shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all duration-200 active:scale-95 cursor-pointer shrink-0 disabled:opacity-70"
            >
              <RefreshCw
                className={`w-4 h-4 transition-transform duration-300 ${
                  refreshingApp ? 'animate-spin text-rose-700 dark:text-rose-400' : 'group-hover:rotate-45'
                }`}
                strokeWidth={1.85}
              />
              {swUpdateAvailable && !refreshingApp && (
                <span className="absolute top-1.5 right-1.5 flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-500 opacity-80" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-rose-600 ring-2 ring-white dark:ring-[#121722]" />
                </span>
              )}
            </button>
            <ThemeToggle
              mode={themeMode}
              isDark={isDark}
              onChangeMode={handleSetThemeMode}
              variant="icon"
            />
          </div>
        </div>
      </header>

      {/* Subtle Global Announcement or Admin Maintenance Reminder */}
      {isAdmin && appSettings.maintenanceMode && (
        <div className="no-print bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200/80 dark:border-amber-800/50">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 py-2 flex items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-300">
            <div className="flex items-center gap-2 min-w-0">
              <Wrench className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                Mode maintenance actif — les autres comptes sont en pause.
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleSwitchTab('admin')}
              className="font-semibold underline underline-offset-2 shrink-0"
            >
              Gérer
            </button>
          </div>
        </div>
      )}

      {showAnnouncement && (
        <div className="no-print bg-rose-50/90 dark:bg-rose-950/30 border-b border-rose-200/70 dark:border-rose-900/50">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 py-2 flex items-center justify-between gap-3 text-xs text-rose-900 dark:text-rose-200">
            <div className="flex items-center gap-2 min-w-0">
              <Megaphone className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400 shrink-0" />
              <span dir="auto" className="truncate">
                {activeAnnouncement}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setDismissedAnnouncement(activeAnnouncement)}
              aria-label="Fermer l'annonce"
              className="p-1 text-rose-700/70 dark:text-rose-300/70 hover:text-rose-900 dark:hover:text-rose-100 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Single Focused Workspace Column */}
      <main className="w-full max-w-5xl min-w-0 mx-auto px-3.5 sm:px-6 py-5 sm:py-8 space-y-5 overflow-x-clip">
            {activeTab === 'modules' && (
              <>
                {!activeModule ? (
                  <ModulesDashboard
                    roomId={room.id}
                    user={user}
                    room={room}
                    members={members}
                    modules={modules}
                    lessons={lessons}
                    zipLessons={visibleZipLessons}
                    qcms={qcms}
                    themeMode={themeMode}
                    isDark={isDark}
                    onChangeThemeMode={handleSetThemeMode}
                    onOpenRoom={() => handleSwitchTab('room')}
                    onSelectModule={handleSelectModule}
                    onResumeLesson={handleResumeLesson}
                    onOpenQcmForLesson={handleOpenQcmForLesson}
                    onOpenQcmForZip={handleOpenQcmForZip}
                    onOpenZipLesson={handleOpenZipLesson}
                    onImportZip={handleTriggerZipImport}
                    inProgressQcm={activeQcmResume}
                    onResumeInProgressQcm={handleResumeInProgressQcm}
                  />
                ) : (
                  <div className="space-y-5">
                    {openedZipLesson ? (
                      <Suspense fallback={<ViewLoadingFallback />}>
                        <ZipLessonViewer
                          lesson={openedZipLesson}
                          initialMode={selectedZipMode}
                          backLabel={splitModuleTitle(activeModule.name).title}
                          roomId={activeRoomId}
                          user={user}
                          userId={user.uid}
                          userDisplayName={user.displayName || 'Moi'}
                          themeMode={themeMode}
                          isDark={isDark}
                          onChangeThemeMode={handleSetThemeMode}
                          onBack={() => setSelectedZipLessonId('')}
                          onOpenQcm={() => handleOpenQcmForZip(activeModule.id, openedZipLesson.id)}
                          onZipLessonUpdated={(updated) => {
                            setZipLessons((prev) => [
                              updated,
                              ...prev.filter((z) => !isSameZipEntry(z, updated)),
                            ]);
                          }}
                          onRetryDownloadPdf={() => {
                            if (openedZipLesson.roomId) {
                              const updated = { ...openedZipLesson, isDownloadingPdf: true };
                              setZipLessons((prev) =>
                                prev.map((z) => (isSameZipEntry(z, updated) ? updated : z))
                              );
                              void hydrateZipPdfFromRoom(openedZipLesson.roomId, updated);
                            }
                          }}
                        />
                      </Suspense>
                    ) : openedLesson ? (
                      <div className="space-y-4 animate-settle">
                        {/* Clean 1-line Lesson Header */}
                        <div className="no-print flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <button
                              type="button"
                              onClick={handleBackToModuleLessons}
                              className="group min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] active:scale-[0.97] rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all shrink-0 cursor-pointer"
                            >
                              <ArrowLeft
                                className="w-3.5 h-3.5 transition-transform duration-200 group-hover:-translate-x-0.5"
                                strokeWidth={1.85}
                              />
                              <span className="max-w-[125px] sm:max-w-[220px] truncate">
                                {splitModuleTitle(activeModule.name).title}
                              </span>
                            </button>
                            <h1 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 font-display truncate">
                              {openedLesson.title}
                            </h1>
                          </div>
                        </div>

                        {/* Unified 4-Mode Lesson Switcher: Cahier | Schéma | Podcast | QCM */}
                        <div className="no-print overflow-x-auto no-scrollbar pb-0.5">
                          <div
                            role="tablist"
                            aria-label="Modes d'étude du cours"
                            className="inline-flex items-center gap-1 p-1 bg-stone-200/70 dark:bg-white/[0.06] border border-stone-200/85 dark:border-white/[0.08] rounded-xl"
                          >
                            <button
                              type="button"
                              role="tab"
                              aria-selected={lessonViewMode === 'cahier'}
                              onClick={() => handleSwitchLessonViewMode('cahier')}
                              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all duration-200 active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer ${
                                lessonViewMode === 'cahier'
                                  ? 'bg-white dark:bg-[#1a2232] text-slate-950 dark:text-white shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                              }`}
                            >
                              <BookOpen
                                className={`w-3.5 h-3.5 ${
                                  lessonViewMode === 'cahier'
                                    ? 'text-rose-700 dark:text-rose-400 animate-icon-pop'
                                    : ''
                                }`}
                                strokeWidth={lessonViewMode === 'cahier' ? 2.1 : 1.75}
                              />
                              <span>Cahier</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={lessonViewMode === 'mindmap'}
                              onClick={() => handleSwitchLessonViewMode('mindmap')}
                              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all duration-200 active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer ${
                                lessonViewMode === 'mindmap'
                                  ? 'bg-white dark:bg-[#1a2232] text-slate-950 dark:text-white shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                              }`}
                            >
                              <GitBranch
                                className={`w-3.5 h-3.5 ${
                                  lessonViewMode === 'mindmap'
                                    ? 'text-rose-700 dark:text-rose-400 animate-icon-pop'
                                    : ''
                                }`}
                                strokeWidth={lessonViewMode === 'mindmap' ? 2.1 : 1.75}
                              />
                              <span>Schéma</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={lessonViewMode === 'podcast'}
                              onClick={() => handleSwitchLessonViewMode('podcast')}
                              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all duration-200 active:scale-[0.97] whitespace-nowrap shrink-0 cursor-pointer ${
                                lessonViewMode === 'podcast'
                                  ? 'bg-white dark:bg-[#1a2232] text-slate-950 dark:text-white shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                              }`}
                            >
                              <Headphones
                                className={`w-3.5 h-3.5 ${
                                  lessonViewMode === 'podcast'
                                    ? 'text-rose-700 dark:text-rose-400 animate-icon-pop'
                                    : ''
                                }`}
                                strokeWidth={lessonViewMode === 'podcast' ? 2.1 : 1.75}
                              />
                              <span>Podcast</span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={false}
                              onClick={handleOpenQcmForActiveLesson}
                              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg text-slate-600 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-400 active:scale-[0.97] transition-all duration-200 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <ListChecks className="w-3.5 h-3.5" strokeWidth={1.75} />
                              <span>QCM</span>
                            </button>
                          </div>
                        </div>

                        <Suspense fallback={<ViewLoadingFallback />}>
                          {lessonViewMode === 'cahier' ? (
                            <CahierNotebook
                              cahierData={openedLesson.cahierData}
                              sourceStats={openedLesson.sourceStats}
                              fileName={openedLesson.fileName}
                              customRules={room.customRules || DEFAULT_CAHIER_RULES}
                              focusSectionHint={cahierFocusHint}
                              focusTrigger={cahierFocusTrigger}
                              onUpdateCahierData={(updated) => handleUpdateCahierData(openedLesson, updated)}
                              onOpenMindMap={() => handleSwitchLessonViewMode('mindmap')}
                              onOpenPodcast={() => handleSwitchLessonViewMode('podcast')}
                              onOpenQcm={handleOpenQcmForActiveLesson}
                            />
                          ) : lessonViewMode === 'mindmap' ? (
                            <MindMapView
                              lesson={openedLesson}
                              onSaveMindMap={(mm) => handleSaveMindMap(openedLesson, mm)}
                              onBackToCahier={() => handleSwitchLessonViewMode('cahier')}
                              onOpenQcm={handleOpenQcmForActiveLesson}
                            />
                          ) : (
                            <PodcastView
                              roomId={room.id}
                              lesson={openedLesson}
                              onSavePodcast={(pod) => handleSavePodcast(openedLesson, pod)}
                              onBackToCahier={() => handleSwitchLessonViewMode('cahier')}
                              onOpenQcm={handleOpenQcmForActiveLesson}
                            />
                          )}
                        </Suspense>
                      </div>
                    ) : (
                      <>
                        {/* Atmospheric Cover Banner Matching Home Card */}
                        <ModuleCoverBanner
                          moduleId={activeModule.id}
                          moduleName={activeModule.name}
                          moduleColor={activeModule.color}
                          lessonCount={orderedModuleCourses.length}
                          qcmCount={
                            qcms.filter(
                              (q) => resolveQcmModuleId(q, lessons, modules) === activeModule.id
                            ).length + moduleZipLessons.filter((z) => z.questions.length > 0).length
                          }
                          themeMode={themeMode}
                          isDark={isDark}
                          onChangeThemeMode={handleSetThemeMode}
                          onBack={handleBackToModules}
                          onOpenPolycop={() => handleOpenPolycop(activeModule.id)}
                          onOpenQcm={() => handleOpenModuleQcm(activeModule.id)}
                        />

                        {orderedModuleCourses.length > 0 ? (
                          <div className="space-y-3 animate-settle">
                            {orderedModuleCourses.length >= 2 && (
                              <div className="no-print flex flex-wrap items-center justify-between gap-2 px-0.5">
                                <div className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                                  {lessonSortMode === 'auto' ? (
                                    <ArrowUpDown
                                      className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400 shrink-0"
                                      strokeWidth={1.85}
                                    />
                                  ) : lessonSortMode === 'recent' ? (
                                    <Clock className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
                                  ) : (
                                    <ArrowDownAZ className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
                                  )}
                                  <span className="tabular-nums">
                                    {lessonSortMode === 'auto'
                                      ? sortedModuleResult.detectedSequenceCount > 0
                                        ? `Tri auto · ${sortedModuleResult.detectedSequenceCount}/${orderedModuleCourses.length} séances ordonnées`
                                        : 'Tri auto · ordre logique'
                                      : lessonSortMode === 'recent'
                                        ? 'Plus récents en premier'
                                        : 'Ordre alphabétique A–Z'}
                                  </span>
                                </div>

                                <div
                                  role="radiogroup"
                                  aria-label="Ordre d'affichage des cours"
                                  className="inline-flex items-center p-0.5 rounded-xl bg-stone-200/70 dark:bg-white/[0.06] border border-stone-200/85 dark:border-white/[0.08] gap-0.5"
                                >
                                  {(
                                    [
                                      { id: 'auto', label: 'Auto' },
                                      { id: 'recent', label: 'Récents' },
                                      { id: 'alpha', label: 'A–Z' },
                                    ] as { id: LessonSortMode; label: string }[]
                                  ).map((opt) => {
                                    const active = lessonSortMode === opt.id;
                                    return (
                                      <button
                                        key={opt.id}
                                        type="button"
                                        role="radio"
                                        aria-checked={active}
                                        onClick={() => handleSetLessonSortMode(opt.id)}
                                        className={`px-2.5 py-1 rounded-lg text-[11.5px] min-h-[30px] transition-all duration-200 active:scale-[0.97] cursor-pointer ${
                                          active
                                            ? 'bg-white dark:bg-[#1a2232] text-slate-900 dark:text-slate-100 font-semibold shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.09]'
                                            : 'text-slate-500 dark:text-slate-400 font-medium hover:text-slate-900 dark:hover:text-slate-200'
                                        }`}
                                      >
                                        {opt.label}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                            <div className="space-y-2.5">
                              {orderedModuleCourses.map((course, idx) => {
                                if (course.kind === 'lesson' && course.lesson) {
                                  const lesson = course.lesson;
                                  const isConfirming = confirmDeleteLessonId === lesson.id;
                                  const isEditing = editingLessonId === lesson.id;
                                  const lessonQcmCount = qcms.filter(
                                    (q) => !isModuleWideQcm(q) && q.lessonId === lesson.id
                                  ).length;
                                  const metaItems = [
                                    `${lesson.cahierData.sections.length} sections`,
                                    `${lesson.sourceStats.pagesOrSlides} pages`,
                                    lessonQcmCount > 0 ? `${lessonQcmCount} QCM` : null,
                                    lesson.cahierData.mindMap ? 'Schéma' : null,
                                    lesson.cahierData.podcast ? 'Podcast' : null,
                                  ].filter(Boolean);

                                  return (
                                    <div
                                      key={lesson.id}
                                      className="cv-auto bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:px-5 sm:py-4 space-y-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:shadow-[0_6px_20px_-10px_rgba(15,23,42,0.12)] dark:hover:shadow-[0_10px_28px_-14px_rgba(0,0,0,0.65)] hover:border-stone-300/90 dark:hover:border-white/[0.16] transition-[border-color,box-shadow] duration-150"
                                    >
                                      {isEditing ? (
                                        <form
                                          onSubmit={(e) => {
                                            e.preventDefault();
                                            handleRenameLesson(lesson);
                                          }}
                                          className="flex items-center gap-2 min-w-0"
                                        >
                                          <input
                                            type="text"
                                            value={editingLessonTitle}
                                            onChange={(e) => setEditingLessonTitle(e.target.value)}
                                            maxLength={200}
                                            autoFocus
                                            className="flex-1 min-w-0 min-h-[42px] px-3 py-2 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-rose-400 dark:border-rose-600 rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                                          />
                                          <button
                                            type="submit"
                                            aria-label="Enregistrer le nom"
                                            className="min-h-[42px] px-3.5 inline-flex items-center gap-1 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 active:scale-95 rounded-xl transition-all cursor-pointer"
                                          >
                                            <Check className="w-4 h-4" strokeWidth={2.2} />
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => setEditingLessonId('')}
                                            aria-label="Annuler"
                                            className="min-h-[42px] px-3 inline-flex items-center text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 border border-stone-200 dark:border-white/[0.1] active:scale-95 rounded-xl transition-all cursor-pointer"
                                          >
                                            <X className="w-4 h-4" strokeWidth={1.9} />
                                          </button>
                                        </form>
                                      ) : (
                                        <div className="flex items-start justify-between gap-2.5">
                                          <div className="flex items-start gap-3 min-w-0 flex-1">
                                            <span className="hidden sm:inline-flex items-center justify-center w-7 h-7 rounded-lg bg-stone-100 dark:bg-white/[0.06] text-[11px] font-semibold text-slate-500 dark:text-slate-400 tabular-nums shrink-0 mt-0.5">
                                              {String(idx + 1).padStart(2, '0')}
                                            </span>
                                            <button
                                              type="button"
                                              onClick={() => handleSelectLesson(lesson.id, 'cahier')}
                                              className="text-left min-w-0 flex-1 space-y-0.5 group cursor-pointer"
                                            >
                                              <div className="flex items-center gap-2 min-w-0">
                                                <FileText
                                                  className="w-4 h-4 text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors shrink-0 sm:hidden"
                                                  strokeWidth={1.75}
                                                />
                                                <h2 className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors truncate">
                                                  {lesson.title}
                                                </h2>
                                              </div>
                                              <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                                {metaItems.join(' · ')}
                                              </p>
                                            </button>
                                          </div>

                                          <div className="flex items-center gap-1 shrink-0">
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setEditingLessonId(lesson.id);
                                                setEditingLessonTitle(lesson.title);
                                              }}
                                              title="Renommer ce cours"
                                              aria-label="Renommer ce cours"
                                              className="w-9 min-h-[38px] inline-flex items-center justify-center text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.07] active:scale-95 rounded-xl transition-all shrink-0 cursor-pointer"
                                            >
                                              <Pencil className="w-3.5 h-3.5" strokeWidth={1.75} />
                                            </button>

                                            <button
                                              type="button"
                                              onClick={() => handleDeleteLesson(lesson.id)}
                                              title={
                                                isConfirming
                                                  ? 'Appuyez encore pour supprimer'
                                                  : 'Supprimer ce cours'
                                              }
                                              aria-label={
                                                isConfirming
                                                  ? 'Confirmer la suppression'
                                                  : 'Supprimer ce cours'
                                              }
                                              className={`min-h-[38px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-xl active:scale-95 transition-all cursor-pointer ${
                                                isConfirming
                                                  ? 'px-3 bg-red-600 text-white shadow-xs'
                                                  : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                              }`}
                                            >
                                              {isConfirming ? (
                                                <>
                                                  <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
                                                  <span>Confirmer</span>
                                                </>
                                              ) : (
                                                <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                                              )}
                                            </button>
                                          </div>
                                        </div>
                                      )}

                                      <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 pt-0.5">
                                        <button
                                          type="button"
                                          onClick={() => handleSelectLesson(lesson.id, 'cahier')}
                                          className="min-h-[44px] sm:min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                        >
                                          <BookOpen className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />
                                          <span>Cahier</span>
                                        </button>

                                        <button
                                          type="button"
                                          onClick={() => handleOpenQcmForLesson(activeModule.id, lesson.id)}
                                          className="group min-h-[44px] sm:min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 text-xs font-semibold text-rose-700 dark:text-rose-300 bg-rose-50/85 dark:bg-rose-950/35 border border-rose-200/80 dark:border-rose-500/25 hover:bg-rose-100/80 dark:hover:bg-rose-950/55 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                        >
                                          <ListChecks className="w-3.5 h-3.5 shrink-0" strokeWidth={1.85} />
                                          <span>QCM</span>
                                        </button>

                                        <button
                                          type="button"
                                          onClick={() => handleSelectLesson(lesson.id, 'mindmap')}
                                          className="group min-h-[44px] sm:min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50/90 dark:bg-white/[0.045] border border-stone-200/80 dark:border-white/[0.08] hover:bg-stone-100 dark:hover:bg-white/[0.1] hover:border-stone-300/80 dark:hover:border-white/[0.16] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                        >
                                          <GitBranch
                                            className="w-3.5 h-3.5 text-slate-400 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors shrink-0"
                                            strokeWidth={1.75}
                                          />
                                          <span>Schéma</span>
                                        </button>

                                        <button
                                          type="button"
                                          onClick={() => handleSelectLesson(lesson.id, 'podcast')}
                                          className="group min-h-[44px] sm:min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50/90 dark:bg-white/[0.045] border border-stone-200/80 dark:border-white/[0.08] hover:bg-stone-100 dark:hover:bg-white/[0.1] hover:border-stone-300/80 dark:hover:border-white/[0.16] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                        >
                                          <Headphones
                                            className="w-3.5 h-3.5 text-slate-400 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors shrink-0"
                                            strokeWidth={1.75}
                                          />
                                          <span>Podcast</span>
                                        </button>
                                      </div>
                                    </div>
                                  );
                                }

                                if (course.zip) {
                                  const zip = course.zip;
                                  const isConfirmingZip = confirmDeleteZipId === zip.id;
                                  const needsRoomShare = !zip.roomId || Boolean(zip.syncPending);
                                  const zipMeta = [
                                    zip.matiere,
                                    zip.questions.length > 0 ? `${zip.questions.length} QCM` : null,
                                    zip.schemas.length > 0
                                      ? `${zip.schemas.length} Schéma${zip.schemas.length > 1 ? 's' : ''}`
                                      : null,
                                    zip.isDownloadingPdf ? 'Téléchargement PDF...' : null,
                                    !zip.roomId ? 'Local · non partagé' : zip.syncPending ? 'Sync en attente' : null,
                                  ].filter(Boolean);

                                  return (
                                    <div
                                      key={zip.storageKey || `${zip.roomId || 'local'}_${zip.id}`}
                                      className="cv-auto bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:px-5 sm:py-4 space-y-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)] hover:shadow-[0_6px_20px_-10px_rgba(15,23,42,0.12)] dark:hover:shadow-[0_10px_28px_-14px_rgba(0,0,0,0.65)] hover:border-stone-300/90 dark:hover:border-white/[0.16] transition-[border-color,box-shadow] duration-150"
                                    >
                                      <div className="flex items-start justify-between gap-2.5">
                                        <div className="flex items-start gap-3 min-w-0 flex-1">
                                          <span className="hidden sm:inline-flex items-center justify-center text-[11px] font-semibold text-slate-400 dark:text-slate-500 tabular-nums w-6 pt-1 shrink-0">
                                            {String(idx + 1).padStart(2, '0')}
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() => handleOpenZipLesson(activeModule.id, zip.id, 'lesson')}
                                            className="text-left min-w-0 flex-1 space-y-0.5 group cursor-pointer"
                                          >
                                            <div className="flex items-center gap-2 min-w-0">
                                              <FileText
                                                className="w-4 h-4 text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors shrink-0 sm:hidden"
                                                strokeWidth={1.75}
                                              />
                                              <h2 className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-slate-100 font-display group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors truncate">
                                                {zip.titre}
                                              </h2>
                                            </div>
                                            <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                              {zipMeta.join(' · ')}
                                            </p>
                                          </button>
                                        </div>

                                        <div className="flex items-center gap-1 shrink-0">
                                          {needsRoomShare && (
                                            <button
                                              type="button"
                                              onClick={() => void handleSyncSingleZipToRoom(zip)}
                                              disabled={zipSyncing}
                                              title="Synchroniser avec tous les membres du salon"
                                              aria-label="Synchroniser avec le salon"
                                              className="w-9 min-h-[38px] inline-flex items-center justify-center text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 active:scale-95 rounded-xl transition-all shrink-0 cursor-pointer disabled:opacity-50"
                                            >
                                              {zipSyncing ? (
                                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                              ) : (
                                                <CloudUpload className="w-3.5 h-3.5" strokeWidth={1.85} />
                                              )}
                                            </button>
                                          )}

                                          <button
                                            type="button"
                                            onClick={() =>
                                              setPendingZipImport({
                                                lesson: zip,
                                                suggestedModuleId:
                                                  resolveZipLessonModuleId(zip, modules) !== '__other__'
                                                    ? resolveZipLessonModuleId(zip, modules)
                                                    : modules[0]?.id || '__new__',
                                                isMoveOnly: true,
                                              })
                                            }
                                            title="Déplacer vers un autre module"
                                            aria-label="Déplacer vers un autre module"
                                            className="w-9 min-h-[38px] inline-flex items-center justify-center text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.07] active:scale-95 rounded-xl transition-all shrink-0 cursor-pointer"
                                          >
                                            <FolderInput className="w-3.5 h-3.5" strokeWidth={1.75} />
                                          </button>

                                          <button
                                            type="button"
                                            onClick={() => void handleDeleteZipLesson(zip.id)}
                                            title={
                                              isConfirmingZip
                                                ? 'Appuyez encore pour supprimer'
                                                : 'Supprimer ce cours'
                                            }
                                            aria-label={
                                              isConfirmingZip
                                                ? 'Confirmer la suppression'
                                                : 'Supprimer ce cours'
                                            }
                                            className={`min-h-[38px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-xl active:scale-95 transition-all cursor-pointer ${
                                              isConfirmingZip
                                                ? 'px-3 bg-red-600 text-white shadow-xs'
                                                : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                            }`}
                                          >
                                            {isConfirmingZip ? (
                                              <>
                                                <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
                                                <span>Confirmer</span>
                                              </>
                                            ) : (
                                              <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                                            )}
                                          </button>
                                        </div>
                                      </div>

                                      <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 pt-0.5">
                                        <button
                                          type="button"
                                          onClick={() => handleOpenZipLesson(activeModule.id, zip.id, 'lesson')}
                                          className="min-h-[44px] sm:min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                        >
                                          <BookOpen className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />
                                          <span>Cahier</span>
                                        </button>

                                        <button
                                          type="button"
                                          disabled={zip.questions.length === 0}
                                          onClick={() => handleOpenQcmForZip(activeModule.id, zip.id)}
                                          className="group min-h-[44px] sm:min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 text-xs font-semibold text-rose-700 dark:text-rose-300 bg-rose-50/85 dark:bg-rose-950/35 border border-rose-200/80 dark:border-rose-500/25 hover:bg-rose-100/80 dark:hover:bg-rose-950/55 disabled:opacity-50 active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                        >
                                          <ListChecks className="w-3.5 h-3.5 shrink-0" strokeWidth={1.85} />
                                          <span>QCM</span>
                                        </button>

                                        <button
                                          type="button"
                                          onClick={() => handleOpenZipLesson(activeModule.id, zip.id, 'schemas')}
                                          className="group min-h-[44px] sm:min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50/90 dark:bg-white/[0.045] border border-stone-200/80 dark:border-white/[0.08] hover:bg-stone-100 dark:hover:bg-white/[0.1] hover:border-stone-300/80 dark:hover:border-white/[0.16] active:scale-[0.97] rounded-xl transition-all whitespace-nowrap cursor-pointer"
                                        >
                                          <GitBranch
                                            className="w-3.5 h-3.5 text-slate-400 dark:text-slate-400 group-hover:text-rose-700 dark:group-hover:text-rose-400 transition-colors shrink-0"
                                            strokeWidth={1.75}
                                          />
                                          <span>Schéma</span>
                                        </button>
                                      </div>
                                    </div>
                                  );
                                }

                                return null;
                              })}
                            </div>
                          </div>
                        ) : (
                          <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl px-6 py-12 text-center space-y-3 animate-settle">
                            <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                              Aucun cours dans ce module pour le moment
                            </p>
                            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                              Utilisez le bouton « Importer ZIP » depuis le tableau de bord pour ajouter une leçon dans ce module.
                            </p>
                            <div className="pt-2 flex flex-wrap items-center justify-center gap-2">
                              <button
                                type="button"
                                onClick={handleBackToModules}
                                className="min-h-[42px] inline-flex items-center gap-2 px-5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] rounded-xl transition-colors cursor-pointer"
                              >
                                <ArrowLeft className="w-4 h-4" />
                                <span>Retour aux modules</span>
                              </button>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </>
            )}

            {activeTab === 'polycop' && (
              <Suspense fallback={<ViewLoadingFallback />}>
                <PolycopView
                  room={room}
                  modules={modules}
                  lessons={lessons}
                  zipLessons={visibleZipLessons}
                  initialModuleId={polycopModuleId}
                  onOpenLesson={handleResumeLesson}
                  onOpenZipLesson={(modId, zipId) => handleOpenZipLesson(modId, zipId, 'lesson')}
                />
              </Suspense>
            )}

            {activeTab === 'qcm' && (
              <Suspense fallback={<ViewLoadingFallback />}>
                <QcmWorkspace
                  roomId={room.id}
                  user={user}
                  modules={modules}
                  lessons={lessons}
                  zipLessons={visibleZipLessons}
                  qcms={qcms}
                  activeLesson={activeLesson}
                  selectedModuleId={selectedModuleId}
                  preferredQcmId={preferredQcmId}
                  preferredZipId={preferredZipId}
                  entryView={qcmEntryView}
                  entryTrigger={qcmEntryTrigger}
                  inProgressQcm={activeQcmResume}
                  onSelectLesson={(lessonId) => {
                    setSelectedLessonId(lessonId);
                    setPreferredQcmId('');
                    setPreferredZipId('');
                  }}
                  onSelectModule={(modId) => setSelectedModuleId(modId)}
                  onDeleteQcm={handleDeleteQcm}
                  onResumeInProgressQcm={handleResumeInProgressQcm}
                  onResumeStateChange={() => setResumeTick((t) => t + 1)}
                  onOpenLessonForReview={handleResumeLesson}
                  onRegisterBackHandler={(handler) => {
                    qcmBackHandlerRef.current = handler;
                  }}
                  onZipLessonUpdated={(updated) => {
                    setZipLessons((prev) => [
                      updated,
                      ...prev.filter((z) => !isSameZipEntry(z, updated)),
                    ]);
                  }}
                />
              </Suspense>
            )}

            {activeTab === 'room' && (
              <Suspense fallback={<ViewLoadingFallback />}>
                <RoomPanel
                  room={room}
                  members={members}
                  user={user}
                  themeMode={themeMode}
                  themeSchedule={themeSchedule}
                  isDark={isDark}
                  onChangeThemeMode={handleSetThemeMode}
                  onChangeThemeSchedule={handleSetThemeSchedule}
                  onSwitchRoom={() => setActiveRoomId('')}
                />
              </Suspense>
            )}

            {activeTab === 'admin' && isAdmin && (
              <Suspense fallback={<ViewLoadingFallback />}>
                <AdminPanel
                  user={user}
                  currentRoomId={room.id}
                  appSettings={appSettings}
                  onJumpToRoom={handleAdminJumpToRoom}
                  onRoomDeleted={() => {
                    setActiveRoomId('');
                    setRoom(null);
                    setStandaloneAdmin(true);
                  }}
                />
              </Suspense>
            )}
      </main>

      {zipSaveNotice && (
        <div
          role="status"
          dir="auto"
          className="no-print fixed bottom-20 md:bottom-5 left-1/2 -translate-x-1/2 z-40 max-w-[calc(100vw-2rem)] px-4 py-2.5 rounded-xl bg-emerald-700 text-white text-xs font-semibold shadow-lg flex items-center gap-2 animate-settle"
        >
          <Check className="w-4 h-4 shrink-0" />
          <span className="truncate">{zipSaveNotice}</span>
        </div>
      )}

      {showExitHint && (
        <div
          dir="auto"
          className="no-print fixed bottom-20 left-1/2 -translate-x-1/2 z-40 max-w-[calc(100vw-2rem)] px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 text-white text-xs font-medium shadow-lg text-center"
        >
          ضغط مرة أخرى للخروج · Appuyez encore pour quitter
        </div>
      )}

      {/* Lightweight Frosted-Glass Mobile Bottom Dock */}
      <nav
        aria-label="Navigation mobile"
        className={`no-print md:hidden fixed bottom-0 left-0 right-0 z-30 pb-[env(safe-area-inset-bottom)] bg-[#f7f6f3]/95 dark:bg-[#0b0f17]/95 backdrop-blur-sm border-t border-stone-200/85 dark:border-white/[0.08] shadow-[0_-6px_24px_-12px_rgba(15,23,42,0.12)] dark:shadow-[0_-8px_28px_-12px_rgba(0,0,0,0.7)] grid ${
          isAdmin ? 'grid-cols-5 px-1.5' : 'grid-cols-4 px-2'
        } items-center`}
      >
        {navItems.map(({ id, label, icon: Icon }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => handleSwitchTab(id)}
              aria-current={active ? 'page' : undefined}
              className={`group h-[60px] flex flex-col items-center justify-center gap-0.5 text-[10.5px] tracking-tight transition-all duration-200 active:scale-95 cursor-pointer ${
                active
                  ? 'text-rose-700 dark:text-rose-400 font-semibold'
                  : 'text-slate-500 dark:text-slate-400 font-medium hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <span
                className={`inline-flex items-center justify-center rounded-full transition-all duration-200 ease-out ${
                  isAdmin ? 'w-10 h-7' : 'w-11 h-7'
                } ${
                  active
                    ? 'bg-rose-700/12 dark:bg-rose-400/18'
                    : 'bg-transparent group-hover:bg-stone-200/60 dark:group-hover:bg-white/[0.06]'
                }`}
              >
                <Icon
                  className={`w-[18px] h-[18px] transition-transform duration-200 ${
                    active ? 'animate-icon-pop' : ''
                  }`}
                  strokeWidth={active ? 2.15 : 1.7}
                />
              </span>
              <span className="leading-none truncate max-w-full px-0.5">{label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <PullToRefresh onRefresh={() => void reloadAppFresh()} />
      <AppUpdateNotice />
      <MonCahierApp />
      <OfflineIndicator />
    </ErrorBoundary>
  );
}
