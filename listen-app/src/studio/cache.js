// Persistent on-device cache for rendered Studio lines (IndexedDB, LRU-capped).
//
// Keeps rendered 16-bit PCM clips keyed by `lineId` across reloads and mobile
// tab evictions so re-listening to a text never spends Colab compute units
// twice. Silently returns null when IndexedDB is unavailable (e.g. Node tests
// or restricted private browsing) and never throws on storage quota errors.

const DB_NAME = 'hearshot-studio-audio';
const STORE = 'lines';
export const MAX_CACHE_BYTES = 25 * 1024 * 1024; // ~25 MB (~8–9 min of 24 kHz 16-bit PCM)
export const MAX_CACHE_ENTRIES = 400;

/** Pure LRU eviction helper: returns ids to drop so total bytes and count stay within limits. */
export function selectEvictions(records, { maxBytes = MAX_CACHE_BYTES, maxEntries = MAX_CACHE_ENTRIES } = {}) {
  let bytes = 0;
  for (const r of records) bytes += r.bytes || 0;
  let count = records.length;
  if (bytes <= maxBytes && count <= maxEntries) return [];
  const oldestFirst = [...records].sort((a, b) => (a.at || 0) - (b.at || 0));
  const drop = [];
  for (const r of oldestFirst) {
    if (bytes <= maxBytes && count <= maxEntries) break;
    drop.push(r.id);
    bytes -= r.bytes || 0;
    count--;
  }
  return drop;
}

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

/**
 * Opens an IndexedDB-backed LRU cache for Studio Int16Array clips, or returns
 * null when IndexedDB is not available in this environment.
 */
export function createStudioCache({ maxBytes = MAX_CACHE_BYTES, maxEntries = MAX_CACHE_ENTRIES, idb = globalThis.indexedDB } = {}) {
  if (!idb) return null;
  let opening = null;

  function openDb() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const req = idb.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) {
            const store = db.createObjectStore(STORE, { keyPath: 'id' });
            store.createIndex('at', 'at');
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

  async function prune(db) {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const meta = [];
    await new Promise((resolve, reject) => {
      const cursorReq = store.index('at').openCursor();
      cursorReq.onsuccess = () => {
        const cur = cursorReq.result;
        if (!cur) return resolve();
        meta.push({ id: cur.value.id, at: cur.value.at, bytes: cur.value.bytes });
        cur.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    const toDrop = selectEvictions(meta, { maxBytes, maxEntries });
    for (const id of toDrop) store.delete(id);
    await txDone(tx);
  }

  return {
    async get(id) {
      try {
        const db = await openDb();
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const rec = await reqPromise(store.get(id));
        if (!rec || !rec.pcm) return null;
        // Refresh LRU timestamp in the same transaction.
        store.put({ ...rec, at: Date.now() });
        await txDone(tx);
        return new Int16Array(rec.pcm);
      } catch {
        return null;
      }
    },

    async set(id, pcm) {
      if (!pcm || !pcm.byteLength || pcm.byteLength > maxBytes) return;
      try {
        const db = await openDb();
        const buf = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength);
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({ id, pcm: buf, bytes: buf.byteLength, at: Date.now() });
        await txDone(tx);
        await prune(db);
      } catch {
        /* storage full or blocked: stay in RAM only */
      }
    },
  };
}
