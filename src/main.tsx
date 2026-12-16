import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';
import { applyThemeToDocument, getStoredThemeMode, resolveIsDark } from './lib/theme';

applyThemeToDocument(resolveIsDark(getStoredThemeMode()), false);

if (import.meta.env.DEV) {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => Promise.all(regs.map((r) => r.unregister().catch(() => false))))
      .catch(() => {});
  }
} else {
  // Never force window.location.reload() while the user is studying; notify via banner instead.
  let lastUpdateCheck = 0;
  const hadInitialController =
    'serviceWorker' in navigator && Boolean(navigator.serviceWorker.controller);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadInitialController) {
        window.dispatchEvent(new CustomEvent('moncahier:sw-update'));
      }
    });
  }

  registerSW({
    immediate: true,
    onNeedRefresh: () => {
      window.dispatchEvent(new CustomEvent('moncahier:sw-update'));
    },
    onRegisteredSW: (_swUrl, registration) => {
      if (!registration) return;
      if (registration.waiting) {
        window.dispatchEvent(new CustomEvent('moncahier:sw-update'));
      }
      const checkSwUpdate = () => {
        const now = Date.now();
        if (now - lastUpdateCheck > 20_000) {
          lastUpdateCheck = now;
          void registration.update().catch(() => {});
        }
      };
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          checkSwUpdate();
        }
      });
      window.addEventListener('online', checkSwUpdate);
    },
  });
}

createRoot(document.getElementById('root')!).render(<App />);
