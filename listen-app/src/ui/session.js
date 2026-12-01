// Auto-saves the active reading session (text, title, headings, sentence index)
// in IndexedDB so mobile tab reloads never lose your place in a long PDF/EPUB.
// Stores the document text once (`doc`) and updates only the tiny position
// record (`pos`) as sentences advance, avoiding multi-MB writes during playback.
// Silently returns null when IndexedDB is unavailable and never throws.

const DB_NAME = 'hearshot-session';
const STORE = 'state';
const DOC_KEY = 'doc';
const POS_KEY = 'pos';
const LEGACY_KEY = 'last';
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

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

/** Fast fingerprint of a document's text without hashing megabytes on every save. */
function fingerprint(text) {
  const sample = text.length <= 512 ? text : text.slice(0, 256) + '\0' + text.slice(-256);
  let h = 2166136261;
  for (let i = 0; i < sample.length; i++) {
    h ^= sample.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

export function createSessionStore({ idb = globalThis.indexedDB, now = () => Date.now(), maxAgeMs = SESSION_MAX_AGE_MS } = {}) {
  if (!idb) return null;
  let opening = null;
  let currentDocId = null;
  let currentText = null;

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

  async function saveDoc({ text, title = '', headings = [], current = 0, total = 0 }) {
    if (!text || !text.trim()) return;
    const docId = fingerprint(text);
    const savedAt = now();
    currentDocId = docId;
    currentText = text;
    try {
      const db = await openDb();
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      store.put({ docId, text, title, headings, savedAt }, DOC_KEY);
      store.put({ docId, current, total, savedAt }, POS_KEY);
      store.delete(LEGACY_KEY);
      await txDone(tx);
    } catch {
      /* storage unavailable or quota exceeded */
    }
  }

  async function savePosition({ current = 0, total = 0 }) {
    if (!currentDocId) return;
    try {
      const db = await openDb();
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ docId: currentDocId, current, total, savedAt: now() }, POS_KEY);
      await txDone(tx);
    } catch {
      /* storage unavailable or quota exceeded */
    }
  }

  async function clear() {
    currentDocId = null;
    currentText = null;
    try {
      const db = await openDb();
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      store.delete(DOC_KEY);
      store.delete(POS_KEY);
      store.delete(LEGACY_KEY);
      await txDone(tx);
    } catch {
      /* ignore */
    }
  }

  return {
    async load() {
      try {
        const db = await openDb();
        const tx = db.transaction(STORE, 'readonly');
        const store = tx.objectStore(STORE);
        const [doc, pos, legacy] = await Promise.all([
          reqPromise(store.get(DOC_KEY)),
          reqPromise(store.get(POS_KEY)),
          reqPromise(store.get(LEGACY_KEY)),
        ]);
        const base = doc && typeof doc.text === 'string' && doc.text.trim()
          ? {
              text: doc.text,
              title: doc.title || '',
              headings: doc.headings || [],
              current: pos && pos.docId === doc.docId ? pos.current || 0 : 0,
              total: pos && pos.docId === doc.docId ? pos.total || 0 : 0,
              savedAt: Math.max(doc.savedAt || 0, pos && pos.docId === doc.docId ? pos.savedAt || 0 : 0),
              docId: doc.docId,
            }
          : legacy && typeof legacy.text === 'string' && legacy.text.trim()
            ? { ...legacy, docId: fingerprint(legacy.text) }
            : null;
        if (!base) return null;
        if (maxAgeMs > 0 && base.savedAt && now() - base.savedAt > maxAgeMs) {
          clear().catch(() => {});
          return null;
        }
        currentDocId = base.docId;
        currentText = base.text;
        return base;
      } catch {
        return null;
      }
    },

    saveDoc,
    savePosition,

    /** Saves document once on change, or only updates position for the same text. */
    async save(payload) {
      if (!payload?.text || !payload.text.trim()) return;
      if (payload.text === currentText && currentDocId) {
        return savePosition({ current: payload.current, total: payload.total });
      }
      return saveDoc(payload);
    },

    clear,
  };
}
