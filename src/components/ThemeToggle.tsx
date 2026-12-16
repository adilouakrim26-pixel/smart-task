import React from 'react';
import { Moon, Sun, SunMoon } from 'lucide-react';
import {
  ThemeMode,
  THEME_MODE_LABELS,
  THEME_MODE_TITLES,
  cycleThemeMode,
} from '../lib/theme';

interface ThemeToggleProps {
  mode: ThemeMode;
  isDark: boolean;
  onChangeMode: (next: ThemeMode) => void;
  variant?: 'icon' | 'compact' | 'overlay' | 'segmented';
  className?: string;
}

const MODES: ThemeMode[] = ['auto', 'light', 'dark'];

export const ThemeToggle: React.FC<ThemeToggleProps> = ({
  mode,
  isDark,
  onChangeMode,
  variant = 'icon',
  className = '',
}) => {
  const renderIcon = (targetMode: ThemeMode, iconClass: string, active = false) => {
    const stroke = active ? 2.1 : 1.75;
    if (targetMode === 'auto') {
      return <SunMoon className={iconClass} strokeWidth={stroke} />;
    }
    if (targetMode === 'light') {
      return <Sun className={iconClass} strokeWidth={stroke} />;
    }
    return <Moon className={iconClass} strokeWidth={stroke} />;
  };

  if (variant === 'segmented') {
    return (
      <div
        role="radiogroup"
        aria-label="Apparence de l'application"
        className={`inline-flex items-center p-1 rounded-xl bg-stone-200/70 dark:bg-white/[0.06] border border-stone-200/90 dark:border-white/[0.09] gap-0.5 ${className}`}
      >
        {MODES.map((option) => {
          const isSelected = mode === option;
          return (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={isSelected}
              title={THEME_MODE_TITLES[option]}
              onClick={() => onChangeMode(option)}
              className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-all duration-200 active:scale-[0.97] min-h-[36px] cursor-pointer ${
                isSelected
                  ? 'bg-white dark:bg-[#1a2232] text-slate-900 dark:text-slate-100 shadow-xs ring-1 ring-black/[0.05] dark:ring-white/[0.1] font-semibold'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              {renderIcon(
                option,
                `w-3.5 h-3.5 transition-transform duration-200 ${
                  isSelected
                    ? option === 'light'
                      ? 'text-amber-500 animate-icon-pop'
                      : option === 'dark'
                        ? 'text-indigo-400 animate-icon-pop'
                        : 'text-rose-700 dark:text-rose-400 animate-icon-pop'
                    : ''
                }`,
                isSelected
              )}
              <span>{THEME_MODE_LABELS[option]}</span>
            </button>
          );
        })}
      </div>
    );
  }

  const nextMode = cycleThemeMode(mode);
  const nextLabel = THEME_MODE_LABELS[nextMode];
  const accessibleTitle = `${THEME_MODE_TITLES[mode]} — cliquer pour passer en ${nextLabel}`;

  if (variant === 'overlay') {
    return (
      <button
        type="button"
        onClick={() => onChangeMode(nextMode)}
        title={accessibleTitle}
        aria-label={accessibleTitle}
        className={`group min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-black/35 hover:bg-black/55 text-white/95 border border-white/15 backdrop-blur-md text-xs font-medium transition-all duration-200 active:scale-95 cursor-pointer whitespace-nowrap shrink-0 ${className}`}
      >
        {renderIcon(
          mode,
          `w-4 h-4 transition-transform duration-300 ease-out group-hover:rotate-12 ${
            mode === 'light' ? 'text-amber-300' : mode === 'dark' ? 'text-indigo-200' : 'text-white'
          }`,
          false
        )}
        <span className="hidden sm:inline tracking-tight">{THEME_MODE_LABELS[mode]}</span>
      </button>
    );
  }

  if (variant === 'compact') {
    return (
      <button
        type="button"
        onClick={() => onChangeMode(nextMode)}
        title={accessibleTitle}
        aria-label={accessibleTitle}
        className={`group min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-[#121722] hover:bg-stone-50 dark:hover:bg-white/[0.08] text-slate-700 dark:text-slate-200 border border-stone-200/90 dark:border-white/[0.1] shadow-[0_1px_2px_rgba(15,23,42,0.04)] text-xs font-medium transition-all duration-200 active:scale-95 cursor-pointer whitespace-nowrap shrink-0 ${className}`}
      >
        {renderIcon(
          mode,
          `w-3.5 h-3.5 transition-transform duration-300 ease-out group-hover:rotate-12 ${
            mode === 'light'
              ? 'text-amber-500'
              : mode === 'dark'
                ? 'text-indigo-400'
                : isDark
                  ? 'text-rose-400'
                  : 'text-rose-700'
          }`,
          false
        )}
        <span className="tracking-tight">{THEME_MODE_LABELS[mode]}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onChangeMode(nextMode)}
      title={accessibleTitle}
      aria-label={accessibleTitle}
      className={`group relative inline-flex items-center justify-center w-[38px] h-[38px] rounded-xl bg-white dark:bg-[#121722] hover:bg-stone-50 dark:hover:bg-white/[0.08] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-stone-200/90 dark:border-white/[0.1] shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all duration-200 active:scale-95 cursor-pointer shrink-0 ${className}`}
    >
      {renderIcon(
        mode,
        `w-4 h-4 transition-transform duration-300 ease-out group-hover:rotate-12 ${
          mode === 'light'
            ? 'text-amber-500'
            : mode === 'dark'
              ? 'text-indigo-400'
              : isDark
                ? 'text-rose-400'
                : 'text-rose-700'
        }`,
        false
      )}
    </button>
  );
};
