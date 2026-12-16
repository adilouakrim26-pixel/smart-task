import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileArchive,
  FileText,
  FolderKanban,
  Layers,
  Loader2,
  Megaphone,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings2,
  Shield,
  Trash2,
  UserMinus,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  getDocsFromCache,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Query,
  type QuerySnapshot,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { getUtf8ByteLength } from '../lib/apiClient';

async function getDocsResilient(
  q: Query,
  label: string,
  timeoutMs = 6500
): Promise<QuerySnapshot> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    try {
      return await getDocsFromCache(q);
    } catch {
      // cache miss
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Délai dépassé (${timeoutMs}ms) en chargeant ${label}`));
    }, timeoutMs);
  });

  try {
    const snap = await Promise.race([getDocs(q), timeoutPromise]);
    return snap;
  } catch (netErr) {
    try {
      const cached = await getDocsFromCache(q);
      return cached;
    } catch {
      // cache fallback failed
    }
    throw netErr;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
import { deletePodcastAudio } from '../lib/podcastAudioStore';
import { deleteZipLesson } from '../lib/zipLessonsStore';
import {
  deleteZipLessonFromRoom,
  updateZipLessonModuleInRoom,
  type FirestoreZipLessonDoc,
} from '../lib/zipRoomSync';
import {
  DEFAULT_APP_SETTINGS,
  isSuperAdminUser,
  SUPER_ADMIN_EMAIL,
} from '../constants/admin';
import { DEFAULT_CAHIER_RULES } from '../constants/defaultRules';
import type { ModuleColorKey } from '../constants/defaultModules';
import { splitModuleTitle } from '../constants/moduleCovers';
import type {
  AppSettings,
  LessonDocument,
  ModuleItem,
  QcmAttemptDocument,
  QcmDocument,
  RoomMember,
  StudyRoom,
  UserProfileDoc,
} from '../types/cahier';

interface AdminPanelProps {
  user: User;
  currentRoomId: string;
  appSettings: AppSettings;
  onJumpToRoom: (roomId: string, moduleId?: string, lessonId?: string) => void;
  onRoomDeleted?: (roomId: string) => void;
}

type AdminSubTab = 'overview' | 'users' | 'content' | 'settings';
type ContentFilter = 'modules' | 'lessons' | 'qcms';

type AdminZipLesson = FirestoreZipLessonDoc & { docId: string };

interface RoomSnapshot {
  members: RoomMember[];
  modules: ModuleItem[];
  lessons: LessonDocument[];
  qcms: QcmDocument[];
  zipLessons: AdminZipLesson[];
}

const MODULE_COLOR_OPTIONS: { key: ModuleColorKey; label: string; dotClass: string }[] = [
  { key: 'teal', label: 'Sarcelle', dotClass: 'bg-teal-500' },
  { key: 'amber', label: 'Ambre', dotClass: 'bg-amber-500' },
  { key: 'slate', label: 'Ardoise', dotClass: 'bg-slate-500' },
  { key: 'emerald', label: 'Émeraude', dotClass: 'bg-emerald-500' },
  { key: 'violet', label: 'Violet', dotClass: 'bg-violet-500' },
  { key: 'blue', label: 'Bleu', dotClass: 'bg-blue-500' },
  { key: 'green', label: 'Vert', dotClass: 'bg-green-500' },
  { key: 'rose', label: 'Rose', dotClass: 'bg-rose-500' },
];

const DIFFICULTY_LABELS: Record<QcmDocument['difficulty'], string> = {
  facile: 'Facile',
  moyen: 'Moyen',
  difficile: 'Examen',
};

const FORMAT_LABELS: Record<QcmDocument['format'], string> = {
  single_choice: 'QCU',
  multiple_choice: 'QCM',
  true_false: 'Vrai/Faux',
  clinical_case: 'Cas clinique',
  mixed: 'Mixte',
};

function toJsDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value === 'object' && value !== null && 'toDate' in value) {
    const fn = (value as { toDate?: () => Date }).toDate;
    if (typeof fn === 'function') {
      try {
        return fn.call(value);
      } catch {
        return null;
      }
    }
  }
  if (typeof value === 'object' && value !== null && 'seconds' in value) {
    const secs = (value as { seconds?: number }).seconds;
    if (typeof secs === 'number') return new Date(secs * 1000);
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function formatDateShort(value: unknown): string {
  const d = toJsDate(value);
  if (!d) return '—';
  return d.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatDateTime(value: unknown): string {
  const d = toJsDate(value);
  if (!d) return '—';
  return d.toLocaleString('fr-FR', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatSizeKb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function makeModuleId(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  const rand = Math.random().toString(36).slice(2, 7);
  return `mod_${slug || 'cours'}_${rand}`;
}

export const AdminPanel: React.FC<AdminPanelProps> = ({
  user,
  currentRoomId,
  appSettings,
  onJumpToRoom,
  onRoomDeleted,
}) => {
  const isAuthorized = isSuperAdminUser(user);

  const [subTab, setSubTab] = useState<AdminSubTab>('overview');
  const [contentFilter, setContentFilter] = useState<ContentFilter>('lessons');

  const [loadingGlobal, setLoadingGlobal] = useState(false);
  const [loadingRoom, setLoadingRoom] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date | null>(null);

  const [usersList, setUsersList] = useState<UserProfileDoc[]>([]);
  const [roomsList, setRoomsList] = useState<StudyRoom[]>([]);
  const [selectedRoomId, setSelectedRoomId] = useState<string>(currentRoomId);
  const [roomDataMap, setRoomDataMap] = useState<Record<string, RoomSnapshot>>({});

  // Search filters
  const [userSearch, setUserSearch] = useState('');
  const [lessonSearch, setLessonSearch] = useState('');

  // Clipboard feedback
  const [copiedCode, setCopiedCode] = useState('');

  // Two-click confirmation key (`type:id`) with 3s auto-reset
  const [confirmKey, setConfirmKey] = useState('');
  const [busyKey, setBusyKey] = useState('');

  // Inline edits for room
  const [editingRoomName, setEditingRoomName] = useState(false);
  const [roomNameDraft, setRoomNameDraft] = useState('');
  const [showRulesEditor, setShowRulesEditor] = useState(false);
  const [rulesDraft, setRulesDraft] = useState('');

  // Inline edits for modules
  const [showAddModule, setShowAddModule] = useState(false);
  const [newModName, setNewModName] = useState('');
  const [newModColor, setNewModColor] = useState<ModuleColorKey>('teal');
  const [editingModId, setEditingModId] = useState('');
  const [editingModName, setEditingModName] = useState('');
  const [editingModColor, setEditingModColor] = useState<ModuleColorKey>('teal');

  // Inline edits for lessons
  const [editingLessonId, setEditingLessonId] = useState('');
  const [editingLessonTitle, setEditingLessonTitle] = useState('');

  // On-demand QCM attempts map (`${roomId}:${qcmId}` -> attempts[])
  const [expandedQcmId, setExpandedQcmId] = useState('');
  const [loadingAttemptsId, setLoadingAttemptsId] = useState('');
  const [attemptsByQcm, setAttemptsByQcm] = useState<Record<string, QcmAttemptDocument[]>>({});

  // Global app settings draft
  const [announcementDraft, setAnnouncementDraft] = useState(appSettings.announcement);
  const [maintenanceDraft, setMaintenanceDraft] = useState(appSettings.maintenanceMode);
  const [maintenanceMsgDraft, setMaintenanceMsgDraft] = useState(
    appSettings.maintenanceMessage || DEFAULT_APP_SETTINGS.maintenanceMessage
  );
  const [allowNewRoomsDraft, setAllowNewRoomsDraft] = useState(appSettings.allowNewRooms);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsSavedFlag, setSettingsSavedFlag] = useState(false);

  const initialLoadedRef = useRef(false);

  useEffect(() => {
    setAnnouncementDraft(appSettings.announcement);
    setMaintenanceDraft(appSettings.maintenanceMode);
    setMaintenanceMsgDraft(
      appSettings.maintenanceMessage || DEFAULT_APP_SETTINGS.maintenanceMessage
    );
    setAllowNewRoomsDraft(appSettings.allowNewRooms);
  }, [appSettings]);

  useEffect(() => {
    if (!confirmKey) return;
    const t = window.setTimeout(() => setConfirmKey(''), 3000);
    return () => window.clearTimeout(t);
  }, [confirmKey]);

  useEffect(() => {
    if (!statusNotice) return;
    const t = window.setTimeout(() => setStatusNotice(null), 3200);
    return () => window.clearTimeout(t);
  }, [statusNotice]);

  useEffect(() => {
    if (!copiedCode) return;
    const t = window.setTimeout(() => setCopiedCode(''), 1800);
    return () => window.clearTimeout(t);
  }, [copiedCode]);

  const loadRoomContents = useCallback(
    async (roomId: string) => {
      if (!isAuthorized || !roomId) return;
      setLoadingRoom(true);
      setStatusError(null);
      try {
        const [memRes, modRes, lesRes, qcmRes, zipRes] = await Promise.allSettled([
          getDocsResilient(query(collection(db, 'rooms', roomId, 'members'), limit(20)), 'membres', 6000),
          getDocsResilient(
            query(collection(db, 'rooms', roomId, 'modules'), orderBy('order', 'asc'), limit(100)),
            'modules',
            6000
          ),
          getDocsResilient(
            query(collection(db, 'rooms', roomId, 'lessons'), orderBy('createdAt', 'desc'), limit(150)),
            'cours',
            6000
          ),
          getDocsResilient(
            query(collection(db, 'rooms', roomId, 'qcms'), orderBy('createdAt', 'desc'), limit(200)),
            'QCM',
            6000
          ),
          getDocsResilient(
            query(collection(db, 'rooms', roomId, 'zipLessons'), orderBy('updatedAt', 'desc'), limit(100)),
            'leçons ZIP',
            6000
          ),
        ]);

        const snapshot: RoomSnapshot = {
          members: memRes.status === 'fulfilled' ? memRes.value.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<RoomMember, 'id'>),
          })) : [],
          modules: modRes.status === 'fulfilled' ? modRes.value.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<ModuleItem, 'id'>),
          })) : [],
          lessons: lesRes.status === 'fulfilled' ? lesRes.value.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<LessonDocument, 'id'>),
          })) : [],
          qcms: qcmRes.status === 'fulfilled' ? qcmRes.value.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<QcmDocument, 'id'>),
          })) : [],
          zipLessons: zipRes.status === 'fulfilled' ? zipRes.value.docs.map((d) => ({
            docId: d.id,
            ...(d.data() as FirestoreZipLessonDoc),
          })) : [],
        };

        setRoomDataMap((prev) => ({ ...prev, [roomId]: snapshot }));
      } catch (err) {
        setStatusError(
          err instanceof Error
            ? err.message
            : 'Impossible de charger le contenu de ce salon.'
        );
        try {
          handleFirestoreError(err, OperationType.LIST, `rooms/${roomId}`);
        } catch (logErr) {
          console.error('Handled loadRoomContents error:', logErr);
        }
      } finally {
        setLoadingRoom(false);
      }
    },
    [isAuthorized]
  );

  const loadGlobalData = useCallback(
    async (preferredRoomId?: string) => {
      if (!isAuthorized) return;
      setLoadingGlobal(true);
      setStatusError(null);
      try {
        const [usersRes, roomsRes] = await Promise.allSettled([
          getDocsResilient(query(collection(db, 'users'), limit(100)), 'comptes', 7000),
          getDocsResilient(query(collection(db, 'rooms'), limit(50)), 'salons', 7000),
        ]);

        let nextUsers: UserProfileDoc[] = [];
        if (usersRes.status === 'fulfilled') {
          nextUsers = usersRes.value.docs
            .map((d) => ({
              id: d.id,
              ...(d.data() as Omit<UserProfileDoc, 'id'>),
            }))
            .sort((a, b) => {
              const ta = toJsDate(a.updatedAt)?.getTime() ?? 0;
              const tb = toJsDate(b.updatedAt)?.getTime() ?? 0;
              return tb - ta;
            });
        }

        // If nextUsers is empty, ensure current admin profile is visible
        if (nextUsers.length === 0 && user && user.email) {
          nextUsers = [
            {
              id: user.uid,
              uid: user.uid,
              displayName: (user.displayName || 'Adil Ouakrim').slice(0, 120),
              email: user.email,
              activeRoomId: currentRoomId || '',
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ];
        }

        let nextRooms: StudyRoom[] = [];
        if (roomsRes.status === 'fulfilled') {
          nextRooms = roomsRes.value.docs
            .map((d) => ({
              id: d.id,
              ...(d.data() as Omit<StudyRoom, 'id'>),
            }))
            .sort((a, b) => {
              const ta = toJsDate(a.updatedAt)?.getTime() ?? 0;
              const tb = toJsDate(b.updatedAt)?.getTime() ?? 0;
              return tb - ta;
            });
        }

        setUsersList(nextUsers);
        setRoomsList(nextRooms);
        setLastRefreshedAt(new Date());

        if (usersRes.status === 'rejected' && roomsRes.status === 'rejected') {
          setStatusError('Impossible de charger les données (vérifiez la connexion internet).');
        } else if (usersRes.status === 'rejected') {
          console.warn('Comptes non chargés:', usersRes.reason);
        }

        const targetRoomId =
          preferredRoomId && nextRooms.some((r) => r.id === preferredRoomId)
            ? preferredRoomId
            : currentRoomId && nextRooms.some((r) => r.id === currentRoomId)
              ? currentRoomId
              : nextRooms[0]?.id || '';

        setSelectedRoomId(targetRoomId);
        if (targetRoomId) {
          await loadRoomContents(targetRoomId);
        }
      } catch (err) {
        setStatusError(
          err instanceof Error ? err.message : 'Erreur lors du chargement des données admin.'
        );
        try {
          handleFirestoreError(err, OperationType.LIST, 'admin-overview');
        } catch (logErr) {
          console.error('Handled loadGlobalData error:', logErr);
        }
      } finally {
        setLoadingGlobal(false);
      }
    },
    [isAuthorized, currentRoomId, loadRoomContents, user]
  );

  useEffect(() => {
    if (!isAuthorized || initialLoadedRef.current) return;
    initialLoadedRef.current = true;
    void loadGlobalData(currentRoomId);
  }, [isAuthorized, currentRoomId, loadGlobalData]);

  const userByUid = useMemo(() => {
    const map = new Map<string, UserProfileDoc>();
    for (const u of usersList) {
      map.set(u.uid || u.id, u);
    }
    return map;
  }, [usersList]);

  const roomById = useMemo(() => {
    const map = new Map<string, StudyRoom>();
    for (const r of roomsList) {
      map.set(r.id, r);
    }
    return map;
  }, [roomsList]);

  const selectedRoom = selectedRoomId ? roomById.get(selectedRoomId) || null : null;
  const selectedSnapshot: RoomSnapshot | null = selectedRoomId
    ? roomDataMap[selectedRoomId] || null
    : null;

  useEffect(() => {
    if (!selectedRoom) return;
    setRoomNameDraft(selectedRoom.name);
    setRulesDraft(selectedRoom.customRules || DEFAULT_CAHIER_RULES);
    setEditingRoomName(false);
    setShowRulesEditor(false);
    setExpandedQcmId('');
  }, [selectedRoom?.id]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return usersList;
    return usersList.filter(
      (u) =>
        (u.displayName || '').toLowerCase().includes(q) ||
        (u.email || '').toLowerCase().includes(q) ||
        (u.activeRoomId || '').toLowerCase().includes(q)
    );
  }, [usersList, userSearch]);

  const filteredLessons = useMemo(() => {
    const list = selectedSnapshot?.lessons || [];
    const q = lessonSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (l) =>
        (l.title || '').toLowerCase().includes(q) ||
        (l.subject || '').toLowerCase().includes(q) ||
        (l.creatorName || '').toLowerCase().includes(q) ||
        (l.fileName || '').toLowerCase().includes(q)
    );
  }, [selectedSnapshot?.lessons, lessonSearch]);

  const filteredZipLessons = useMemo(() => {
    const list = selectedSnapshot?.zipLessons || [];
    const q = lessonSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (z) =>
        (z.titre || '').toLowerCase().includes(q) ||
        (z.matiere || '').toLowerCase().includes(q) ||
        (z.module || '').toLowerCase().includes(q) ||
        (z.creatorName || '').toLowerCase().includes(q)
    );
  }, [selectedSnapshot?.zipLessons, lessonSearch]);

  const activeStats = useMemo(() => {
    const lessons = selectedSnapshot?.lessons || [];
    const qcms = selectedSnapshot?.qcms || [];
    const zipLessons = selectedSnapshot?.zipLessons || [];
    const mindMaps = lessons.filter((l) => Boolean(l.cahierData?.mindMap)).length;
    const podcasts = lessons.filter((l) => Boolean(l.cahierData?.podcast)).length;
    const totalPages = lessons.reduce(
      (sum, l) => sum + (Number(l.sourceStats?.pagesOrSlides) || 0),
      0
    );
    const totalQuestions =
      qcms.reduce((sum, q) => sum + (q.questions?.length || q.count || 0), 0) +
      zipLessons.reduce((sum, z) => sum + (z.questions?.length || 0), 0);
    const totalBytes =
      lessons.reduce((sum, l) => sum + getUtf8ByteLength(l.cahierData || {}), 0) +
      zipLessons.reduce((sum, z) => sum + (Number(z.pdfByteLength) || 0), 0);
    return {
      lessonsCount: lessons.length + zipLessons.length,
      classicLessonsCount: lessons.length,
      zipLessonsCount: zipLessons.length,
      modulesCount: selectedSnapshot?.modules.length || 0,
      qcmsCount: qcms.length + zipLessons.filter((z) => (z.questions?.length || 0) > 0).length,
      mindMaps: mindMaps + zipLessons.reduce((sum, z) => sum + (z.schemas?.length || 0), 0),
      podcasts,
      totalPages,
      totalQuestions,
      totalBytes,
    };
  }, [selectedSnapshot]);

  const settingsDirty =
    announcementDraft.trim() !== (appSettings.announcement || '').trim() ||
    maintenanceDraft !== Boolean(appSettings.maintenanceMode) ||
    maintenanceMsgDraft.trim() !==
      (appSettings.maintenanceMessage || DEFAULT_APP_SETTINGS.maintenanceMessage).trim() ||
    allowNewRoomsDraft !== Boolean(appSettings.allowNewRooms);

  // Strict defensive client guard (Firestore rules also enforce this server-side)
  if (!isAuthorized) {
    return null;
  }

  const requireTwoClick = (key: string): boolean => {
    if (confirmKey !== key) {
      setConfirmKey(key);
      return false;
    }
    setConfirmKey('');
    return true;
  };

  const handleSelectRoomToInspect = async (roomId: string, switchToContent = false) => {
    setSelectedRoomId(roomId);
    if (switchToContent) {
      setSubTab('content');
    }
    if (!roomDataMap[roomId]) {
      await loadRoomContents(roomId);
    }
  };

  const handleCopyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
    } catch {
      // Ignore clipboard permission failures
    }
  };

  const handleExportSnapshot = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      exportedBy: user.email || SUPER_ADMIN_EMAIL,
      appSettings,
      counts: {
        users: usersList.length,
        rooms: roomsList.length,
      },
      users: usersList.map((u) => ({
        uid: u.uid,
        displayName: u.displayName,
        email: u.email,
        activeRoomId: u.activeRoomId,
        createdAt: toJsDate(u.createdAt)?.toISOString() || null,
        updatedAt: toJsDate(u.updatedAt)?.toISOString() || null,
      })),
      rooms: roomsList.map((r) => {
        const snap = roomDataMap[r.id];
        return {
          id: r.id,
          code: r.code,
          name: r.name,
          ownerId: r.ownerId,
          memberUids: r.memberUids,
          createdAt: toJsDate(r.createdAt)?.toISOString() || null,
          updatedAt: toJsDate(r.updatedAt)?.toISOString() || null,
          ...(snap
            ? {
                members: snap.members.map((m) => ({
                  uid: m.uid,
                  displayName: m.displayName,
                  role: m.role,
                })),
                modules: snap.modules.map((m) => ({
                  id: m.id,
                  name: m.name,
                  color: m.color,
                  order: m.order,
                })),
                lessons: snap.lessons.map((l) => ({
                  id: l.id,
                  title: l.title,
                  subject: l.subject,
                  moduleId: l.moduleId || null,
                  fileName: l.fileName,
                  fileType: l.fileType,
                  creatorName: l.creatorName,
                  sections: l.cahierData?.sections?.length || 0,
                  pagesOrSlides: l.sourceStats?.pagesOrSlides || 0,
                  hasMindMap: Boolean(l.cahierData?.mindMap),
                  hasPodcast: Boolean(l.cahierData?.podcast),
                  sizeBytes: getUtf8ByteLength(l.cahierData || {}),
                })),
                qcms: snap.qcms.map((q) => ({
                  id: q.id,
                  title: q.title,
                  lessonId: q.lessonId,
                  lessonTitle: q.lessonTitle,
                  count: q.count,
                  format: q.format,
                  difficulty: q.difficulty,
                  creatorName: q.creatorName,
                })),
                zipLessons: snap.zipLessons.map((z) => ({
                  id: z.zipId || z.docId,
                  titre: z.titre,
                  matiere: z.matiere,
                  module: z.module || '',
                  moduleId: z.moduleId || '',
                  schemasCount: z.schemas?.length || 0,
                  questionsCount: z.questions?.length || 0,
                  pdfByteLength: z.pdfByteLength || 0,
                  creatorName: z.creatorName || '',
                })),
              }
            : {}),
        };
      }),
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mon-cahier-admin-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setStatusNotice('Sauvegarde JSON téléchargée.');
  };

  // --- Room Actions ---
  const handleSaveRoomName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRoom) return;
    const trimmed = roomNameDraft.trim().slice(0, 120);
    if (!trimmed) return;
    setEditingRoomName(false);
    if (trimmed === selectedRoom.name) return;

    const key = `room-name:${selectedRoom.id}`;
    setBusyKey(key);
    try {
      await updateDoc(doc(db, 'rooms', selectedRoom.id), {
        name: trimmed,
        updatedAt: serverTimestamp(),
      });
      setRoomsList((prev) =>
        prev.map((r) => (r.id === selectedRoom.id ? { ...r, name: trimmed } : r))
      );
      setStatusNotice('Nom du salon mis à jour.');
    } catch (err) {
      setStatusError('Impossible de renommer ce salon.');
      handleFirestoreError(err, OperationType.UPDATE, `rooms/${selectedRoom.id}`);
    } finally {
      setBusyKey('');
    }
  };

  const handleSaveRoomRules = async () => {
    if (!selectedRoom) return;
    const trimmed = rulesDraft.trim().slice(0, 15000);
    const key = `room-rules:${selectedRoom.id}`;
    setBusyKey(key);
    try {
      await updateDoc(doc(db, 'rooms', selectedRoom.id), {
        customRules: trimmed,
        updatedAt: serverTimestamp(),
      });
      setRoomsList((prev) =>
        prev.map((r) => (r.id === selectedRoom.id ? { ...r, customRules: trimmed } : r))
      );
      setShowRulesEditor(false);
      setStatusNotice('Règles du salon enregistrées.');
    } catch (err) {
      setStatusError('Impossible de sauvegarder les règles du salon.');
      handleFirestoreError(err, OperationType.UPDATE, `rooms/${selectedRoom.id}`);
    } finally {
      setBusyKey('');
    }
  };

  const handleRemoveMember = async (room: StudyRoom, targetUid: string) => {
    if (targetUid === room.ownerId) return;
    const key = `kick:${room.id}:${targetUid}`;
    if (!requireTwoClick(key)) return;

    const nextMemberUids = room.memberUids.filter((id) => id !== targetUid);
    if (nextMemberUids.length === 0) return;

    setBusyKey(key);
    setStatusError(null);
    try {
      await updateDoc(doc(db, 'rooms', room.id), {
        memberUids: nextMemberUids,
        updatedAt: serverTimestamp(),
      });
      await deleteDoc(doc(db, 'rooms', room.id, 'members', targetUid)).catch(() => {});

      setRoomsList((prev) =>
        prev.map((r) => (r.id === room.id ? { ...r, memberUids: nextMemberUids } : r))
      );
      setRoomDataMap((prev) => {
        const cur = prev[room.id];
        if (!cur) return prev;
        return {
          ...prev,
          [room.id]: {
            ...cur,
            members: cur.members.filter((m) => m.uid !== targetUid && m.id !== targetUid),
          },
        };
      });
      setStatusNotice('Membre retiré du salon.');
    } catch (err) {
      setStatusError('Impossible de retirer ce membre.');
      handleFirestoreError(err, OperationType.UPDATE, `rooms/${room.id}`);
    } finally {
      setBusyKey('');
    }
  };

  const deleteQcmCascade = async (roomId: string, qcmId: string) => {
    const attSnap = await getDocs(
      query(collection(db, 'rooms', roomId, 'qcms', qcmId, 'attempts'), limit(50))
    );
    await Promise.allSettled(
      attSnap.docs.map((d) =>
        deleteDoc(doc(db, 'rooms', roomId, 'qcms', qcmId, 'attempts', d.id))
      )
    );
    await deleteDoc(doc(db, 'rooms', roomId, 'qcms', qcmId));
  };

  const handleDeleteRoomCascade = async (room: StudyRoom) => {
    const key = `del-room:${room.id}`;
    if (!requireTwoClick(key)) return;

    setBusyKey(key);
    setStatusError(null);
    try {
      const [qcmsSnap, lessonsSnap, modsSnap, memsSnap, zipsSnap] = await Promise.all([
        getDocs(query(collection(db, 'rooms', room.id, 'qcms'), limit(200))),
        getDocs(query(collection(db, 'rooms', room.id, 'lessons'), limit(150))),
        getDocs(query(collection(db, 'rooms', room.id, 'modules'), limit(100))),
        getDocs(query(collection(db, 'rooms', room.id, 'members'), limit(20))),
        getDocs(query(collection(db, 'rooms', room.id, 'zipLessons'), limit(100))),
      ]);

      for (const qDoc of qcmsSnap.docs) {
        await deleteQcmCascade(room.id, qDoc.id);
      }
      await Promise.allSettled(
        lessonsSnap.docs.map(async (lDoc) => {
          await deletePodcastAudio(room.id, lDoc.id).catch(() => {});
          await deleteDoc(doc(db, 'rooms', room.id, 'lessons', lDoc.id));
        })
      );
      await Promise.allSettled(
        zipsSnap.docs.map(async (zDoc) => {
          const zData = zDoc.data() as FirestoreZipLessonDoc;
          await deleteZipLessonFromRoom(room.id, zDoc.id);
          await deleteZipLesson(zData.zipId || zDoc.id, room.id).catch(() => {});
        })
      );
      await Promise.allSettled(
        modsSnap.docs.map((mDoc) => deleteDoc(doc(db, 'rooms', room.id, 'modules', mDoc.id)))
      );
      await Promise.allSettled(
        memsSnap.docs.map((memDoc) => deleteDoc(doc(db, 'rooms', room.id, 'members', memDoc.id)))
      );
      await deleteDoc(doc(db, 'rooms', room.id));

      const remaining = roomsList.filter((r) => r.id !== room.id);
      setRoomsList(remaining);
      setRoomDataMap((prev) => {
        const copy = { ...prev };
        delete copy[room.id];
        return copy;
      });
      setSelectedRoomId(remaining[0]?.id || '');
      setStatusNotice(`Salon "${room.name}" supprimé.`);
      if (room.id === currentRoomId && onRoomDeleted) {
        onRoomDeleted(room.id);
      }
    } catch (err) {
      setStatusError('Erreur lors de la suppression complète du salon.');
      handleFirestoreError(err, OperationType.DELETE, `rooms/${room.id}`);
    } finally {
      setBusyKey('');
    }
  };

  // --- Module Actions ---
  const handleAddModule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRoom || !selectedSnapshot) return;
    const trimmed = newModName.trim().slice(0, 160);
    if (!trimmed) return;

    const maxOrder = selectedSnapshot.modules.reduce((m, item) => Math.max(m, item.order || 0), 0);
    const nextOrder = Math.min(100, maxOrder + 1);
    const newId = makeModuleId(trimmed);
    const key = `add-mod:${selectedRoom.id}`;
    setBusyKey(key);
    try {
      await setDoc(doc(db, 'rooms', selectedRoom.id, 'modules', newId), {
        name: trimmed,
        color: newModColor,
        order: nextOrder,
        createdBy: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setRoomDataMap((prev) => {
        const cur = prev[selectedRoom.id];
        if (!cur) return prev;
        return {
          ...prev,
          [selectedRoom.id]: {
            ...cur,
            modules: [
              ...cur.modules,
              {
                id: newId,
                name: trimmed,
                color: newModColor,
                order: nextOrder,
                createdBy: user.uid,
              },
            ],
          },
        };
      });
      setNewModName('');
      setShowAddModule(false);
      setStatusNotice('Module ajouté.');
    } catch (err) {
      setStatusError("Impossible d'ajouter ce module.");
      handleFirestoreError(err, OperationType.CREATE, `rooms/${selectedRoom.id}/modules/${newId}`);
    } finally {
      setBusyKey('');
    }
  };

  const handleSaveModule = async (mod: ModuleItem) => {
    if (!selectedRoom) return;
    const trimmed = editingModName.trim().slice(0, 160);
    if (!trimmed) return;
    setEditingModId('');
    if (trimmed === mod.name && editingModColor === mod.color) return;

    const key = `edit-mod:${mod.id}`;
    setBusyKey(key);
    try {
      await updateDoc(doc(db, 'rooms', selectedRoom.id, 'modules', mod.id), {
        name: trimmed,
        color: editingModColor,
        updatedAt: serverTimestamp(),
      });
      setRoomDataMap((prev) => {
        const cur = prev[selectedRoom.id];
        if (!cur) return prev;
        return {
          ...prev,
          [selectedRoom.id]: {
            ...cur,
            modules: cur.modules.map((m) =>
              m.id === mod.id ? { ...m, name: trimmed, color: editingModColor } : m
            ),
          },
        };
      });
      setStatusNotice('Module mis à jour.');
    } catch (err) {
      setStatusError('Impossible de modifier ce module.');
      handleFirestoreError(err, OperationType.UPDATE, `rooms/${selectedRoom.id}/modules/${mod.id}`);
    } finally {
      setBusyKey('');
    }
  };

  const handleDeleteModule = async (mod: ModuleItem) => {
    if (!selectedRoom) return;
    const key = `del-mod:${mod.id}`;
    if (!requireTwoClick(key)) return;

    setBusyKey(key);
    try {
      await deleteDoc(doc(db, 'rooms', selectedRoom.id, 'modules', mod.id));
      setRoomDataMap((prev) => {
        const cur = prev[selectedRoom.id];
        if (!cur) return prev;
        return {
          ...prev,
          [selectedRoom.id]: {
            ...cur,
            modules: cur.modules.filter((m) => m.id !== mod.id),
          },
        };
      });
      setStatusNotice('Module supprimé (les cours associés restent dans Autres cours).');
    } catch (err) {
      setStatusError('Impossible de supprimer ce module.');
      handleFirestoreError(err, OperationType.DELETE, `rooms/${selectedRoom.id}/modules/${mod.id}`);
    } finally {
      setBusyKey('');
    }
  };

  // --- Lesson Actions ---
  const handleRenameLesson = async (lesson: LessonDocument) => {
    if (!selectedRoom) return;
    const trimmed = editingLessonTitle.trim().slice(0, 200);
    if (!trimmed) return;
    setEditingLessonId('');
    if (trimmed === lesson.title) return;

    const updatedCahierData = { ...lesson.cahierData, lessonTitle: trimmed };
    const key = `rename-les:${lesson.id}`;
    setBusyKey(key);
    try {
      await updateDoc(doc(db, 'rooms', selectedRoom.id, 'lessons', lesson.id), {
        title: trimmed,
        cahierData: updatedCahierData,
        updatedAt: serverTimestamp(),
      });
      setRoomDataMap((prev) => {
        const cur = prev[selectedRoom.id];
        if (!cur) return prev;
        return {
          ...prev,
          [selectedRoom.id]: {
            ...cur,
            lessons: cur.lessons.map((l) =>
              l.id === lesson.id ? { ...l, title: trimmed, cahierData: updatedCahierData } : l
            ),
          },
        };
      });
      setStatusNotice('Cours renommé.');
    } catch (err) {
      setStatusError('Impossible de renommer ce cours.');
      handleFirestoreError(
        err,
        OperationType.UPDATE,
        `rooms/${selectedRoom.id}/lessons/${lesson.id}`
      );
    } finally {
      setBusyKey('');
    }
  };

  const handleMoveLesson = async (lesson: LessonDocument, nextModuleId: string) => {
    if (!selectedRoom || !selectedSnapshot) return;
    const targetMod = selectedSnapshot.modules.find((m) => m.id === nextModuleId);
    const safeSubject = (targetMod ? targetMod.name : 'Autres cours').trim().slice(0, 120);
    const safeModuleId = targetMod ? targetMod.id : '';

    const key = `move-les:${lesson.id}`;
    setBusyKey(key);
    try {
      await updateDoc(doc(db, 'rooms', selectedRoom.id, 'lessons', lesson.id), {
        moduleId: safeModuleId,
        subject: safeSubject,
        updatedAt: serverTimestamp(),
      });
      setRoomDataMap((prev) => {
        const cur = prev[selectedRoom.id];
        if (!cur) return prev;
        return {
          ...prev,
          [selectedRoom.id]: {
            ...cur,
            lessons: cur.lessons.map((l) =>
              l.id === lesson.id ? { ...l, moduleId: safeModuleId, subject: safeSubject } : l
            ),
          },
        };
      });
      setStatusNotice('Cours déplacé.');
    } catch (err) {
      setStatusError('Impossible de déplacer ce cours.');
      handleFirestoreError(
        err,
        OperationType.UPDATE,
        `rooms/${selectedRoom.id}/lessons/${lesson.id}`
      );
    } finally {
      setBusyKey('');
    }
  };

  const handleDeleteLessonCascade = async (lesson: LessonDocument) => {
    if (!selectedRoom || !selectedSnapshot) return;
    const key = `del-les:${lesson.id}`;
    if (!requireTwoClick(key)) return;

    const linkedQcms = selectedSnapshot.qcms.filter((q) => q.lessonId === lesson.id);
    setBusyKey(key);
    try {
      for (const q of linkedQcms) {
        await deleteQcmCascade(selectedRoom.id, q.id);
      }
      await deleteDoc(doc(db, 'rooms', selectedRoom.id, 'lessons', lesson.id));
      await deletePodcastAudio(selectedRoom.id, lesson.id).catch(() => {});

      setRoomDataMap((prev) => {
        const cur = prev[selectedRoom.id];
        if (!cur) return prev;
        return {
          ...prev,
          [selectedRoom.id]: {
            ...cur,
            lessons: cur.lessons.filter((l) => l.id !== lesson.id),
            qcms: cur.qcms.filter((q) => q.lessonId !== lesson.id),
          },
        };
      });
      setStatusNotice(
        linkedQcms.length > 0
          ? `Cours supprimé avec ${linkedQcms.length} QCM associé${linkedQcms.length > 1 ? 's' : ''}.`
          : 'Cours supprimé.'
      );
    } catch (err) {
      setStatusError('Impossible de supprimer ce cours.');
      handleFirestoreError(
        err,
        OperationType.DELETE,
        `rooms/${selectedRoom.id}/lessons/${lesson.id}`
      );
    } finally {
      setBusyKey('');
    }
  };

  const handleMoveZipLesson = async (zip: AdminZipLesson, nextModuleId: string) => {
    if (!selectedRoom) return;
    const safeZipId = zip.zipId || zip.docId;
    const key = `move-zip:${safeZipId}`;
    setBusyKey(key);
    try {
      await updateZipLessonModuleInRoom(selectedRoom.id, safeZipId, nextModuleId);
      setRoomDataMap((prev) => {
        const cur = prev[selectedRoom.id];
        if (!cur) return prev;
        return {
          ...prev,
          [selectedRoom.id]: {
            ...cur,
            zipLessons: cur.zipLessons.map((z) =>
              z.docId === zip.docId ? { ...z, moduleId: nextModuleId } : z
            ),
          },
        };
      });
      setStatusNotice('Leçon ZIP déplacée.');
    } catch (err) {
      setStatusError('Impossible de déplacer cette leçon ZIP.');
      handleFirestoreError(
        err,
        OperationType.UPDATE,
        `rooms/${selectedRoom.id}/zipLessons/${safeZipId}`
      );
    } finally {
      setBusyKey('');
    }
  };

  const handleDeleteZipLesson = async (zip: AdminZipLesson) => {
    if (!selectedRoom) return;
    const safeZipId = zip.zipId || zip.docId;
    const key = `del-zip:${safeZipId}`;
    if (!requireTwoClick(key)) return;

    setBusyKey(key);
    try {
      await deleteZipLessonFromRoom(selectedRoom.id, safeZipId);
      await deleteZipLesson(safeZipId, selectedRoom.id).catch(() => {});
      setRoomDataMap((prev) => {
        const cur = prev[selectedRoom.id];
        if (!cur) return prev;
        return {
          ...prev,
          [selectedRoom.id]: {
            ...cur,
            zipLessons: cur.zipLessons.filter((z) => z.docId !== zip.docId),
          },
        };
      });
      setStatusNotice('Leçon ZIP supprimée du salon.');
    } catch (err) {
      setStatusError('Impossible de supprimer cette leçon ZIP.');
      handleFirestoreError(
        err,
        OperationType.DELETE,
        `rooms/${selectedRoom.id}/zipLessons/${safeZipId}`
      );
    } finally {
      setBusyKey('');
    }
  };

  // --- QCM & Attempts Actions ---
  const handleToggleAttempts = async (qcm: QcmDocument) => {
    if (!selectedRoom) return;
    if (expandedQcmId === qcm.id) {
      setExpandedQcmId('');
      return;
    }
    setExpandedQcmId(qcm.id);
    const cacheKey = `${selectedRoom.id}:${qcm.id}`;
    setLoadingAttemptsId(qcm.id);
    try {
      const snap = await getDocs(
        query(collection(db, 'rooms', selectedRoom.id, 'qcms', qcm.id, 'attempts'), limit(20))
      );
      const list = snap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<QcmAttemptDocument, 'id'>),
      }));
      setAttemptsByQcm((prev) => ({ ...prev, [cacheKey]: list }));
    } catch (err) {
      setStatusError('Impossible de charger les tentatives de ce QCM.');
      handleFirestoreError(
        err,
        OperationType.LIST,
        `rooms/${selectedRoom.id}/qcms/${qcm.id}/attempts`
      );
    } finally {
      setLoadingAttemptsId('');
    }
  };

  const handleResetAttempt = async (qcm: QcmDocument, attempt: QcmAttemptDocument) => {
    if (!selectedRoom) return;
    const key = `reset-att:${qcm.id}:${attempt.id}`;
    if (!requireTwoClick(key)) return;

    setBusyKey(key);
    try {
      await deleteDoc(
        doc(db, 'rooms', selectedRoom.id, 'qcms', qcm.id, 'attempts', attempt.id)
      );
      const cacheKey = `${selectedRoom.id}:${qcm.id}`;
      setAttemptsByQcm((prev) => ({
        ...prev,
        [cacheKey]: (prev[cacheKey] || []).filter((a) => a.id !== attempt.id),
      }));
      setStatusNotice(`Tentative de ${attempt.displayName} réinitialisée.`);
    } catch (err) {
      setStatusError('Impossible de réinitialiser cette tentative.');
      handleFirestoreError(
        err,
        OperationType.DELETE,
        `rooms/${selectedRoom.id}/qcms/${qcm.id}/attempts/${attempt.id}`
      );
    } finally {
      setBusyKey('');
    }
  };

  const handleDeleteQcm = async (qcm: QcmDocument) => {
    if (!selectedRoom) return;
    const key = `del-qcm:${qcm.id}`;
    if (!requireTwoClick(key)) return;

    setBusyKey(key);
    try {
      await deleteQcmCascade(selectedRoom.id, qcm.id);
      setRoomDataMap((prev) => {
        const cur = prev[selectedRoom.id];
        if (!cur) return prev;
        return {
          ...prev,
          [selectedRoom.id]: {
            ...cur,
            qcms: cur.qcms.filter((q) => q.id !== qcm.id),
          },
        };
      });
      if (expandedQcmId === qcm.id) setExpandedQcmId('');
      setStatusNotice('QCM supprimé.');
    } catch (err) {
      setStatusError('Impossible de supprimer ce QCM.');
      handleFirestoreError(err, OperationType.DELETE, `rooms/${selectedRoom.id}/qcms/${qcm.id}`);
    } finally {
      setBusyKey('');
    }
  };

  // --- Global App Settings Save ---
  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    setSettingsSavedFlag(false);
    setStatusError(null);
    try {
      const payload = {
        announcement: announcementDraft.trim().slice(0, 500),
        maintenanceMode: Boolean(maintenanceDraft),
        maintenanceMessage: (
          maintenanceMsgDraft.trim() || DEFAULT_APP_SETTINGS.maintenanceMessage
        ).slice(0, 300),
        allowNewRooms: Boolean(allowNewRoomsDraft),
        allowUploads: Boolean(appSettings.allowUploads),
        updatedBy: user.uid,
        updatedAt: serverTimestamp(),
      };
      await setDoc(doc(db, 'appSettings', 'global'), payload);
      setSettingsSavedFlag(true);
      setStatusNotice('Paramètres globaux enregistrés et appliqués.');
      window.setTimeout(() => setSettingsSavedFlag(false), 2600);
    } catch (err) {
      setStatusError('Impossible de sauvegarder les paramètres globaux.');
      handleFirestoreError(err, OperationType.WRITE, 'appSettings/global');
    } finally {
      setSavingSettings(false);
    }
  };

  const resolveLessonModuleId = (lesson: LessonDocument, mods: ModuleItem[]): string => {
    if (lesson.moduleId && mods.some((m) => m.id === lesson.moduleId)) {
      return lesson.moduleId;
    }
    const matched = mods.find(
      (m) => m.name.trim().toLowerCase() === (lesson.subject || '').trim().toLowerCase()
    );
    return matched?.id || '';
  };

  const tabs: { id: AdminSubTab; label: string; icon: typeof Shield }[] = [
    { id: 'overview', label: "Vue d'ensemble", icon: Layers },
    { id: 'users', label: `Comptes (${usersList.length})`, icon: Users },
    { id: 'content', label: 'Salons & Contenu', icon: FolderKanban },
    { id: 'settings', label: 'Contrôles', icon: Settings2 },
  ];

  return (
    <div className="space-y-6 animate-settle">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-rose-700 dark:text-rose-400">
            <span className="inline-flex items-center gap-1.5">
              <Shield className="w-3.5 h-3.5" />
              <span>Espace privé · {SUPER_ADMIN_EMAIL}</span>
            </span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-100 font-display">
            Administration
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
            Visible uniquement sur votre compte vérifié. Gérez les comptes, salons, cours, QCM et réglages globaux.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleExportSnapshot}
            disabled={loadingGlobal}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.06] rounded-xl transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Exporter JSON</span>
          </button>
          <button
            type="button"
            onClick={() => void loadGlobalData(selectedRoomId)}
            disabled={loadingGlobal || loadingRoom}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 dark:hover:bg-stone-100 disabled:opacity-60 rounded-xl transition-colors whitespace-nowrap"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${loadingGlobal || loadingRoom ? 'animate-spin' : ''}`}
            />
            <span>Actualiser</span>
          </button>
        </div>
      </div>

      {/* Feedback banners */}
      {statusError && (
        <div className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 text-red-800 dark:text-red-300 text-xs rounded-xl px-4 py-3 flex items-center justify-between gap-3">
          <span>{statusError}</span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadGlobalData(selectedRoomId)}
              className="px-2.5 py-1 font-semibold bg-red-100 hover:bg-red-200 dark:bg-red-900/40 dark:hover:bg-red-800/60 rounded-lg text-red-900 dark:text-red-200 transition-colors"
            >
              Réessayer
            </button>
            <button
              type="button"
              onClick={() => setStatusError(null)}
              aria-label="Fermer l'erreur"
              className="text-red-600 dark:text-red-300 hover:opacity-75"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {statusNotice && (
        <div className="bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-300 text-xs rounded-xl px-4 py-3 flex items-center gap-2">
          <Check className="w-3.5 h-3.5 shrink-0" />
          <span>{statusNotice}</span>
        </div>
      )}

      {/* Clean Segmented Sub-Tab Navigation */}
      <div className="overflow-x-auto pb-0.5">
        <div
          role="tablist"
          aria-label="Sections d'administration"
          className="inline-flex items-center gap-1 p-1 bg-stone-200/65 dark:bg-white/[0.06] border border-stone-200/80 dark:border-white/[0.08] rounded-xl"
        >
          {tabs.map(({ id, label, icon: Icon }) => {
            const active = subTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSubTab(id)}
                className={`min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-all whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-white dark:bg-[#161c2a] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Icon
                  className={`w-3.5 h-3.5 ${active ? 'text-rose-700 dark:text-rose-400' : ''}`}
                />
                <span className="tabular-nums">{label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* ======================== OVERVIEW TAB ======================== */}
      {subTab === 'overview' && (
        <div className="space-y-6">
          {/* Unboxed Editorial Key Numbers */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-5 border-y border-stone-200/90 dark:border-white/[0.08] py-5">
            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Comptes inscrits
              </div>
              <div className="mt-1 text-3xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100">
                {usersList.length}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                Profils vérifiés
              </div>
            </div>

            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Salons actifs
              </div>
              <div className="mt-1 text-3xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100">
                {roomsList.length}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                {roomsList.reduce((acc, r) => acc + r.memberUids.length, 0)} accès attribués
              </div>
            </div>

            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Cours ({selectedRoom ? selectedRoom.code : 'salon'})
              </div>
              <div className="mt-1 text-3xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100">
                {activeStats.lessonsCount}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                {activeStats.mindMaps} schémas · {activeStats.podcasts} podcasts
              </div>
            </div>

            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                QCM & Volume
              </div>
              <div className="mt-1 text-3xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100">
                {activeStats.qcmsCount}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                {activeStats.totalQuestions} questions · {formatSizeKb(activeStats.totalBytes)}
              </div>
            </div>
          </div>

          {/* Quick Global Rules Summary Row */}
          <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Règles globales actuelles
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                Maintenance :{' '}
                <span
                  className={
                    appSettings.maintenanceMode
                      ? 'font-semibold text-amber-700 dark:text-amber-400'
                      : 'text-slate-700 dark:text-slate-300'
                  }
                >
                  {appSettings.maintenanceMode ? 'Activée' : 'Désactivée'}
                </span>
                {' · '}Nouveaux salons :{' '}
                <span className="text-slate-700 dark:text-slate-300">
                  {appSettings.allowNewRooms ? 'Autorisés' : 'Verrouillés'}
                </span>
                {appSettings.announcement.trim() ? ' · Annonce affichée' : ''}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSubTab('settings')}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-xl transition-colors shrink-0 self-start sm:self-center"
            >
              <Settings2 className="w-3.5 h-3.5" />
              <span>Modifier</span>
            </button>
          </div>

          {/* All Rooms Directory */}
          <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-stone-100 dark:border-white/[0.06] flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Tous les salons d&apos;étude
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                  {lastRefreshedAt
                    ? `Mis à jour à ${formatDateTime(lastRefreshedAt)}`
                    : 'Chargement à la demande'}
                </p>
              </div>
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400 tabular-nums">
                {roomsList.length} salon{roomsList.length > 1 ? 's' : ''}
              </span>
            </div>

            {loadingGlobal && roomsList.length === 0 ? (
              <div className="p-10 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Chargement des salons...</span>
              </div>
            ) : roomsList.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
                Aucun salon enregistré pour le moment.
              </div>
            ) : (
              <div className="divide-y divide-stone-100 dark:divide-white/[0.06]">
                {roomsList.map((r) => {
                  const owner = userByUid.get(r.ownerId);
                  const isCurrent = r.id === currentRoomId;
                  const isInspected = r.id === selectedRoomId;
                  const snap = roomDataMap[r.id];
                  return (
                    <div
                      key={r.id}
                      className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-stone-50/70 dark:hover:bg-white/[0.02] transition-colors"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                            {r.name}
                          </span>
                          {isCurrent && (
                            <span className="text-[11px] font-semibold text-rose-700 dark:text-rose-400 shrink-0">
                              · Actif
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                          <button
                            type="button"
                            onClick={() => void handleCopyCode(r.code)}
                            className="inline-flex items-center gap-1 font-mono text-slate-700 dark:text-slate-300 hover:text-rose-700 dark:hover:text-rose-400 transition-colors"
                            title="Copier le code du salon"
                          >
                            <span>{r.code}</span>
                            {copiedCode === r.code ? (
                              <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                            ) : (
                              <Copy className="w-3 h-3 opacity-60" />
                            )}
                          </button>
                          <span>·</span>
                          <span>{r.memberUids.length}/5 membres</span>
                          <span>·</span>
                          <span>
                            Créé par {owner?.displayName || owner?.email || r.ownerId.slice(0, 8)}
                          </span>
                          {snap && (
                            <>
                              <span>·</span>
                              <span>
                                {snap.lessons.length + snap.zipLessons.length} cours ·{' '}
                                {snap.qcms.length +
                                  snap.zipLessons.filter((z) => (z.questions?.length || 0) > 0)
                                    .length}{' '}
                                QCM
                              </span>
                            </>
                          )}
                          <span>·</span>
                          <span>Modifié {formatDateShort(r.updatedAt)}</span>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleSelectRoomToInspect(r.id, true)}
                          className={`min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-xl border transition-colors whitespace-nowrap ${
                            isInspected
                              ? 'border-stone-300 dark:border-white/[0.2] bg-stone-100 dark:bg-white/[0.08] text-slate-900 dark:text-slate-100'
                              : 'border-stone-200 dark:border-white/[0.1] text-slate-700 dark:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.06]'
                          }`}
                        >
                          <FolderKanban className="w-3.5 h-3.5" />
                          <span>Gérer</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onJumpToRoom(r.id)}
                          className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors whitespace-nowrap"
                        >
                          <span>Ouvrir</span>
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ======================== USERS TAB ======================== */}
      {subTab === 'users' && (
        <div className="space-y-4">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={userSearch}
              onChange={(e) => setUserSearch(e.target.value)}
              placeholder="Rechercher un compte par nom, email ou salon..."
              maxLength={120}
              className="w-full min-h-[42px] pl-10 pr-4 py-2 text-sm bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 border border-stone-200/90 dark:border-white/[0.08] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
            />
          </div>

          <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-stone-100 dark:border-white/[0.06] flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Comptes enregistrés
              </h2>
              <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {filteredUsers.length} sur {usersList.length}
              </span>
            </div>

            {loadingGlobal && usersList.length === 0 ? (
              <div className="p-10 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Chargement des comptes...</span>
              </div>
            ) : filteredUsers.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
                Aucun compte ne correspond à votre recherche.
              </div>
            ) : (
              <div className="divide-y divide-stone-100 dark:divide-white/[0.06]">
                {filteredUsers.map((u) => {
                  const isOwnerAdmin =
                    (u.email || '').trim().toLowerCase() === SUPER_ADMIN_EMAIL;
                  const memberRooms = roomsList.filter((r) => r.memberUids.includes(u.uid));
                  const activeRoom = u.activeRoomId ? roomById.get(u.activeRoomId) : null;
                  const initial = (u.displayName || u.email || '?').trim().charAt(0).toUpperCase();
                  return (
                    <div
                      key={u.id}
                      className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`w-10 h-10 rounded-xl flex items-center justify-center text-sm font-bold shrink-0 ${
                            isOwnerAdmin
                              ? 'bg-rose-700 text-white'
                              : 'bg-stone-100 dark:bg-white/[0.08] text-slate-700 dark:text-slate-200'
                          }`}
                        >
                          {initial}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                              {u.displayName || 'Étudiant'}
                            </span>
                            <span
                              className={`text-[11px] font-semibold shrink-0 ${
                                isOwnerAdmin
                                  ? 'text-rose-700 dark:text-rose-400'
                                  : 'text-slate-400 dark:text-slate-500'
                              }`}
                            >
                              {isOwnerAdmin ? 'Admin' : 'Étudiant'}
                            </span>
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                            {u.email}
                          </div>
                        </div>
                      </div>

                      <div className="text-xs text-slate-500 dark:text-slate-400 sm:text-right space-y-0.5 tabular-nums shrink-0 pl-13 sm:pl-0">
                        <div>
                          {activeRoom
                            ? `Salon : ${activeRoom.name}`
                            : memberRooms.length > 0
                              ? `${memberRooms.length} salon${memberRooms.length > 1 ? 's' : ''}`
                              : 'Aucun salon actif'}
                        </div>
                        <div className="text-[11px] text-slate-400 dark:text-slate-500">
                          Inscrit {formatDateShort(u.createdAt)} · Vu {formatDateTime(u.updatedAt)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ======================== CONTENT TAB ======================== */}
      {subTab === 'content' && (
        <div className="space-y-5">
          {/* Room Picker Bar */}
          <div className="flex flex-col sm:flex-row sm:items-center gap-3">
            <div className="flex-1 min-w-0">
              <label htmlFor="admin-room-select" className="sr-only">
                Sélectionner un salon
              </label>
              <select
                id="admin-room-select"
                value={selectedRoomId}
                onChange={(e) => void handleSelectRoomToInspect(e.target.value)}
                className="w-full min-h-[42px] px-3.5 py-2 text-sm font-medium bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 border border-stone-200/90 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
              >
                {roomsList.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} ({r.code}) — {r.memberUids.length} membre
                    {r.memberUids.length > 1 ? 's' : ''}
                  </option>
                ))}
              </select>
            </div>
            {selectedRoom && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void loadRoomContents(selectedRoom.id)}
                  disabled={loadingRoom}
                  className="min-h-[42px] px-3.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.06] rounded-xl inline-flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingRoom ? 'animate-spin' : ''}`} />
                  <span>Recharger</span>
                </button>
                <button
                  type="button"
                  onClick={() => onJumpToRoom(selectedRoom.id)}
                  className="min-h-[42px] px-3.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl inline-flex items-center gap-1.5"
                >
                  <span>Ouvrir</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>

          {!selectedRoom ? (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-10 text-center text-xs text-slate-500 dark:text-slate-400">
              Sélectionnez un salon pour gérer son contenu.
            </div>
          ) : (
            <>
              {/* Room Management Card */}
              <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  {editingRoomName ? (
                    <form
                      onSubmit={handleSaveRoomName}
                      className="flex-1 flex items-center gap-2 min-w-0"
                    >
                      <input
                        type="text"
                        value={roomNameDraft}
                        onChange={(e) => setRoomNameDraft(e.target.value)}
                        maxLength={120}
                        required
                        autoFocus
                        className="flex-1 min-w-0 min-h-[38px] px-3 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-rose-400 dark:border-rose-600 rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                      />
                      <button
                        type="submit"
                        className="min-h-[38px] px-3 bg-rose-700 hover:bg-rose-800 text-white text-xs font-semibold rounded-xl inline-flex items-center gap-1"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingRoomName(false);
                          setRoomNameDraft(selectedRoom.name);
                        }}
                        className="min-h-[38px] px-2.5 border border-stone-200 dark:border-white/[0.1] text-slate-500 rounded-xl"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </form>
                  ) : (
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h2 className="text-base font-bold font-display text-slate-900 dark:text-slate-100 truncate">
                          {selectedRoom.name}
                        </h2>
                        <button
                          type="button"
                          onClick={() => setEditingRoomName(true)}
                          aria-label="Renommer le salon"
                          className="p-1.5 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 rounded-lg"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        Code {selectedRoom.code} · {activeStats.modulesCount} modules ·{' '}
                        {activeStats.lessonsCount} cours
                        {activeStats.zipLessonsCount > 0
                          ? ` (${activeStats.zipLessonsCount} ZIP)`
                          : ''}{' '}
                        · {activeStats.qcmsCount} QCM · {formatSizeKb(activeStats.totalBytes)}
                      </p>
                    </div>
                  )}

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setShowRulesEditor((v) => !v)}
                      className="min-h-[36px] px-3 text-xs font-medium text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.06] rounded-xl inline-flex items-center gap-1.5"
                    >
                      <span>Règles</span>
                      {showRulesEditor ? (
                        <ChevronUp className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleDeleteRoomCascade(selectedRoom)}
                      disabled={busyKey === `del-room:${selectedRoom.id}`}
                      className={`min-h-[36px] px-3 text-xs font-semibold rounded-xl inline-flex items-center gap-1.5 transition-colors ${
                        confirmKey === `del-room:${selectedRoom.id}`
                          ? 'bg-red-600 text-white'
                          : 'text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 border border-red-200/70 dark:border-red-900/50'
                      }`}
                    >
                      {busyKey === `del-room:${selectedRoom.id}` ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {confirmKey === `del-room:${selectedRoom.id}`
                          ? 'Confirmer suppression'
                          : 'Supprimer'}
                      </span>
                    </button>
                  </div>
                </div>

                {/* Members Row */}
                <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] space-y-2">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 tabular-nums">
                    Membres ({selectedRoom.memberUids.length}/5)
                  </div>
                  <div className="divide-y divide-stone-100 dark:divide-white/[0.05]">
                    {selectedRoom.memberUids.map((uid) => {
                      const mem = selectedSnapshot?.members.find((m) => m.uid === uid);
                      const profile = userByUid.get(uid);
                      const isOwner = uid === selectedRoom.ownerId;
                      const kickKey = `kick:${selectedRoom.id}:${uid}`;
                      const isConfirmKick = confirmKey === kickKey;
                      return (
                        <div
                          key={uid}
                          className="py-2 flex items-center justify-between gap-3 text-xs"
                        >
                          <div className="min-w-0">
                            <span className="font-semibold text-slate-900 dark:text-slate-100">
                              {mem?.displayName || profile?.displayName || uid.slice(0, 12)}
                            </span>
                            {profile?.email && (
                              <span className="text-slate-500 dark:text-slate-400 ml-2">
                                {profile.email}
                              </span>
                            )}
                            <span className="text-slate-400 dark:text-slate-500 ml-2">
                              · {isOwner ? 'Propriétaire' : 'Partenaire'}
                            </span>
                          </div>
                          {!isOwner && (
                            <button
                              type="button"
                              onClick={() => void handleRemoveMember(selectedRoom, uid)}
                              disabled={busyKey === kickKey}
                              className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 transition-colors shrink-0 ${
                                isConfirmKick
                                  ? 'bg-red-600 text-white'
                                  : 'text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                              }`}
                            >
                              <UserMinus className="w-3 h-3" />
                              <span>{isConfirmKick ? 'Confirmer' : 'Retirer'}</span>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Collapsible Room Rules Editor */}
                {showRulesEditor && (
                  <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] space-y-2.5">
                    <div className="flex items-center justify-between">
                      <label
                        htmlFor="admin-room-rules"
                        className="text-xs font-semibold text-slate-800 dark:text-slate-200"
                      >
                        Règles de rédaction du salon
                      </label>
                      <span className="text-[11px] text-slate-400 tabular-nums">
                        {rulesDraft.length}/15000
                      </span>
                    </div>
                    <textarea
                      id="admin-room-rules"
                      rows={6}
                      value={rulesDraft}
                      onChange={(e) => setRulesDraft(e.target.value)}
                      maxLength={15000}
                      className="w-full px-3.5 py-2.5 text-xs font-mono bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowRulesEditor(false)}
                        className="min-h-[36px] px-3 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                      >
                        Annuler
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSaveRoomRules()}
                        disabled={busyKey === `room-rules:${selectedRoom.id}`}
                        className="min-h-[36px] px-4 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl inline-flex items-center gap-1.5"
                      >
                        <Save className="w-3.5 h-3.5" />
                        <span>Enregistrer</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Inner Sub-Filter: Cours | Modules | QCM */}
              <div className="flex items-center justify-between gap-3 border-b border-stone-200/90 dark:border-white/[0.08]">
                <div className="flex items-center gap-6 text-xs sm:text-sm font-medium">
                  {(
                    [
                      {
                        id: 'lessons' as ContentFilter,
                        label: `Cours (${activeStats.lessonsCount})`,
                        icon: FileText,
                      },
                      {
                        id: 'modules' as ContentFilter,
                        label: `Modules (${activeStats.modulesCount})`,
                        icon: BookOpen,
                      },
                      {
                        id: 'qcms' as ContentFilter,
                        label: `QCM & Notes (${activeStats.qcmsCount})`,
                        icon: CheckSquare,
                      },
                    ] as const
                  ).map(({ id, label, icon: Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setContentFilter(id)}
                      className={`py-2.5 border-b-2 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap tabular-nums ${
                        contentFilter === id
                          ? 'border-rose-700 dark:border-rose-400 text-slate-900 dark:text-slate-100 font-semibold'
                          : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {loadingRoom && !selectedSnapshot ? (
                <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-10 flex items-center justify-center gap-2 text-xs text-slate-500">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Chargement du salon...</span>
                </div>
              ) : selectedSnapshot ? (
                <>
                  {/* ---- LESSONS LIST ---- */}
                  {contentFilter === 'lessons' && (
                    <div className="space-y-3">
                      <div className="relative">
                        <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          value={lessonSearch}
                          onChange={(e) => setLessonSearch(e.target.value)}
                          placeholder="Filtrer les cours par titre, module, auteur ou fichier..."
                          maxLength={120}
                          className="w-full min-h-[40px] pl-10 pr-4 py-2 text-xs sm:text-sm bg-white dark:bg-[#121722] text-slate-900 dark:text-slate-100 border border-stone-200/90 dark:border-white/[0.08] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                        />
                      </div>

                      {filteredLessons.length === 0 && filteredZipLessons.length === 0 ? (
                        <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-10 text-center text-xs text-slate-500 dark:text-slate-400">
                          Aucun cours trouvé dans ce salon.
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {filteredZipLessons.map((zip) => {
                            const safeZipId = zip.zipId || zip.docId;
                            const resolvedModId =
                              zip.moduleId &&
                              selectedSnapshot.modules.some((m) => m.id === zip.moduleId)
                                ? zip.moduleId
                                : '';
                            const delKey = `del-zip:${safeZipId}`;
                            const isConfirmDel = confirmKey === delKey;
                            return (
                              <div
                                key={`zip-${zip.docId}`}
                                className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                              >
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <FileArchive className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400 shrink-0" />
                                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                                      {zip.titre}
                                    </span>
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                    ZIP · {zip.matiere}
                                    {zip.creatorName ? ` · par ${zip.creatorName}` : ''} ·{' '}
                                    {zip.schemas?.length || 0} schéma
                                    {(zip.schemas?.length || 0) > 1 ? 's' : ''} ·{' '}
                                    {zip.questions?.length || 0} QCM ·{' '}
                                    {formatSizeKb(zip.pdfByteLength || 0)}
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 shrink-0">
                                  <select
                                    aria-label="Déplacer la leçon ZIP vers un module"
                                    value={resolvedModId}
                                    onChange={(e) =>
                                      void handleMoveZipLesson(zip, e.target.value)
                                    }
                                    disabled={busyKey === `move-zip:${safeZipId}`}
                                    className="min-h-[36px] max-w-[200px] px-2.5 py-1 text-xs bg-stone-50 dark:bg-[#0b0e14] text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                                  >
                                    <option value="">Autres cours</option>
                                    {selectedSnapshot.modules.map((m) => (
                                      <option key={m.id} value={m.id}>
                                        {splitModuleTitle(m.name).title}
                                      </option>
                                    ))}
                                  </select>

                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteZipLesson(zip)}
                                    disabled={busyKey === delKey}
                                    aria-label="Supprimer la leçon ZIP"
                                    className={`min-h-[36px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-xl transition-colors ${
                                      isConfirmDel
                                        ? 'px-3 bg-red-600 text-white'
                                        : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                    }`}
                                  >
                                    {busyKey === delKey ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : isConfirmDel ? (
                                      <>
                                        <Check className="w-3.5 h-3.5" />
                                        <span>Confirmer</span>
                                      </>
                                    ) : (
                                      <Trash2 className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                          {filteredLessons.map((lesson) => {
                            const resolvedModId = resolveLessonModuleId(
                              lesson,
                              selectedSnapshot.modules
                            );
                            const sizeKb = formatSizeKb(
                              getUtf8ByteLength(lesson.cahierData || {})
                            );
                            const linkedQcmCount = selectedSnapshot.qcms.filter(
                              (q) => q.lessonId === lesson.id
                            ).length;
                            const delKey = `del-les:${lesson.id}`;
                            const isConfirmDel = confirmKey === delKey;
                            const isEditing = editingLessonId === lesson.id;

                            return (
                              <div
                                key={lesson.id}
                                className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                              >
                                <div className="min-w-0 flex-1 space-y-1">
                                  {isEditing ? (
                                    <form
                                      onSubmit={(e) => {
                                        e.preventDefault();
                                        void handleRenameLesson(lesson);
                                      }}
                                      className="flex items-center gap-2"
                                    >
                                      <input
                                        type="text"
                                        value={editingLessonTitle}
                                        onChange={(e) => setEditingLessonTitle(e.target.value)}
                                        maxLength={200}
                                        autoFocus
                                        className="flex-1 min-w-0 min-h-[36px] px-3 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-rose-400 rounded-xl focus:outline-none"
                                      />
                                      <button
                                        type="submit"
                                        className="min-h-[36px] px-2.5 bg-rose-700 text-white rounded-xl"
                                      >
                                        <Check className="w-3.5 h-3.5" />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setEditingLessonId('')}
                                        className="min-h-[36px] px-2.5 border border-stone-200 dark:border-white/[0.1] text-slate-500 rounded-xl"
                                      >
                                        <X className="w-3.5 h-3.5" />
                                      </button>
                                    </form>
                                  ) : (
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                                        {lesson.title}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingLessonId(lesson.id);
                                          setEditingLessonTitle(lesson.title);
                                        }}
                                        aria-label="Renommer le cours"
                                        className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 rounded-lg shrink-0"
                                      >
                                        <Pencil className="w-3 h-3" />
                                      </button>
                                    </div>
                                  )}
                                  <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                    {lesson.fileType.toUpperCase()} · par {lesson.creatorName} ·{' '}
                                    {lesson.sourceStats?.pagesOrSlides || 0} pages ·{' '}
                                    {lesson.cahierData?.sections?.length || 0} sections · {sizeKb}
                                    {linkedQcmCount > 0 ? ` · ${linkedQcmCount} QCM` : ''}
                                    {lesson.cahierData?.mindMap ? ' · Schéma' : ''}
                                    {lesson.cahierData?.podcast ? ' · Podcast' : ''}
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 shrink-0">
                                  <select
                                    aria-label="Déplacer vers un module"
                                    value={resolvedModId}
                                    onChange={(e) =>
                                      void handleMoveLesson(lesson, e.target.value)
                                    }
                                    disabled={busyKey === `move-les:${lesson.id}`}
                                    className="min-h-[36px] max-w-[200px] px-2.5 py-1 text-xs bg-stone-50 dark:bg-[#0b0e14] text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                                  >
                                    <option value="">Autres cours</option>
                                    {selectedSnapshot.modules.map((m) => (
                                      <option key={m.id} value={m.id}>
                                        {splitModuleTitle(m.name).title}
                                      </option>
                                    ))}
                                  </select>

                                  <button
                                    type="button"
                                    onClick={() =>
                                      onJumpToRoom(
                                        selectedRoom.id,
                                        resolvedModId || '__other__',
                                        lesson.id
                                      )
                                    }
                                    className="min-h-[36px] px-3 text-xs font-semibold text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl inline-flex items-center gap-1"
                                  >
                                    <span>Ouvrir</span>
                                    <ArrowUpRight className="w-3.5 h-3.5" />
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteLessonCascade(lesson)}
                                    disabled={busyKey === delKey}
                                    aria-label="Supprimer le cours"
                                    className={`min-h-[36px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-xl transition-colors ${
                                      isConfirmDel
                                        ? 'px-3 bg-red-600 text-white'
                                        : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                    }`}
                                  >
                                    {busyKey === delKey ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : isConfirmDel ? (
                                      <>
                                        <Check className="w-3.5 h-3.5" />
                                        <span>Confirmer</span>
                                      </>
                                    ) : (
                                      <Trash2 className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* ---- MODULES LIST ---- */}
                  {contentFilter === 'modules' && (
                    <div className="space-y-3">
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => setShowAddModule((v) => !v)}
                          className="min-h-[36px] px-3.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl inline-flex items-center gap-1.5"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Nouveau module</span>
                        </button>
                      </div>

                      {showAddModule && (
                        <form
                          onSubmit={handleAddModule}
                          className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 space-y-3"
                        >
                          <input
                            type="text"
                            value={newModName}
                            onChange={(e) => setNewModName(e.target.value)}
                            placeholder="Ex : IPS1 - Pharmacologie générale"
                            maxLength={160}
                            required
                            autoFocus
                            className="w-full min-h-[40px] px-3.5 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                          />
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex items-center gap-2">
                              {MODULE_COLOR_OPTIONS.map((opt) => (
                                <button
                                  key={opt.key}
                                  type="button"
                                  onClick={() => setNewModColor(opt.key)}
                                  title={opt.label}
                                  aria-label={opt.label}
                                  className={`w-6 h-6 rounded-full ${opt.dotClass} transition-transform ${
                                    newModColor === opt.key
                                      ? 'ring-2 ring-offset-2 ring-slate-900 dark:ring-white dark:ring-offset-[#121722] scale-110'
                                      : 'opacity-70 hover:opacity-100'
                                  }`}
                                />
                              ))}
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => setShowAddModule(false)}
                                className="min-h-[34px] px-3 text-xs text-slate-500"
                              >
                                Annuler
                              </button>
                              <button
                                type="submit"
                                disabled={busyKey === `add-mod:${selectedRoom.id}`}
                                className="min-h-[34px] px-3.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-xl"
                              >
                                Ajouter
                              </button>
                            </div>
                          </div>
                        </form>
                      )}

                      <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl divide-y divide-stone-100 dark:divide-white/[0.06]">
                        {selectedSnapshot.modules.map((mod) => {
                          const count =
                            selectedSnapshot.lessons.filter(
                              (l) => resolveLessonModuleId(l, selectedSnapshot.modules) === mod.id
                            ).length +
                            selectedSnapshot.zipLessons.filter((z) => z.moduleId === mod.id).length;
                          const colorMeta =
                            MODULE_COLOR_OPTIONS.find((c) => c.key === mod.color) ||
                            MODULE_COLOR_OPTIONS[0];
                          const isEditing = editingModId === mod.id;
                          const delKey = `del-mod:${mod.id}`;
                          const isConfirmDel = confirmKey === delKey;

                          return (
                            <div
                              key={mod.id}
                              className="px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                            >
                              {isEditing ? (
                                <form
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    void handleSaveModule(mod);
                                  }}
                                  className="flex-1 space-y-2.5"
                                >
                                  <input
                                    type="text"
                                    value={editingModName}
                                    onChange={(e) => setEditingModName(e.target.value)}
                                    maxLength={160}
                                    autoFocus
                                    className="w-full min-h-[36px] px-3 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-rose-400 rounded-xl focus:outline-none"
                                  />
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-1.5">
                                      {MODULE_COLOR_OPTIONS.map((opt) => (
                                        <button
                                          key={opt.key}
                                          type="button"
                                          onClick={() => setEditingModColor(opt.key)}
                                          title={opt.label}
                                          className={`w-5 h-5 rounded-full ${opt.dotClass} ${
                                            editingModColor === opt.key
                                              ? 'ring-2 ring-offset-2 ring-slate-900 dark:ring-white dark:ring-offset-[#121722]'
                                              : 'opacity-65 hover:opacity-100'
                                          }`}
                                        />
                                      ))}
                                    </div>
                                    <div className="flex items-center gap-1.5">
                                      <button
                                        type="submit"
                                        className="min-h-[32px] px-3 text-xs font-semibold text-white bg-rose-700 rounded-lg"
                                      >
                                        Valider
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setEditingModId('')}
                                        className="min-h-[32px] px-2.5 text-xs text-slate-500 border border-stone-200 dark:border-white/[0.1] rounded-lg"
                                      >
                                        Annuler
                                      </button>
                                    </div>
                                  </div>
                                </form>
                              ) : (
                                <>
                                  <div className="flex items-center gap-3 min-w-0">
                                    <span
                                      className={`w-2.5 h-2.5 rounded-full shrink-0 ${colorMeta.dotClass}`}
                                    />
                                    <div className="min-w-0">
                                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                                        {mod.name}
                                      </div>
                                      <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                                        {count} cours · Thème {colorMeta.label} · Ordre {mod.order}
                                      </div>
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingModId(mod.id);
                                        setEditingModName(mod.name);
                                        setEditingModColor(mod.color);
                                      }}
                                      aria-label="Modifier le module"
                                      className="w-9 h-9 inline-flex items-center justify-center text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl"
                                    >
                                      <Pencil className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleDeleteModule(mod)}
                                      disabled={busyKey === delKey}
                                      aria-label="Supprimer le module"
                                      className={`min-h-[36px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-xl transition-colors ${
                                        isConfirmDel
                                          ? 'px-3 bg-red-600 text-white'
                                          : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                      }`}
                                    >
                                      {isConfirmDel ? (
                                        <>
                                          <Check className="w-3.5 h-3.5" />
                                          <span>Confirmer</span>
                                        </>
                                      ) : (
                                        <Trash2 className="w-3.5 h-3.5" />
                                      )}
                                    </button>
                                  </div>
                                </>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* ---- QCMS & ATTEMPTS LIST ---- */}
                  {contentFilter === 'qcms' && (
                    <div className="space-y-2.5">
                      {selectedSnapshot.qcms.length === 0 ? (
                        <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-10 text-center text-xs text-slate-500 dark:text-slate-400">
                          Aucun QCM généré dans ce salon.
                        </div>
                      ) : (
                        selectedSnapshot.qcms.map((qcm) => {
                          const isExpanded = expandedQcmId === qcm.id;
                          const cacheKey = `${selectedRoom.id}:${qcm.id}`;
                          const attempts = attemptsByQcm[cacheKey] || [];
                          const delKey = `del-qcm:${qcm.id}`;
                          const isConfirmDel = confirmKey === delKey;

                          return (
                            <div
                              key={qcm.id}
                              className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl overflow-hidden"
                            >
                              <div className="px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                <div className="min-w-0 space-y-0.5">
                                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                                    {qcm.title}
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
                                    {qcm.lessonTitle} · {qcm.questions?.length || qcm.count} Q ·{' '}
                                    {DIFFICULTY_LABELS[qcm.difficulty] || qcm.difficulty} ·{' '}
                                    {FORMAT_LABELS[qcm.format] || qcm.format} · par{' '}
                                    {qcm.creatorName}
                                  </div>
                                </div>

                                <div className="flex items-center gap-2 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => void handleToggleAttempts(qcm)}
                                    className="min-h-[36px] px-3 text-xs font-semibold text-slate-700 dark:text-slate-200 border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.06] rounded-xl inline-flex items-center gap-1.5"
                                  >
                                    <span>Notes</span>
                                    {isExpanded ? (
                                      <ChevronUp className="w-3.5 h-3.5" />
                                    ) : (
                                      <ChevronDown className="w-3.5 h-3.5" />
                                    )}
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteQcm(qcm)}
                                    disabled={busyKey === delKey}
                                    aria-label="Supprimer le QCM"
                                    className={`min-h-[36px] inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-xl transition-colors ${
                                      isConfirmDel
                                        ? 'px-3 bg-red-600 text-white'
                                        : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                    }`}
                                  >
                                    {busyKey === delKey ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : isConfirmDel ? (
                                      <>
                                        <Check className="w-3.5 h-3.5" />
                                        <span>Confirmer</span>
                                      </>
                                    ) : (
                                      <Trash2 className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                </div>
                              </div>

                              {isExpanded && (
                                <div className="px-4 py-3 bg-stone-50/70 dark:bg-white/[0.02] border-t border-stone-100 dark:border-white/[0.06]">
                                  {loadingAttemptsId === qcm.id ? (
                                    <div className="py-2 inline-flex items-center gap-2 text-xs text-slate-500">
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      <span>Chargement des notes...</span>
                                    </div>
                                  ) : attempts.length === 0 ? (
                                    <div className="py-1 text-xs text-slate-500 dark:text-slate-400">
                                      Aucune tentative enregistrée pour ce QCM.
                                    </div>
                                  ) : (
                                    <div className="divide-y divide-stone-200/70 dark:divide-white/[0.06]">
                                      {attempts.map((att) => {
                                        const answeredCount = Object.values(att.answers || {}).filter(
                                          (arr) => Array.isArray(arr) && arr.length > 0
                                        ).length;
                                        const note20 =
                                          att.totalQuestions > 0
                                            ? Math.round(
                                                (att.score / att.totalQuestions) * 20 * 10
                                              ) / 10
                                            : 0;
                                        const resetKey = `reset-att:${qcm.id}:${att.id}`;
                                        const isConfirmReset = confirmKey === resetKey;

                                        return (
                                          <div
                                            key={att.id}
                                            className="py-2 flex items-center justify-between gap-3 text-xs"
                                          >
                                            <div className="min-w-0 tabular-nums">
                                              <span className="font-semibold text-slate-900 dark:text-slate-100">
                                                {att.displayName}
                                              </span>
                                              <span className="text-slate-500 dark:text-slate-400 ml-2">
                                                {att.submitted
                                                  ? `${note20}/20 (${att.score}/${att.totalQuestions}) · Soumis`
                                                  : `En cours (${answeredCount}/${att.totalQuestions} réponses)`}
                                              </span>
                                              <span className="text-slate-400 dark:text-slate-500 ml-2">
                                                · {formatDateTime(att.updatedAt)}
                                              </span>
                                            </div>
                                            <button
                                              type="button"
                                              onClick={() => void handleResetAttempt(qcm, att)}
                                              disabled={busyKey === resetKey}
                                              className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 transition-colors shrink-0 ${
                                                isConfirmReset
                                                  ? 'bg-red-600 text-white'
                                                  : 'text-slate-600 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                              }`}
                                            >
                                              <RotateCcw className="w-3 h-3" />
                                              <span>
                                                {isConfirmReset ? 'Confirmer' : 'Réinitialiser'}
                                              </span>
                                            </button>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </>
              ) : null}
            </>
          )}
        </div>
      )}

      {/* ======================== SETTINGS TAB ======================== */}
      {subTab === 'settings' && (
        <form onSubmit={handleSaveSettings} className="space-y-5 max-w-2xl">
          {/* Announcement Banner Control */}
          <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <Megaphone className="w-4 h-4 text-rose-700 dark:text-rose-400 shrink-0" />
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Annonce globale
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Bandeau discret affiché en haut de l&apos;application pour tous les comptes (laissez vide pour masquer).
                  </p>
                </div>
              </div>
              {announcementDraft.trim() && (
                <button
                  type="button"
                  onClick={() => setAnnouncementDraft('')}
                  className="text-xs font-medium text-slate-500 hover:text-rose-700 dark:hover:text-rose-400 shrink-0"
                >
                  Effacer
                </button>
              )}
            </div>

            <textarea
              rows={2}
              dir="auto"
              value={announcementDraft}
              onChange={(e) => setAnnouncementDraft(e.target.value)}
              maxLength={500}
              placeholder="Ex : Examen d'anatomie vendredi à 9h · Bon courage !"
              className="w-full px-3.5 py-2.5 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
            />
            <div className="flex items-center justify-between text-[11px] text-slate-400 tabular-nums">
              <span>Français ou Darija accepté</span>
              <span>{announcementDraft.length}/500</span>
            </div>
          </div>

          {/* Access Locks & Maintenance */}
          <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl divide-y divide-stone-100 dark:divide-white/[0.06]">
            {/* Maintenance Toggle */}
            <div className="p-5 space-y-3">
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-start gap-2.5 min-w-0">
                  <Wrench className="w-4 h-4 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
                  <div>
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Mode maintenance
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Met en pause l&apos;accès pour les autres comptes. Votre compte admin garde toujours l&apos;accès complet.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={maintenanceDraft}
                  onClick={() => setMaintenanceDraft((v) => !v)}
                  className={`relative w-11 h-6 rounded-full transition-colors shrink-0 ${
                    maintenanceDraft ? 'bg-amber-600' : 'bg-stone-300 dark:bg-white/[0.15]'
                  }`}
                >
                  <span
                    className={`block w-4 h-4 bg-white rounded-full shadow-xs transition-transform ${
                      maintenanceDraft ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              {maintenanceDraft && (
                <div className="pl-6 space-y-1.5">
                  <label
                    htmlFor="admin-maintenance-msg"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-300"
                  >
                    Message affiché aux étudiants
                  </label>
                  <input
                    id="admin-maintenance-msg"
                    type="text"
                    dir="auto"
                    value={maintenanceMsgDraft}
                    onChange={(e) => setMaintenanceMsgDraft(e.target.value)}
                    maxLength={300}
                    className="w-full min-h-[40px] px-3.5 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                  />
                </div>
              )}
            </div>

            {/* Allow New Rooms */}
            <div className="p-5 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Autoriser la création de nouveaux salons
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Bloqué côté serveur lorsque désactivé (rejoindre avec un code reste possible).
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={allowNewRoomsDraft}
                onClick={() => setAllowNewRoomsDraft((v) => !v)}
                className={`relative w-11 h-6 rounded-full transition-colors shrink-0 ${
                  allowNewRoomsDraft ? 'bg-rose-700' : 'bg-stone-300 dark:bg-white/[0.15]'
                }`}
              >
                <span
                  className={`block w-4 h-4 bg-white rounded-full shadow-xs transition-transform ${
                    allowNewRoomsDraft ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {settingsSavedFlag
                ? 'Modifications enregistrées.'
                : settingsDirty
                  ? 'Modifications non enregistrées.'
                  : appSettings.updatedAt
                    ? `Dernière sauvegarde : ${formatDateTime(appSettings.updatedAt)}`
                    : 'Configuration par défaut active.'}
            </span>
            <button
              type="submit"
              disabled={savingSettings || !settingsDirty}
              className="min-h-[42px] inline-flex items-center gap-2 px-5 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-50 rounded-xl transition-colors"
            >
              {savingSettings ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Save className="w-3.5 h-3.5" />
              )}
              <span>Enregistrer</span>
            </button>
          </div>
        </form>
      )}

      {/* Admin-only marker at bottom */}
      <div className="pt-4 mt-2 border-t border-stone-200/80 dark:border-white/[0.08] flex items-center justify-between text-[11px] text-slate-400 dark:text-slate-500">
        <span>Admin · {SUPER_ADMIN_EMAIL}</span>
      </div>
    </div>
  );
};
