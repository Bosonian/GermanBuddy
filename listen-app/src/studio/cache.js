// Persistent on-device cache for rendered Studio lines (IndexedDB, LRU-capped).
//
// Keeps rendered 16-bit PCM clips keyed by `lineId` across reloads and mobile
// tab evictions so re-listening to a text never spends Colab compute units
// twice. Metadata ({ id, at, bytes }) lives in its own object store so `get`
// bumps LRU timestamps without rewriting PCM and `prune` never reads PCM blobs.
// Silently returns null when IndexedDB is unavailable (e.g. Node tests or
// restricted private browsing) and never throws on storage quota errors.

const DB_NAME = 'hearshot-studio-audio';
const DB_VERSION = 2;
const LINES_STORE = 'lines';
const META_STORE = 'meta';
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
        const req = idb.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (event) => {
          const db = req.result;
          // Recreate cleanly if upgrading from v1's combined store so stale
          // records without metadata entries don't linger.
          if (event.oldVersion === 1 && db.objectStoreNames.contains(LINES_STORE)) {
            db.deleteObjectStore(LINES_STORE);
          }
          if (!db.objectStoreNames.contains(LINES_STORE)) {
            db.createObjectStore(LINES_STORE, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(META_STORE)) {
            const meta = db.createObjectStore(META_STORE, { keyPath: 'id' });
            meta.createIndex('at', 'at');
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
    const tx = db.transaction([META_STORE, LINES_STORE], 'readwrite');
    const metaStore = tx.objectStore(META_STORE);
    const linesStore = tx.objectStore(LINES_STORE);
    // Only tiny metadata records are read here; PCM blobs stay untouched on disk.
    const meta = await reqPromise(metaStore.index('at').getAll());
    const toDrop = selectEvictions(meta, { maxBytes, maxEntries });
    for (const id of toDrop) {
      metaStore.delete(id);
      linesStore.delete(id);
    }
    await txDone(tx);
  }

  return {
    async get(id) {
      try {
        const db = await openDb();
        const tx = db.transaction([LINES_STORE, META_STORE], 'readwrite');
        const rec = await reqPromise(tx.objectStore(LINES_STORE).get(id));
        if (!rec || !rec.pcm) return null;
        // Touch only the tiny metadata record — never rewrite the PCM blob.
        tx.objectStore(META_STORE).put({ id, at: Date.now(), bytes: rec.pcm.byteLength });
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
        const tx = db.transaction([LINES_STORE, META_STORE], 'readwrite');
        tx.objectStore(LINES_STORE).put({ id, pcm: buf });
        tx.objectStore(META_STORE).put({ id, at: Date.now(), bytes: buf.byteLength });
        await txDone(tx);
        await prune(db);
      } catch {
        /* storage full or blocked: stay in RAM only */
      }
    },
  };
}
