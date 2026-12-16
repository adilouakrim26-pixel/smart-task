export type ThemeMode = 'auto' | 'light' | 'dark';

export interface ThemeSchedule {
  nightStartHour: number; // Default: 20 (20:00)
  dayStartHour: number; // Default: 8 (08:00)
}

export const DEFAULT_THEME_SCHEDULE: ThemeSchedule = {
  nightStartHour: 20,
  dayStartHour: 8,
};

export const THEME_STORAGE_KEY = 'mon-cahier-theme-mode';
export const THEME_SCHEDULE_STORAGE_KEY = 'mon-cahier-theme-schedule';
const LEGACY_THEME_STORAGE_KEY = 'mon-cahier-theme';

export const THEME_COLORS = {
  light: '#f7f6f3',
  dark: '#090c12',
} as const;

export const THEME_MODE_LABELS: Record<ThemeMode, string> = {
  auto: 'Auto',
  light: 'Jour',
  dark: 'Nuit',
};

export const THEME_MODE_TITLES: Record<ThemeMode, string> = {
  auto: 'Mode automatique selon l’heure (Nuit 20h00 → 08h00)',
  light: 'Mode jour (verrouillé)',
  dark: 'Mode nuit (verrouillé)',
};

let switchTimer: number | null = null;

function clampHour(hour: unknown, fallback: number): number {
  const n = typeof hour === 'number' ? Math.floor(hour) : Number.parseInt(String(hour), 10);
  if (!Number.isFinite(n) || n < 0 || n > 23) return fallback;
  return n;
}

export function sanitizeThemeSchedule(input?: Partial<ThemeSchedule> | null): ThemeSchedule {
  const nightStartHour = clampHour(input?.nightStartHour, DEFAULT_THEME_SCHEDULE.nightStartHour);
  const dayStartHour = clampHour(input?.dayStartHour, DEFAULT_THEME_SCHEDULE.dayStartHour);
  if (nightStartHour === dayStartHour) {
    return { ...DEFAULT_THEME_SCHEDULE };
  }
  return { nightStartHour, dayStartHour };
}

export function formatScheduleHour(hour: number): string {
  const safe = clampHour(hour, 0);
  return `${String(safe).padStart(2, '0')}h00`;
}

export function getStoredThemeSchedule(): ThemeSchedule {
  if (typeof window === 'undefined') return { ...DEFAULT_THEME_SCHEDULE };
  try {
    const raw = window.localStorage.getItem(THEME_SCHEDULE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_THEME_SCHEDULE };
    const parsed = JSON.parse(raw) as Partial<ThemeSchedule>;
    return sanitizeThemeSchedule(parsed);
  } catch {
    return { ...DEFAULT_THEME_SCHEDULE };
  }
}

export function saveThemeSchedule(schedule: ThemeSchedule): ThemeSchedule {
  const clean = sanitizeThemeSchedule(schedule);
  if (typeof window === 'undefined') return clean;
  try {
    window.localStorage.setItem(THEME_SCHEDULE_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore storage write errors
  }
  return clean;
}

export function isNightBySchedule(
  date: Date = new Date(),
  schedule: ThemeSchedule = getStoredThemeSchedule()
): boolean {
  const { nightStartHour, dayStartHour } = sanitizeThemeSchedule(schedule);
  const hour = date.getHours();
  if (nightStartHour > dayStartHour) {
    // Overnight window, e.g. 20:00 -> 08:00
    return hour >= nightStartHour || hour < dayStartHour;
  }
  // Same-day window, e.g. 01:00 -> 07:00
  return hour >= nightStartHour && hour < dayStartHour;
}

export function getNextThemeTransition(
  date: Date = new Date(),
  schedule: ThemeSchedule = getStoredThemeSchedule()
): { nextDate: Date; nextIsDark: boolean; targetHour: number } {
  const clean = sanitizeThemeSchedule(schedule);
  const currentlyNight = isNightBySchedule(date, clean);
  const targetHour = currentlyNight ? clean.dayStartHour : clean.nightStartHour;
  const nextDate = new Date(date.getTime());
  nextDate.setHours(targetHour, 0, 0, 200);
  if (nextDate.getTime() <= date.getTime()) {
    nextDate.setDate(nextDate.getDate() + 1);
  }
  return {
    nextDate,
    nextIsDark: !currentlyNight,
    targetHour,
  };
}

export function getMsUntilNextThemeTransition(
  date: Date = new Date(),
  schedule: ThemeSchedule = getStoredThemeSchedule()
): number {
  const { nextDate } = getNextThemeTransition(date, schedule);
  return Math.max(1000, nextDate.getTime() - date.getTime());
}

export function getThemeScheduleDescription(
  date: Date = new Date(),
  schedule: ThemeSchedule = getStoredThemeSchedule()
): string {
  const clean = sanitizeThemeSchedule(schedule);
  const nightNow = isNightBySchedule(date, clean);
  const nightLabel = formatScheduleHour(clean.nightStartHour);
  const dayLabel = formatScheduleHour(clean.dayStartHour);
  return nightNow
    ? `Mode nuit actif (${nightLabel}–${dayLabel}) · Mode jour à ${dayLabel}`
    : `Mode jour actif (${dayLabel}–${nightLabel}) · Mode nuit à ${nightLabel}`;
}

export function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function getStoredThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'auto';
  try {
    if (window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY) !== null) {
      window.localStorage.removeItem(LEGACY_THEME_STORAGE_KEY);
    }
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'auto' || raw === 'light' || raw === 'dark') {
      return raw;
    }
  } catch {
    // Ignore storage access errors in restricted browsers/iframes
  }
  return 'auto';
}

export function saveThemeMode(mode: ThemeMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore storage write errors
  }
}

export function resolveIsDark(
  mode: ThemeMode,
  scheduledDark: boolean = isNightBySchedule()
): boolean {
  if (mode === 'auto') return scheduledDark;
  return mode === 'dark';
}

export function cycleThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'auto') return 'light';
  if (current === 'light') return 'dark';
  return 'auto';
}

export function applyThemeToDocument(isDark: boolean, animate = false): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (animate && !prefersReducedMotion) {
    root.classList.add('theme-switching');
    if (switchTimer !== null) {
      window.clearTimeout(switchTimer);
    }
    switchTimer = window.setTimeout(() => {
      root.classList.remove('theme-switching');
      switchTimer = null;
    }, 280);
  }

  root.classList.toggle('dark', isDark);

  // Sync browser/PWA status bar color live
  const targetColor = isDark ? THEME_COLORS.dark : THEME_COLORS.light;
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  if (metas.length > 0) {
    metas.forEach((meta) => meta.setAttribute('content', targetColor));
  } else {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', targetColor);
    document.head.appendChild(meta);
  }
}

export function subscribeScheduledTheme(
  schedule: ThemeSchedule,
  onChange: (isNight: boolean) => void
): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }

  let timeoutId: number | null = null;
  let lastState = isNightBySchedule(new Date(), schedule);

  const scheduleNextBoundary = () => {
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
      timeoutId = null;
    }
    const ms = Math.min(getMsUntilNextThemeTransition(new Date(), schedule), 2_147_483_000);
    timeoutId = window.setTimeout(() => {
      checkNow();
      scheduleNextBoundary();
    }, ms);
  };

  const checkNow = () => {
    const next = isNightBySchedule(new Date(), schedule);
    if (next !== lastState) {
      lastState = next;
      onChange(next);
    }
  };

  const handleResume = () => {
    checkNow();
    scheduleNextBoundary();
  };

  onChange(lastState);
  scheduleNextBoundary();

  // Safety 30s tick + resume hooks in case mobile OS pauses timers in background
  const intervalId = window.setInterval(checkNow, 30_000);
  document.addEventListener('visibilitychange', handleResume);
  window.addEventListener('focus', handleResume);

  return () => {
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
    }
    window.clearInterval(intervalId);
    document.removeEventListener('visibilitychange', handleResume);
    window.removeEventListener('focus', handleResume);
  };
}
