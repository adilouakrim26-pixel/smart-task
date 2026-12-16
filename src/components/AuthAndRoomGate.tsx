import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Users, ArrowRight, Plus, LogIn, Loader2, ListChecks, Shield, FileArchive, Trash2, Check, RefreshCw } from 'lucide-react';
import { signInWithPopup, type User } from 'firebase/auth';
import {
  doc,
  getDoc,
  runTransaction,
  setDoc,
  updateDoc,
  serverTimestamp,
} from 'firebase/firestore';
import { auth, db, googleProvider } from '../lib/firebase';
import { reloadAppFresh } from '../lib/apiClient';
import type { ThemeMode } from '../lib/theme';
import { PWAInstallButton } from './PWAInstallButton';
import { ThemeToggle } from './ThemeToggle';
import { DEFAULT_CAHIER_RULES } from '../constants/defaultRules';
import heroCahierDesk from '../assets/images/hero_cahier_desk_1796347571127.jpg';
import appLogo from '../assets/images/app_logo_cahier_1796723859847.jpg';
import type { StudyRoom } from '../types/cahier';
import type { StoredZipLesson } from '../types/zipLesson';

interface AuthAndRoomGateProps {
  user: User | null;
  authLoading: boolean;
  existingRooms: StudyRoom[];
  initialRoomCode?: string;
  themeMode: ThemeMode;
  isDark: boolean;
  onChangeThemeMode: (next: ThemeMode) => void;
  onSelectRoom: (roomId: string) => void;
  allowNewRooms?: boolean;
  onOpenAdmin?: () => void;
  zipLessons?: StoredZipLesson[];
  onImportZip?: () => void;
  onOpenZipLesson?: (zipId: string, mode?: 'lesson' | 'quiz') => void;
  onDeleteZipLesson?: (zipId: string) => void;
}

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += chars[Math.floor(Math.random() * chars.length)];
  }
  return `CAHIER-${suffix}`;
}

export const AuthAndRoomGate: React.FC<AuthAndRoomGateProps> = ({
  user,
  authLoading,
  existingRooms,
  initialRoomCode,
  themeMode,
  isDark,
  onChangeThemeMode,
  onSelectRoom,
  allowNewRooms = true,
  onOpenAdmin,
  zipLessons = [],
  onImportZip,
  onOpenZipLesson,
  onDeleteZipLesson,
}) => {
  const [roomName, setRoomName] = useState('Notre Espace Révision');
  const [joinCode, setJoinCode] = useState(initialRoomCode || '');
  const [busy, setBusy] = useState(false);
  const [autoJoining, setAutoJoining] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [heroImgFailed, setHeroImgFailed] = useState(false);
  const [confirmDeleteZipId, setConfirmDeleteZipId] = useState('');
  const autoJoinedRef = useRef(false);

  const upsertUserActiveRoom = async (currentUser: User, roomId: string) => {
    const userRef = doc(db, 'users', currentUser.uid);
    const snap = await getDoc(userRef);
    const safeName = (currentUser.displayName || 'Étudiant').slice(0, 120);
    const safeEmail = (currentUser.email || 'user@example.com').slice(0, 200);
    if (snap.exists()) {
      await updateDoc(userRef, {
        displayName: safeName,
        email: safeEmail,
        activeRoomId: roomId,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(userRef, {
        uid: currentUser.uid,
        displayName: safeName,
        email: safeEmail,
        activeRoomId: roomId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  };

  const joinRoomByCode = async (currentUser: User, rawCode: string) => {
    const cleanCode = rawCode.replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z0-9_-]{3,32}$/.test(cleanCode)) {
      setErrorMsg('Code invalide. Exemple : CAHIER-AB12CD');
      return;
    }

    setBusy(true);
    setErrorMsg(null);

    try {
      const roomRef = doc(db, 'rooms', cleanCode);
      const roomResult = await runTransaction(db, async (tx) => {
        const snap = await tx.get(roomRef);
        if (!snap.exists()) {
          return { status: 'not_found' as const, ownerId: '' };
        }
        const data = snap.data() as StudyRoom;
        const currentMembers = Array.isArray(data.memberUids) ? data.memberUids : [];
        if (currentMembers.includes(currentUser.uid)) {
          return { status: 'already_member' as const, ownerId: data.ownerId };
        }
        if (currentMembers.length >= 5) {
          return { status: 'full' as const, ownerId: data.ownerId };
        }
        tx.update(roomRef, {
          memberUids: [...currentMembers, currentUser.uid],
          updatedAt: serverTimestamp(),
        });
        return { status: 'joined' as const, ownerId: data.ownerId };
      });

      if (roomResult.status === 'not_found') {
        setErrorMsg("Aucun salon trouvé avec ce code. Vérifiez le lien d'invitation.");
        return;
      }
      if (roomResult.status === 'full') {
        setErrorMsg('Ce salon a atteint la limite de 5 participants.');
        return;
      }

      const memberRef = doc(db, 'rooms', cleanCode, 'members', currentUser.uid);
      const memberSnap = await getDoc(memberRef).catch(() => null);
      if (!memberSnap?.exists()) {
        await setDoc(memberRef, {
          uid: currentUser.uid,
          displayName: (currentUser.displayName || 'Partenaire').slice(0, 120) || 'Partenaire',
          role: roomResult.ownerId === currentUser.uid ? 'owner' : 'partner',
          joinedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      await upsertUserActiveRoom(currentUser, cleanCode);

      if (window.location.search.includes('room=')) {
        window.history.replaceState({}, '', window.location.pathname);
      }
      onSelectRoom(cleanCode);
    } catch (err) {
      const raw = err instanceof Error ? err.message : '';
      if (raw.includes('permission-denied') || raw.includes('PERMISSION_DENIED')) {
        setErrorMsg(
          'Accès refusé : vérifiez votre connexion Google ou que le salon n’a pas atteint 5 membres.'
        );
      } else {
        setErrorMsg(raw || 'Erreur pour rejoindre le salon.');
      }
    } finally {
      setBusy(false);
      setAutoJoining(false);
    }
  };

  useEffect(() => {
    if (!user || !initialRoomCode || autoJoinedRef.current) return;
    autoJoinedRef.current = true;
    setAutoJoining(true);
    joinRoomByCode(user, initialRoomCode);
  }, [user, initialRoomCode]);

  const handleGoogleLogin = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Erreur lors de la connexion Google.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || busy || !allowNewRooms) return;
    setBusy(true);
    setErrorMsg(null);

    const code = generateRoomCode();

    try {
      await setDoc(doc(db, 'rooms', code), {
        code,
        name: roomName.trim().slice(0, 120) || 'Espace Révision',
        ownerId: user.uid,
        memberUids: [user.uid],
        customRules: DEFAULT_CAHIER_RULES,
        activeLessonId: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await setDoc(doc(db, 'rooms', code, 'members', user.uid), {
        uid: user.uid,
        displayName: (user.displayName || 'Étudiant 1').slice(0, 120),
        role: 'owner',
        joinedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await upsertUserActiveRoom(user, code);

      onSelectRoom(code);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erreur création salon.');
    } finally {
      setBusy(false);
    }
  };

  const handleJoinRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || busy) return;
    await joinRoomByCode(user, joinCode);
  };

  const topControls = (
    <header className="w-full border-b border-stone-200/80 dark:border-white/[0.07] bg-[#f7f6f3]/95 dark:bg-[#090c12]/95 backdrop-blur-sm">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
        <span className="inline-flex items-center gap-2.5 text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 font-display whitespace-nowrap shrink-0">
          <img
            src={appLogo}
            alt="Mon Cahier"
            referrerPolicy="no-referrer"
            className="w-7 h-7 rounded-lg object-cover ring-1 ring-black/10 dark:ring-white/15 shadow-xs shrink-0"
          />
          <span>Mon Cahier</span>
          <span className="px-1.5 py-0.5 rounded-md bg-rose-700/10 dark:bg-rose-400/15 text-[10.5px] font-bold tracking-wide text-rose-700 dark:text-rose-400">
            v1.9
          </span>
        </span>
        <div className="flex items-center gap-2 shrink-0">
          {onOpenAdmin && (
            <button
              type="button"
              onClick={onOpenAdmin}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-rose-700 hover:bg-rose-800 active:scale-[0.97] text-white rounded-xl transition-all whitespace-nowrap cursor-pointer"
            >
              <Shield className="w-3.5 h-3.5" strokeWidth={1.9} />
              <span>Admin</span>
            </button>
          )}
          <PWAInstallButton />
          <button
            type="button"
            onClick={() => void reloadAppFresh()}
            title="Actualiser et vérifier les mises à jour"
            aria-label="Actualiser et vérifier les mises à jour"
            className="group inline-flex items-center justify-center w-[38px] h-[38px] rounded-xl bg-white dark:bg-[#121722] hover:bg-stone-50 dark:hover:bg-white/[0.08] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-stone-200/90 dark:border-white/[0.1] shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all duration-200 active:scale-95 cursor-pointer shrink-0"
          >
            <RefreshCw className="w-4 h-4 transition-transform duration-300 group-hover:rotate-45" strokeWidth={1.85} />
          </button>
          <ThemeToggle
            mode={themeMode}
            isDark={isDark}
            onChangeMode={onChangeThemeMode}
            variant="compact"
          />
        </div>
      </div>
    </header>
  );

  if (authLoading || autoJoining) {
    return (
      <div className="min-h-dvh w-full max-w-full overflow-x-clip flex flex-col">
        {topControls}
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="inline-flex items-center gap-2.5 text-sm text-slate-600 dark:text-slate-300">
            <Loader2 className="w-4 h-4 animate-spin text-rose-700 dark:text-rose-400" />
            {autoJoining
              ? `Connexion directe au salon ${initialRoomCode}...`
              : 'Chargement de votre espace Mon Cahier...'}
          </div>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-dvh w-full max-w-full overflow-x-clip flex flex-col">
        {topControls}
        <main className="flex-1 flex items-center justify-center px-3.5 sm:px-6 py-6 sm:py-12">
          <div className="max-w-5xl w-full grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 items-stretch">
            <div className="lg:col-span-7 flex flex-col justify-between space-y-6">
              <div className="space-y-4">
                <p className="text-xs font-semibold tracking-wide text-rose-700 dark:text-rose-400">
                  {initialRoomCode
                    ? `Invitation directe · Salon ${initialRoomCode}`
                    : 'Cahier bilingue · Français & Darija'}
                </p>
                <h1 className="text-3xl sm:text-4xl font-bold text-slate-900 dark:text-slate-100 font-display leading-[1.15] tracking-tight [text-wrap:balance]">
                  {initialRoomCode
                    ? 'Connectez-vous pour rejoindre le salon partagé'
                    : 'Vos cours, schémas et QCM organisés au même endroit'}
                </h1>
                <p className="text-sm sm:text-base text-slate-600 dark:text-slate-400 leading-relaxed max-w-xl">
                  {initialRoomCode
                    ? 'Une fois connecté avec Google, vous accédez automatiquement aux mêmes modules, cahiers et QCM.'
                    : "Importez vos paquets ZIP prêts sur votre appareil ou retrouvez vos cahiers partagés, leurs schémas SVG et la banque de QCM par module."}
                </p>
              </div>

              <div className="divide-y divide-stone-200/80 dark:divide-white/[0.08] border-t border-b border-stone-200/80 dark:border-white/[0.08]">
                <div className="py-3.5 flex items-center gap-3.5">
                  <span className="w-8 h-8 rounded-xl bg-rose-700/10 dark:bg-rose-400/15 text-rose-700 dark:text-rose-400 flex items-center justify-center shrink-0">
                    <BookOpen className="w-4 h-4" strokeWidth={1.85} />
                  </span>
                  <div className="text-xs sm:text-sm text-slate-700 dark:text-slate-300">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      Lecture profonde &amp; Validation bilingue
                    </span>{' '}
                    — Schémas, tableaux et notes structurées fidèles au cours du professeur.
                  </div>
                </div>
                <div className="py-3.5 flex items-center gap-3.5">
                  <span className="w-8 h-8 rounded-xl bg-rose-700/10 dark:bg-rose-400/15 text-rose-700 dark:text-rose-400 flex items-center justify-center shrink-0">
                    <ListChecks className="w-4 h-4" strokeWidth={1.85} />
                  </span>
                  <div className="text-xs sm:text-sm text-slate-700 dark:text-slate-300">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      QCM interactifs à 4 choix
                    </span>{' '}
                    — Correction bilingue immédiate et comparaison des scores à deux.
                  </div>
                </div>
                <div className="py-3.5 flex items-center gap-3.5">
                  <span className="w-8 h-8 rounded-xl bg-rose-700/10 dark:bg-rose-400/15 text-rose-700 dark:text-rose-400 flex items-center justify-center shrink-0">
                    <Users className="w-4 h-4" strokeWidth={1.85} />
                  </span>
                  <div className="text-xs sm:text-sm text-slate-700 dark:text-slate-300">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      Salon synchronisé en direct
                    </span>{' '}
                    — Mêmes modules, mêmes cahiers et export A4 prêts à imprimer.
                  </div>
                </div>
              </div>
            </div>

            <div className="lg:col-span-5 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl overflow-hidden flex flex-col justify-between shadow-sm">
              <div className="relative aspect-[4/3] w-full bg-stone-100 dark:bg-slate-900 overflow-hidden">
                {!heroImgFailed ? (
                  <img
                    src={heroCahierDesk}
                    alt="Cahier de cours médicaux annoté à la main avec code 5 couleurs"
                    referrerPolicy="no-referrer"
                    onError={() => setHeroImgFailed(true)}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full bg-gradient-to-br from-rose-900 via-rose-800 to-slate-900 flex items-center justify-center p-6 text-white font-display text-2xl font-bold">
                    Mon Cahier
                  </div>
                )}
                <div
                  aria-hidden="true"
                  className="absolute inset-0 bg-gradient-to-t from-black/55 via-black/10 to-transparent"
                />
                <div className="absolute bottom-3.5 left-4 right-4 flex items-center justify-between text-white">
                  <span className="font-display text-base font-bold tracking-tight">
                    Cahier IPS1 · Édition Bilingue
                  </span>
                </div>
              </div>

              <div className="p-6 sm:p-7 flex-1 flex flex-col justify-between space-y-5">
                <div className="space-y-1.5">
                  <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100 font-display">
                    Accès à votre espace
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    Connectez-vous avec Google pour sauvegarder vos modules et partager votre salon.
                  </p>
                </div>

                {errorMsg && (
                  <div className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-300 text-xs rounded-xl p-3">
                    {errorMsg}
                  </div>
                )}

                <div className="space-y-2.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleGoogleLogin}
                    className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-rose-700 hover:bg-rose-800 active:scale-[0.99] disabled:opacity-60 rounded-xl transition-all duration-150 cursor-pointer"
                  >
                    <LogIn className="w-4 h-4" />
                    {busy ? 'Connexion en cours...' : 'Continuer avec Google'}
                  </button>

                  {onImportZip && (
                    <button
                      type="button"
                      onClick={onImportZip}
                      className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-800 dark:text-slate-100 bg-stone-50 dark:bg-white/[0.06] border border-stone-200 dark:border-white/[0.12] hover:bg-stone-100 dark:hover:bg-white/[0.1] rounded-xl transition-colors cursor-pointer"
                    >
                      <FileArchive className="w-4 h-4 text-rose-700 dark:text-rose-400" />
                      <span>Importer ZIP (hors-ligne)</span>
                    </button>
                  )}
                </div>

                {zipLessons.length > 0 && onOpenZipLesson && (
                  <div className="pt-3 border-t border-stone-200/80 dark:border-white/[0.08] space-y-2">
                    <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 tabular-nums">
                      Leçons ZIP enregistrées ({zipLessons.length})
                    </div>
                    <div className="space-y-1.5 max-h-44 overflow-y-auto">
                      {zipLessons.map((zip) => {
                        const confirming = confirmDeleteZipId === zip.id;
                        return (
                          <div
                            key={zip.id}
                            className="flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl bg-stone-50/90 dark:bg-white/[0.04] border border-stone-200/80 dark:border-white/[0.08] hover:border-stone-300 dark:hover:border-white/[0.15] transition-colors"
                          >
                            <button
                              type="button"
                              onClick={() => onOpenZipLesson(zip.id, 'lesson')}
                              className="min-w-0 flex-1 text-left cursor-pointer"
                            >
                              <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                                {zip.titre}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
                                {zip.matiere} · {zip.questions.length} QCM
                              </div>
                            </button>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {zip.questions.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => onOpenZipLesson(zip.id, 'quiz')}
                                  className="min-h-[36px] px-3 text-[11px] font-semibold text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200/80 dark:border-rose-500/25 hover:bg-rose-100 rounded-lg transition-colors cursor-pointer"
                                >
                                  QCM
                                </button>
                              )}
                              {onDeleteZipLesson && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!confirming) {
                                      setConfirmDeleteZipId(zip.id);
                                      return;
                                    }
                                    setConfirmDeleteZipId('');
                                    onDeleteZipLesson(zip.id);
                                  }}
                                  aria-label={`Supprimer ${zip.titre}`}
                                  className={`min-h-[36px] inline-flex items-center justify-center rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                                    confirming
                                      ? 'px-2.5 bg-red-600 text-white'
                                      : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                                  }`}
                                >
                                  {confirming ? <Check className="w-3.5 h-3.5" /> : <Trash2 className="w-3.5 h-3.5" />}
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-dvh w-full max-w-full overflow-x-clip flex flex-col">
      {topControls}
      <main className="flex-1 flex items-center justify-center px-3.5 sm:px-6 py-6 sm:py-12">
        <div className="max-w-4xl w-full space-y-7">
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-rose-700 dark:text-rose-400">
              Bienvenue, {user.displayName || 'Étudiant'}
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight [text-wrap:balance]">
              Choisissez ou créez votre Salon d&apos;Étude Partagé
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Partagez le lien d&apos;invitation avec votre partenaire pour ouvrir automatiquement le même espace.
            </p>
          </div>

          {errorMsg && (
            <div className="bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-300 text-xs rounded-xl p-3">
              {errorMsg}
            </div>
          )}

          {existingRooms.length > 0 && (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 space-y-3">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Vos salons récents
              </h2>
              <div className="divide-y divide-stone-100 dark:divide-white/[0.06]">
                {existingRooms.map((room) => (
                  <button
                    key={room.id}
                    type="button"
                    onClick={() => onSelectRoom(room.id)}
                    className="group w-full min-h-[54px] flex items-center justify-between py-3 px-2.5 text-left hover:bg-stone-50 dark:hover:bg-white/[0.04] active:scale-[0.99] rounded-xl transition-all cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {room.name}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
                        {room.code} · {room.memberUids.length} membre{room.memberUids.length > 1 ? 's' : ''}
                      </div>
                    </div>
                    <ArrowRight
                      className="w-4 h-4 text-rose-700 dark:text-rose-400 transition-transform duration-200 group-hover:translate-x-0.5 shrink-0"
                      strokeWidth={1.9}
                    />
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-stretch">
            <form
              onSubmit={handleCreateRoom}
              className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-6 flex flex-col justify-between space-y-5"
            >
              <div className="space-y-4">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                    Créer un nouveau salon
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Créez votre salon puis envoyez le lien en 1 clic.
                  </p>
                </div>
                {allowNewRooms ? (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                      Nom du salon
                    </label>
                    <input
                      type="text"
                      value={roomName}
                      onChange={(e) => setRoomName(e.target.value)}
                      maxLength={120}
                      required
                      className="w-full px-3.5 py-2.5 text-sm bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                    />
                  </div>
                ) : (
                  <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-xl px-3.5 py-3">
                    La création de nouveaux salons est temporairement désactivée. Vous pouvez toujours rejoindre un salon existant avec son code.
                  </p>
                )}
              </div>
              <button
                type="submit"
                disabled={busy || !allowNewRooms}
                className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-50 rounded-xl transition-colors"
              >
                <Plus className="w-4 h-4" />
                Créer le salon
              </button>
            </form>

            <form
              onSubmit={handleJoinRoom}
              className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-6 flex flex-col justify-between space-y-5"
            >
              <div className="space-y-4">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                    Rejoindre un salon
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Collez le code reçu ou ouvrez directement le lien d&apos;invitation.
                  </p>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                    Code du salon
                  </label>
                  <input
                    type="text"
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                    placeholder="CAHIER-XXXXXX"
                    maxLength={32}
                    required
                    className="w-full px-3.5 py-2.5 text-sm font-mono uppercase bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={busy}
                className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-slate-900 dark:text-slate-100 bg-stone-100 dark:bg-white/[0.08] hover:bg-stone-200 dark:hover:bg-white/[0.14] disabled:opacity-60 rounded-xl transition-colors"
              >
                <Users className="w-4 h-4" />
                Rejoindre
              </button>
            </form>
          </div>

          {(zipLessons.length > 0 || onImportZip) && (
            <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Leçons ZIP locales ({zipLessons.length})
                </h2>
                {onImportZip && (
                  <button
                    type="button"
                    onClick={onImportZip}
                    className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100 bg-stone-50 dark:bg-white/[0.06] border border-stone-200 dark:border-white/[0.12] hover:bg-stone-100 dark:hover:bg-white/[0.1] rounded-xl transition-colors cursor-pointer"
                  >
                    <FileArchive className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" />
                    <span>Importer ZIP</span>
                  </button>
                )}
              </div>

              {zipLessons.length > 0 && onOpenZipLesson && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {zipLessons.map((zip) => {
                    const confirming = confirmDeleteZipId === zip.id;
                    return (
                      <div
                        key={zip.storageKey || `${zip.roomId || 'local'}_${zip.id}`}
                        className="flex items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-xl bg-stone-50/90 dark:bg-white/[0.04] border border-stone-200/80 dark:border-white/[0.08] hover:border-stone-300 dark:hover:border-white/[0.15] transition-colors"
                      >
                        <button
                          type="button"
                          onClick={() => onOpenZipLesson(zip.id, 'lesson')}
                          className="min-w-0 flex-1 text-left cursor-pointer"
                        >
                          <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                            {zip.titre}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
                            {zip.matiere} · {zip.questions.length} QCM
                          </div>
                        </button>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {zip.questions.length > 0 && (
                            <button
                              type="button"
                              onClick={() => onOpenZipLesson(zip.id, 'quiz')}
                              className="min-h-[36px] px-3 text-[11px] font-semibold text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200/80 dark:border-rose-500/25 hover:bg-rose-100 rounded-lg transition-colors shrink-0 cursor-pointer"
                            >
                              QCM
                            </button>
                          )}
                          {onDeleteZipLesson && (
                            <button
                              type="button"
                              onClick={() => {
                                if (!confirming) {
                                  setConfirmDeleteZipId(zip.id);
                                  return;
                                }
                                setConfirmDeleteZipId('');
                                onDeleteZipLesson(zip.id);
                              }}
                              aria-label={`Supprimer ${zip.titre}`}
                              className={`min-h-[36px] inline-flex items-center justify-center rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                                confirming
                                  ? 'px-2.5 bg-red-600 text-white'
                                  : 'w-9 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                              }`}
                            >
                              {confirming ? (
                                <Check className="w-3.5 h-3.5" />
                              ) : (
                                <Trash2 className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
};
