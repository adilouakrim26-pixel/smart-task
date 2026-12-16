import { useEffect, useState } from 'react';
import { reloadAppFresh } from './apiClient';

declare const __APP_BUILD_ID__: string;

export const CLIENT_BUILD_ID =
  typeof __APP_BUILD_ID__ === 'string' ? __APP_BUILD_ID__.trim() : '';

export interface AppUpdateState {
  updateAvailable: boolean;
  remoteBuildId: string | null;
  refreshing: boolean;
  dismissed: boolean;
}

const CHECK_THROTTLE_MS = 15_000;
const PERIODIC_CHECK_MS = 180_000;

let state: AppUpdateState = {
  updateAvailable: false,
  remoteBuildId: null,
  refreshing: false,
  dismissed: false,
};

let dismissedForKey = '';
let lastCheckAt = 0;
let initialized = false;
let inFlightCheck: Promise<void> | null = null;
const listeners = new Set<(next: AppUpdateState) => void>();

function emit(): void {
  const snapshot: AppUpdateState = { ...state };
  listeners.forEach((fn) => fn(snapshot));
}

function markUpdateReady(remoteBuildId: string | null): void {
  const nextKey = remoteBuildId || 'sw-update';
  const isNewUpdateKey = nextKey !== state.remoteBuildId;
  const shouldShowBanner = nextKey !== dismissedForKey;

  if (
    state.updateAvailable &&
    !isNewUpdateKey &&
    state.dismissed === !shouldShowBanner
  ) {
    return;
  }

  state = {
    ...state,
    updateAvailable: true,
    remoteBuildId: nextKey,
    dismissed: !shouldShowBanner,
  };
  emit();
}

export async function checkServerAppVersion(force = false): Promise<void> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return;
  if (!navigator.onLine) return;

  const now = Date.now();
  if (!force && now - lastCheckAt < CHECK_THROTTLE_MS) return;
  if (inFlightCheck) return inFlightCheck;

  lastCheckAt = now;
  inFlightCheck = (async () => {
    try {
      const res = await fetch(`/api/app-version?_t=${Date.now()}`, {
        method: 'GET',
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache' },
      });
      if (!res.ok) return;
      const data = (await res.json()) as { buildId?: unknown };
      const remoteId =
        typeof data?.buildId === 'string' ? data.buildId.trim() : '';
      if (!remoteId || !CLIENT_BUILD_ID) return;
      if (remoteId !== CLIENT_BUILD_ID) {
        markUpdateReady(remoteId);
      }
    } catch {
      // Ignore transient offline or network failures
    } finally {
      inFlightCheck = null;
    }
  })();

  return inFlightCheck;
}

export function dismissAppUpdateNotice(): void {
  dismissedForKey = state.remoteBuildId || 'sw-update';
  if (!state.dismissed) {
    state = { ...state, dismissed: true };
    emit();
  }
}

export function triggerAppUpdateRefresh(): void {
  if (state.refreshing) return;
  state = { ...state, refreshing: true };
  emit();
  void reloadAppFresh();
}

function ensureVersionListeners(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  const onSwUpdate = () => {
    markUpdateReady(state.remoteBuildId || 'sw-update');
    void checkServerAppVersion(true);
  };

  const onReturnToApp = () => {
    if (document.visibilityState === 'visible') {
      void checkServerAppVersion(false);
    }
  };

  const onFocusOrOnline = () => {
    void checkServerAppVersion(false);
  };

  window.addEventListener('moncahier:sw-update', onSwUpdate);
  document.addEventListener('visibilitychange', onReturnToApp);
  window.addEventListener('focus', onFocusOrOnline);
  window.addEventListener('online', onFocusOrOnline);

  // Initial check right as the user enters the app
  void checkServerAppVersion(true);

  window.setInterval(() => {
    if (document.visibilityState === 'visible') {
      void checkServerAppVersion(false);
    }
  }, PERIODIC_CHECK_MS);
}

export function useAppUpdate(): AppUpdateState & {
  triggerRefresh: () => void;
  dismissNotice: () => void;
} {
  const [snapshot, setSnapshot] = useState<AppUpdateState>(() => ({ ...state }));

  useEffect(() => {
    ensureVersionListeners();
    setSnapshot({ ...state });
    const listener = (next: AppUpdateState) => setSnapshot(next);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  return {
    ...snapshot,
    triggerRefresh: triggerAppUpdateRefresh,
    dismissNotice: dismissAppUpdateNotice,
  };
}
