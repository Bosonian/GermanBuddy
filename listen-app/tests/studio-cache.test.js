// Tests for Studio persistent caching (src/studio/cache.js) and adaptive look-ahead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Studio } from '../src/studio/studio.js';
import { selectEvictions, createStudioCache } from '../src/studio/cache.js';

function wav(samples = 240) {
  const b = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(b);
  v.setUint32(0, 0x52494646); v.setUint32(4, 36 + samples * 2, true); v.setUint32(8, 0x57415645);
  v.setUint32(12, 0x666d7420); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 24000, true); v.setUint32(28, 48000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  v.setUint32(36, 0x64617461); v.setUint32(40, samples * 2, true);
  return b;
}

class FakeReader extends EventTarget {
  constructor(texts) {
    super();
    this.state = 'idle';
    this.voice = 'af_heart';
    this.sentences = texts.map((text) => ({ text }));
    this.segments = [];
    this.current = 0;
    this.hearsCurrent = false;
    this.epoch = 1;
    this.studioVoice = null;
    this.adopted = [];
  }
  setStudioVoice(v) { this.studioVoice = v; }
  deliveries() { return this.sentences.map((s) => ({ parts: [{ text: s.text, lang: 'en' }] })); }
  isFresh(i) { return Boolean(this.segments[i]); }
  signature(i) { return `sig${i}`; }
  adopt(index, pcm, { voice }) { this.segments[index] = { clip: { studio: voice } }; this.adopted.push(index); return true; }
  go(state) { this.state = state; this.dispatchEvent(new Event('state')); }
}

const json = (status, body) => ({ status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });
const audio = () => ({ status: 200, json: async () => ({}), arrayBuffer: async () => wav() });
const settle = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

test('selectEvictions drops oldest entries until both byte and count limits are met', () => {
  const recs = [
    { id: 'c', at: 300, bytes: 100 },
    { id: 'a', at: 100, bytes: 100 },
    { id: 'b', at: 200, bytes: 100 },
    { id: 'd', at: 400, bytes: 100 },
  ];
  assert.deepEqual(selectEvictions(recs, { maxBytes: 500, maxEntries: 10 }), []);
  assert.deepEqual(selectEvictions(recs, { maxBytes: 250, maxEntries: 10 }), ['a', 'b']);
  assert.deepEqual(selectEvictions(recs, { maxBytes: 1000, maxEntries: 3 }), ['a']);
  assert.equal(createStudioCache({ idb: undefined }), null, 'gracefully returns null without indexedDB');
});

test('Studio persists rendered lines to cache and reuses them on reload without POST /line', async () => {
  const store = new Map();
  const cache = {
    async get(id) { return store.get(id) ?? null; },
    async set(id, pcm) { store.set(id, new Int16Array(pcm)); },
  };
  const texts = ['First line.', 'Second line.'];

  // First visit: renders both lines via helper and stores them in persistent cache.
  const calls1 = [];
  const r1 = new FakeReader(texts);
  const s1 = new Studio(r1, {
    cache,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      calls1.push(`${init.method} ${path}`);
      return path === '/line' ? audio() : json(200, { state: 'ready' });
    },
  });
  s1.configure({ on: true, url: 'https://helper.example', key: 'k', warm: true });
  await settle();
  assert.equal(calls1.filter((c) => c === 'POST /line').length, 2);
  assert.equal(store.size, 2);
  assert.deepEqual(r1.adopted, [0, 1]);

  // Second visit (new Studio instance, empty in-memory Map): serves both from cache with 0 POST /line!
  const calls2 = [];
  const r2 = new FakeReader(texts);
  const s2 = new Studio(r2, {
    cache,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      calls2.push(`${init.method} ${path}`);
      return path === '/line' ? audio() : json(200, { state: 'ready' });
    },
  });
  s2.configure({ on: true, url: 'https://helper.example', key: 'k', warm: true });
  await settle();
  assert.equal(calls2.filter((c) => c === 'POST /line').length, 0, 'cached lines do not spend Colab calls');
  assert.deepEqual(r2.adopted, [0, 1]);
});

test('Studio adaptive look-ahead warms only idleAhead sentences while idle, then expands on Play', async () => {
  const texts = Array.from({ length: 15 }, (_, i) => `Sentence ${i + 1}.`);
  const lineCalls = [];
  const reader = new FakeReader(texts);
  const studio = new Studio(reader, {
    cache: null,
    idleAhead: 3,
    ahead: 10,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/line') lineCalls.push(JSON.parse(init.body).text);
      return path === '/line' ? audio() : json(200, { state: 'ready' });
    },
  });
  studio.configure({ on: true, url: 'https://helper.example', key: 'k', warm: true });
  await settle(60);

  // Idle: stopped at 3 sentences instead of all 15
  assert.equal(lineCalls.length, 3);
  assert.deepEqual(reader.adopted, [0, 1, 2]);

  // Press Play: expands to ahead (10 sentences from current + 1 = indices 1..10)
  reader.go('playing');
  await settle(100);
  assert.equal(lineCalls.length, 11, 'expands from 3 to 11 sentences (0..10) when listening');
  assert.equal(reader.adopted.length, 11);
});
