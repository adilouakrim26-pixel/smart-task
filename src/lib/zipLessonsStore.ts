import type { StoredZipLesson } from '../types/zipLesson';

const DB_NAME = 'mon_cahier_zip_v1';
const DB_VERSION = 2;
const LEGACY_STORE_NAME = 'zip_lessons';
const STORE_NAME = 'zip_lessons_v2';

export function getZipStorageKey(id: string, roomId?: string): string {
  const cleanRoom = (roomId || '').trim();
  return cleanRoom ? `${cleanRoom}::${id}` : `local::${id}`;
}

function openZipDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB non disponible dans ce navigateur.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const tx = req.transaction;
      let v2Store: IDBObjectStore;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        v2Store = db.createObjectStore(STORE_NAME, { keyPath: 'storageKey' });
        v2Store.createIndex('importedAt', 'importedAt', { unique: false });
        v2Store.createIndex('roomId', 'roomId', { unique: false });
      } else if (tx) {
        v2Store = tx.objectStore(STORE_NAME);
      } else {
        return;
      }

      if (db.objectStoreNames.contains(LEGACY_STORE_NAME) && tx) {
        const legacyStore = tx.objectStore(LEGACY_STORE_NAME);
        const cursorReq = legacyStore.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          const val = cursor.value as StoredZipLesson;
          if (val && val.id) {
            v2Store.put({
              ...val,
              storageKey: getZipStorageKey(val.id, val.roomId),
            });
          }
          cursor.continue();
        };
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Impossible d’ouvrir IndexedDB.'));
  });
}

function normalizeLoadedLesson(raw: StoredZipLesson): StoredZipLesson {
  return {
    ...raw,
    isDownloadingPdf: false,
  };
}

export async function getAllZipLessons(): Promise<StoredZipLesson[]> {
  try {
    const db = await openZipDb();
    return await new Promise<StoredZipLesson[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rawItems = Array.isArray(req.result) ? (req.result as StoredZipLesson[]) : [];
        const items = rawItems.map(normalizeLoadedLesson);
        items.sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
        resolve(items);
      };
      req.onerror = () => reject(req.error || new Error('Erreur lecture IndexedDB.'));
      tx.oncomplete = () => db.close();
    });
  } catch {
    return [];
  }
}

export async function getZipLessonById(
  id: string,
  roomId?: string
): Promise<StoredZipLesson | null> {
  if (!id) return null;
  try {
    const db = await openZipDb();
    const key = getZipStorageKey(id, roomId);
    return await new Promise<StoredZipLesson | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const res = req.result as StoredZipLesson | undefined;
        resolve(res ? normalizeLoadedLesson(res) : null);
      };
      req.onerror = () => reject(req.error || new Error('Erreur lecture IndexedDB.'));
      tx.oncomplete = () => db.close();
    });
  } catch {
    return null;
  }
}

export async function saveZipLesson(lesson: StoredZipLesson): Promise<void> {
  const db = await openZipDb();
  const record: StoredZipLesson = {
    ...lesson,
    storageKey: getZipStorageKey(lesson.id, lesson.roomId),
    isDownloadingPdf: false,
  };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Erreur sauvegarde IndexedDB.'));
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error || new Error('Sauvegarde IndexedDB annulée.'));
    };
  });
}

export async function deleteZipLesson(id: string, roomId?: string): Promise<void> {
  if (!id) return;
  const db = await openZipDb();
  const key = getZipStorageKey(id, roomId);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(key);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Erreur suppression IndexedDB.'));
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error || new Error('Suppression IndexedDB annulée.'));
    };
  });
}
