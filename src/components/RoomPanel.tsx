import React, { useState } from 'react';
import {
  Copy,
  Check,
  Users,
  LogOut,
  ArrowLeftRight,
  Share2,
  SunMoon,
  UserPlus,
  KeyRound,
  Link2,
} from 'lucide-react';
import { signOut, type User } from 'firebase/auth';
import { auth } from '../lib/firebase';
import { PWAInstallButton } from './PWAInstallButton';
import { ThemeToggle } from './ThemeToggle';
import { copyTextSafe } from '../lib/clipboard';
import {
  DEFAULT_THEME_SCHEDULE,
  formatScheduleHour,
  getThemeScheduleDescription,
  type ThemeMode,
  type ThemeSchedule,
} from '../lib/theme';
import type { RoomMember, StudyRoom } from '../types/cahier';

interface RoomPanelProps {
  room: StudyRoom;
  members: RoomMember[];
  user: User;
  themeMode: ThemeMode;
  themeSchedule?: ThemeSchedule;
  isDark: boolean;
  onChangeThemeMode: (next: ThemeMode) => void;
  onChangeThemeSchedule?: (next: ThemeSchedule) => void;
  onSwitchRoom: () => void;
}

export function getShareableInviteUrl(roomCode: string): string {
  const sharedOrigin = window.location.origin.replace('://ais-dev-', '://ais-pre-');
  return `${sharedOrigin}/?room=${encodeURIComponent(roomCode)}`;
}

export const RoomPanel: React.FC<RoomPanelProps> = ({
  room,
  members,
  user,
  themeMode,
  themeSchedule = DEFAULT_THEME_SCHEDULE,
  isDark,
  onChangeThemeMode,
  onChangeThemeSchedule,
  onSwitchRoom,
}) => {
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const isDefaultSchedule =
    themeSchedule.nightStartHour === DEFAULT_THEME_SCHEDULE.nightStartHour &&
    themeSchedule.dayStartHour === DEFAULT_THEME_SCHEDULE.dayStartHour;
  const nightHourOptions = [17, 18, 19, 20, 21, 22, 23];
  const dayHourOptions = [5, 6, 7, 8, 9, 10];

  const inviteUrl = getShareableInviteUrl(room.code);
  const whatsappHref = `https://wa.me/?text=${encodeURIComponent(
    `Rejoins notre espace Mon Cahier (${room.name}) en un clic : ${inviteUrl}`
  )}`;

  const copyCode = async () => {
    const ok = await copyTextSafe(room.code);
    if (ok) {
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    }
  };

  const copyLink = async () => {
    const ok = await copyTextSafe(inviteUrl);
    if (ok) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl mx-auto animate-settle">
      {/* Unboxed Editorial Header */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pt-1">
        <div className="space-y-1.5 min-w-0">
          <p className="text-xs font-medium text-rose-700 dark:text-rose-400 tabular-nums">
            Salon partagé · {members.length} / 5 membres
          </p>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-slate-100 font-display tracking-tight leading-tight truncate">
            {room.name}
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
            Partagez le lien direct pour réviser ensemble sur les mêmes cahiers et QCM.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <PWAInstallButton />
        </div>
      </header>

      {/* Invite & Share Cards */}
      <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 flex items-center justify-between gap-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-9 h-9 rounded-xl bg-stone-100 dark:bg-white/[0.06] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
              <KeyRound className="w-4 h-4" strokeWidth={1.75} />
            </span>
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs text-slate-500 dark:text-slate-400">Code du salon</div>
              <div className="text-base sm:text-lg font-mono font-semibold tracking-wider text-slate-900 dark:text-slate-100 tabular-nums truncate">
                {room.code}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={copyCode}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-stone-50 dark:bg-white/[0.06] border border-stone-200 dark:border-white/[0.1] hover:bg-stone-100 dark:hover:bg-white/[0.12] active:scale-[0.97] rounded-xl transition-all shrink-0 cursor-pointer"
          >
            {copiedCode ? (
              <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" strokeWidth={2.2} />
            ) : (
              <Copy className="w-3.5 h-3.5" strokeWidth={1.75} />
            )}
            <span>{copiedCode ? 'Copié' : 'Copier'}</span>
          </button>
        </div>

        <div className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 flex items-center justify-between gap-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-9 h-9 rounded-xl bg-stone-100 dark:bg-white/[0.06] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
              <Link2 className="w-4 h-4" strokeWidth={1.75} />
            </span>
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs text-slate-500 dark:text-slate-400">Lien d&apos;invitation</div>
              <div className="text-xs font-mono text-slate-600 dark:text-slate-300 truncate">
                {inviteUrl}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={copyLink}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-stone-100 active:scale-[0.97] rounded-xl transition-all cursor-pointer"
            >
              {copiedLink ? (
                <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
              ) : (
                <Copy className="w-3.5 h-3.5" strokeWidth={1.85} />
              )}
              <span>{copiedLink ? 'Copié' : 'Lien'}</span>
            </button>
            <a
              href={whatsappHref}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Partager sur WhatsApp"
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 active:scale-[0.97] rounded-xl transition-all"
            >
              <Share2 className="w-3.5 h-3.5" strokeWidth={1.85} />
              <span className="hidden sm:inline">WhatsApp</span>
            </a>
          </div>
        </div>
      </section>

      {/* Appearance & Time-Based Automatic Night Mode */}
      <section className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-9 h-9 rounded-xl bg-rose-700/10 dark:bg-rose-400/15 text-rose-700 dark:text-rose-400 flex items-center justify-center shrink-0">
              <SunMoon className="w-4 h-4" strokeWidth={1.85} />
            </span>
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-slate-100">
                Apparence (Jour / Nuit auto)
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {themeMode === 'auto'
                  ? getThemeScheduleDescription(new Date(), themeSchedule)
                  : themeMode === 'dark'
                    ? 'Mode nuit verrouillé manuellement'
                    : 'Mode jour verrouillé manuellement'}
              </p>
            </div>
          </div>

          <ThemeToggle
            mode={themeMode}
            isDark={isDark}
            onChangeMode={onChangeThemeMode}
            variant="segmented"
            className="self-start sm:self-auto shrink-0"
          />
        </div>

        {themeMode === 'auto' && onChangeThemeSchedule && (
          <div className="pt-3 border-t border-stone-100 dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <label className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-300">
                <span className="font-medium">Nuit dès</span>
                <select
                  aria-label="Heure du passage au mode nuit"
                  value={themeSchedule.nightStartHour}
                  onChange={(e) =>
                    onChangeThemeSchedule({
                      ...themeSchedule,
                      nightStartHour: Number(e.target.value),
                    })
                  }
                  className="min-h-[36px] px-2.5 py-1 text-xs font-semibold tabular-nums bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                >
                  {nightHourOptions.map((h) => (
                    <option key={h} value={h}>
                      {formatScheduleHour(h)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-300">
                <span className="font-medium">Jour dès</span>
                <select
                  aria-label="Heure du passage au mode jour"
                  value={themeSchedule.dayStartHour}
                  onChange={(e) =>
                    onChangeThemeSchedule({
                      ...themeSchedule,
                      dayStartHour: Number(e.target.value),
                    })
                  }
                  className="min-h-[36px] px-2.5 py-1 text-xs font-semibold tabular-nums bg-stone-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 border border-stone-200 dark:border-white/[0.1] rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-600"
                >
                  {dayHourOptions.map((h) => (
                    <option key={h} value={h}>
                      {formatScheduleHour(h)}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {!isDefaultSchedule && (
              <button
                type="button"
                onClick={() => onChangeThemeSchedule(DEFAULT_THEME_SCHEDULE)}
                className="text-xs font-semibold text-rose-700 dark:text-rose-400 hover:underline cursor-pointer"
              >
                20h00 → 08h00 (Défaut)
              </button>
            )}
          </div>
        )}
      </section>

      {/* Members List */}
      <section className="bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.08] rounded-2xl p-5 sm:p-6 space-y-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="flex items-center justify-between gap-2 pb-1">
          <div className="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
            <Users className="w-4 h-4 text-slate-500 dark:text-slate-400" strokeWidth={1.75} />
            <span>Membres</span>
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {members.length} / 5
          </span>
        </div>

        <div className="divide-y divide-stone-100 dark:divide-white/[0.06]">
          {members.map((m) => {
            const initial = (m.displayName || 'E').trim().charAt(0).toUpperCase();
            return (
              <div key={m.uid} className="py-3 flex items-center justify-between gap-3 text-sm">
                <div className="flex items-center gap-3 min-w-0">
                  <span className="w-9 h-9 rounded-full bg-rose-700/12 dark:bg-rose-500/20 text-rose-800 dark:text-rose-300 font-display font-bold text-sm flex items-center justify-center shrink-0">
                    {initial}
                  </span>
                  <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                    {m.displayName}
                    {m.uid === user.uid && (
                      <span className="text-xs font-normal text-slate-500 dark:text-slate-400 ml-1.5">
                        (Vous)
                      </span>
                    )}
                  </span>
                </div>
                <span className="text-xs text-slate-500 dark:text-slate-400 shrink-0">
                  {m.role === 'owner' ? 'Créateur' : 'Partenaire'}
                </span>
              </div>
            );
          })}

          {members.length < 5 && (
            <div className="py-3.5 flex items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
              <span className="w-9 h-9 rounded-full border border-dashed border-stone-300 dark:border-white/[0.15] flex items-center justify-center text-slate-400 shrink-0">
                <UserPlus className="w-4 h-4" strokeWidth={1.75} />
              </span>
              <span>
                {5 - members.length === 1
                  ? '1 place libre — envoyez le lien direct pour rejoindre en 1 clic.'
                  : `${5 - members.length} places libres — envoyez le lien direct pour rejoindre en 1 clic.`}
              </span>
            </div>
          )}
        </div>
      </section>

      {/* Account & Room Actions */}
      <footer className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <button
          type="button"
          onClick={onSwitchRoom}
          className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#121722] border border-stone-200/90 dark:border-white/[0.1] hover:bg-stone-50 dark:hover:bg-white/[0.08] active:scale-[0.97] rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all cursor-pointer"
        >
          <ArrowLeftRight className="w-3.5 h-3.5" strokeWidth={1.75} />
          <span>Changer de salon</span>
        </button>

        <button
          type="button"
          onClick={() => signOut(auth)}
          className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 active:scale-[0.97] rounded-xl transition-all cursor-pointer"
        >
          <LogOut className="w-3.5 h-3.5" strokeWidth={1.75} />
          <span className="truncate max-w-[240px]">Déconnexion · {user.email}</span>
        </button>
      </footer>
    </div>
  );
};
