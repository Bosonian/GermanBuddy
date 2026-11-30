// Auto-saves the active reading session (text, title, headings, sentence index)
// in IndexedDB so mobile tab reloads never lose your place in a long PDF/EPUB.
// Silently returns null when IndexedDB is unavailable and never throws.

const DB_NAME = 'hearshot-session';
const STORE = 'state';
const KEY = 'last';

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

export function createSessionStore({ idb = globalThis.indexedDB } = {}) {
  if (!idb) return null;
  let opening = null;

  function openDb() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const req = idb.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(STORE)) {
            req.result.createObjectStore(STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          opening = null;
          reject(req.error);
        };
      });
    }
    return opening;
  }

  return {
    async load() {
      try {
        const db = await openDb();
        const tx = db.transaction(STORE, 'readonly');
        const data = await reqPromise(tx.objectStore(STORE).get(KEY));
        return data && typeof data.text === 'string' && data.text.trim() ? data : null;
      } catch {
        return null;
      }
    },

    async save({ text, title = '', headings = [], current = 0, total = 0 }) {
      if (!text || !text.trim()) return;
      try {
        const db = await openDb();
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({ text, title, headings, current, total, savedAt: Date.now() }, KEY);
        await txDone(tx);
      } catch {
        /* storage unavailable or quota exceeded */
      }
    },

    async clear() {
      try {
        const db = await openDb();
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).delete(KEY);
        await txDone(tx);
      } catch {
        /* ignore */
      }
    },
  };
}
