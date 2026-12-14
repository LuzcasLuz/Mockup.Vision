import { calibrateBox } from './three/boxGeometry';
import { cleanSession } from './privacy';
import { restoreBlankTemplate } from './gemini/template';
import { validatedSavedCutout } from './gemini/perception';
/**
 * Local-only persistence:
 * - Gemini API key lives strictly in localStorage (never leaves the user's browser except directly to Google API).
 * - IndexedDB stores the editable project directly, including shared Blobs. Older sessions contain an archive.
 */

import type { AspectRatioOption, TargetResolution, MockupProject } from '../types/mockup';

export type CachedSessionKind = 'studio' | 'select_variation';

export interface CachedSelectionSession {
  aspectRatio: AspectRatioOption;
  targetResolution: TargetResolution;
  selectedVariationId?: number | null; // Older single-selection sessions
  selectedVariationIds?: number[];
  tiles: Array<{ id: number; blob: Blob; width: number; height: number }>;
  savedAt: number;
}

// Keep the original storage names so Mockup Vision can reopen existing sessions and API keys.
const API_KEY_STORAGE = 'mockup_creator_gemini_api_key_v1';
const DB_NAME = 'mockup_creator_cache_v1';
const STORE_NAME = 'sessions';

export function loadLocalApiKey(): string {
  try {
    return localStorage.getItem(API_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

export function saveLocalApiKey(key: string): void {
  try {
    const trimmed = key.trim();
    if (trimmed) {
      localStorage.setItem(API_KEY_STORAGE, trimmed);
    } else {
      localStorage.removeItem(API_KEY_STORAGE);
    }
  } catch {
    // Ignore private-mode storage restrictions
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
        return;
      }
      // Upgrade both sessions atomically, even if only one will be reopened.
      const store = req.transaction!.objectStore(STORE_NAME);
      for (const key of ['last_scene', 'last_variations']) {
        const old = store.get(key);
        old.onsuccess = () => {
          if (old.result instanceof Blob) store.put(true, 'legacy_archive');
          else if (old.result) store.put(cleanSession(old.result), key);
        };
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function cacheLastProject(project: MockupProject): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete('legacy_archive');
      store.put(cleanSession(project), 'last_scene');
      store.put('studio' as CachedSessionKind, 'last_session_kind');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Cache is best-effort
  }
}

export async function loadCachedProject(): Promise<Blob | MockupProject | null> {
  try {
    const db = await openDb();
    const result = await new Promise<Blob | MockupProject | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('last_scene');
      req.onsuccess = () => resolve((req.result as Blob | MockupProject) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (result && !(result instanceof Blob)) {
      for (const scene of result.scenes) {
        const { layers } = scene;
        if (scene.geometryMode === 'multi_face_3d') {
          scene.surfaces = calibrateBox(scene.surfaces, scene.masterWidth, scene.masterHeight);
        }
        layers.objectMaskBlob = await validatedSavedCutout(layers.maskBlob, layers.objectMaskBlob, layers.perception);
        if (!layers.objectMaskBlob) {
          delete layers.objectMaskUrl;
          delete layers.objectBbox;
          scene.transparentBg = false;
        }
        layers.masterBlob = await restoreBlankTemplate(layers.masterBlob, layers.maskBlob, layers.perception, layers.objectMaskBlob);
      }
    }
    return result;
  } catch {
    return null;
  }
}

export async function cacheLastSelectionSession(session: CachedSelectionSession): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(cleanSession(session), 'last_variations');
      store.put('select_variation' as CachedSessionKind, 'last_session_kind');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Cache is best-effort
  }
}

export async function loadCachedSelectionSession(): Promise<CachedSelectionSession | null> {
  try {
    const db = await openDb();
    const result = await new Promise<CachedSelectionSession | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('last_variations');
      req.onsuccess = () => resolve((req.result as CachedSelectionSession) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return result;
  } catch {
    return null;
  }
}

// Pre-structured-clone sessions contained a PNG + ZIP. Convert without touching
// the user's files. Keep the old copy on decoding failures or a concurrent edit.
async function upgradeArchive(db: IDBDatabase) {
  const old = await new Promise<Blob | undefined>((resolve, reject) => {
    const store = db.transaction(STORE_NAME).objectStore(STORE_NAME);
    const flag = store.get('legacy_archive');
    flag.onerror = () => reject(flag.error);
    flag.onsuccess = () => {
      if (!flag.result) return resolve(undefined);
      const req = store.get('last_scene');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    };
  });
  if (!(old instanceof Blob)) return;
  const { scrubLegacyArchive } = await import('./mockupArchive');
  const cleaned = await scrubLegacyArchive(old);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const flag = store.get('legacy_archive');
    flag.onsuccess = () => {
      if (flag.result) {
        store.put(cleaned, 'last_scene');
        store.delete('legacy_archive');
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export async function getLastCachedSessionKind(): Promise<CachedSessionKind | null> {
  try {
    const db = await openDb();
    try { await upgradeArchive(db); }
    catch {
      const { notify } = await import('../store/useNotificationStore');
      notify('An old recovery file could not be cleaned. Save your work and clear site data on this device.', 'error');
    }
    const kind = await new Promise<CachedSessionKind | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const reqKind = store.get('last_session_kind');
      const reqScene = store.getKey('last_scene');
      const reqVars = store.getKey('last_variations');
      tx.oncomplete = () => {
        const k = reqKind.result as CachedSessionKind | undefined;
        if (k === 'select_variation' && reqVars.result) resolve('select_variation');
        else if (k === 'studio' && reqScene.result) resolve('studio');
        else if (reqScene.result) resolve('studio');
        else if (reqVars.result) resolve('select_variation');
        else resolve(null);
      };
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return kind;
  } catch {
    return null;
  }
}

export async function clearCachedMockup(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete('legacy_archive');
      store.delete('last_scene');
      store.delete('last_variations');
      store.delete('last_session_kind');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore
  }
}
