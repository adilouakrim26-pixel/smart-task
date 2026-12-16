import type { CahierData } from '../types/cahier';

/** Safe UTF-8 serialized budget under Firestore's 1,048,576-byte document limit */
export const MAX_FIRESTORE_CAHIER_BYTES = 910_000;

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function getUtf8ByteLength(value: unknown): number {
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  if (!str) return 0;
  return utf8Encoder ? utf8Encoder.encode(str).length : str.length * 2;
}

/**
 * Ensures a CahierData payload fits comfortably inside Firestore's 1 MiB document cap.
 * If embedded base64 figures push the document over budget, trims the largest figures first
 * so the full course text is always preserved.
 */
export function trimCahierFiguresToFit(
  cahierData: CahierData,
  maxBytes = MAX_FIRESTORE_CAHIER_BYTES
): { cahierData: CahierData; trimmedCount: number; fits: boolean } {
  if (getUtf8ByteLength(cahierData) <= maxBytes) {
    return { cahierData, trimmedCount: 0, fits: true };
  }

  const sections = cahierData.sections.map((s) =>
    s.figures ? { ...s, figures: [...s.figures] } : { ...s }
  );
  let candidate: CahierData = { ...cahierData, sections };
  let trimmedCount = 0;

  while (getUtf8ByteLength(candidate) > maxBytes) {
    let largestSecIdx = -1;
    let largestFigIdx = -1;
    let largestLen = 0;

    for (let si = 0; si < sections.length; si++) {
      const figs = sections[si].figures;
      if (!figs || figs.length === 0) continue;
      for (let fi = 0; fi < figs.length; fi++) {
        const len = (figs[fi].dataUrl || '').length;
        if (len > largestLen) {
          largestLen = len;
          largestSecIdx = si;
          largestFigIdx = fi;
        }
      }
    }

    if (largestSecIdx < 0 || largestFigIdx < 0) {
      break;
    }

    const targetFigs = sections[largestSecIdx].figures!;
    targetFigs.splice(largestFigIdx, 1);
    if (targetFigs.length === 0) {
      delete sections[largestSecIdx].figures;
    }
    trimmedCount += 1;
    candidate = { ...cahierData, sections };
  }

  return {
    cahierData: candidate,
    trimmedCount,
    fits: getUtf8ByteLength(candidate) <= maxBytes,
  };
}

export async function reloadAppFresh(): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if (typeof window !== 'undefined' && 'caches' in window) {
      const keys = await window.caches.keys();
      await Promise.all(keys.map((k) => window.caches.delete(k)));
    }
  } catch {
    // Ignore storage/service worker cleanup failures
  }
  if (typeof window !== 'undefined') {
    window.location.reload();
  }
}

