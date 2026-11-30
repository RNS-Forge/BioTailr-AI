/**
 * BioTailr AI — Browser-Local IndexedDB & Privacy Storage Manager.
 * Persists uploaded PDFs, reconstructed DocumentModels, assets, and preferences
 * strictly inside the user's browser (zero external uploads).
 */

const DB_NAME = 'biotailr_studio_db';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const MAX_SAVED_PROJECTS = 12;

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        const store = db.createObjectStore(STORE_PROJECTS, { keyPath: 'docId' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Could not open IndexedDB.'));
  });
}

export async function saveProjectToIndexedDb({ docId, filename, originalBytes, documentModel }) {
  if (!docId || !documentModel) return null;
  try {
    const db = await openDb();
    const rawCopy = originalBytes ? new Uint8Array(originalBytes).buffer : null;
    const record = {
      docId,
      filename: filename || documentModel.filename || 'document.pdf',
      pageCount: documentModel.page_count || documentModel.pages?.length || 1,
      fileSizeBytes: documentModel.file_size_bytes || (originalBytes ? originalBytes.byteLength : 0),
      sha256: documentModel.sha256 || '',
      updatedAt: new Date().toISOString(),
      originalBytes: rawCopy,
      documentModel: structuredClone(documentModel),
    };

    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readwrite');
      tx.objectStore(STORE_PROJECTS).put(record);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });

    // Prune oldest records if exceeding MAX_SAVED_PROJECTS
    const all = await listSavedProjects();
    if (all.length > MAX_SAVED_PROJECTS) {
      for (const stale of all.slice(MAX_SAVED_PROJECTS)) {
        await deleteProjectFromIndexedDb(stale.docId);
      }
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('biotailr_last_doc_id', docId);
    }
    return record;
  } catch (e) {
    console.warn('[StorageManager] Save skipped:', e.message || e);
    return null;
  }
}

export async function listSavedProjects() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readonly');
      const req = tx.objectStore(STORE_PROJECTS).getAll();
      req.onsuccess = () => {
        const rows = (req.result || []).map((r) => ({
          docId: r.docId,
          filename: r.filename,
          pageCount: r.pageCount,
          fileSizeBytes: r.fileSizeBytes,
          updatedAt: r.updatedAt,
        }));
        rows.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    return [];
  }
}

export async function loadProjectFromIndexedDb(docId) {
  if (!docId) return null;
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readonly');
      const req = tx.objectStore(STORE_PROJECTS).get(docId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    return null;
  }
}

export async function getMostRecentProject() {
  const lastId = typeof localStorage !== 'undefined' ? localStorage.getItem('biotailr_last_doc_id') : null;
  if (lastId) {
    const hit = await loadProjectFromIndexedDb(lastId);
    if (hit) return hit;
  }
  const rows = await listSavedProjects();
  if (!rows.length) return null;
  return await loadProjectFromIndexedDb(rows[0].docId);
}

export async function deleteProjectFromIndexedDb(docId) {
  if (!docId) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readwrite');
      tx.objectStore(STORE_PROJECTS).delete(docId);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    if (typeof localStorage !== 'undefined' && localStorage.getItem('biotailr_last_doc_id') === docId) {
      localStorage.removeItem('biotailr_last_doc_id');
    }
  } catch (e) {}
}

export async function getStorageStats() {
  const projects = await listSavedProjects();
  let usedBytes = projects.reduce((acc, p) => acc + (p.fileSizeBytes || 0), 0);
  let quotaBytes = 0;
  try {
    if (navigator?.storage?.estimate) {
      const est = await navigator.storage.estimate();
      if (typeof est.usage === 'number') usedBytes = est.usage;
      if (typeof est.quota === 'number') quotaBytes = est.quota;
    }
  } catch (e) {}

  return {
    projectCount: projects.length,
    usedBytes,
    quotaBytes,
    opfsSupported: Boolean(navigator?.storage?.getDirectory),
  };
}

export async function clearAllLocalData() {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readwrite');
      tx.objectStore(STORE_PROJECTS).clear();
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {}

  if (typeof localStorage !== 'undefined') {
    Object.keys(localStorage)
      .filter((k) => k.startsWith('biotailr_'))
      .forEach((k) => localStorage.removeItem(k));
  }
  if (typeof caches !== 'undefined') {
    try {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.includes('transformers') || n.includes('biotailr')).map((n) => caches.delete(n)));
    } catch (e) {}
  }
}
