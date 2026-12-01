// Tests for Tier 1-3 playback & Studio reliability upgrades:
// - Dual-<audio> preloading & seamless standby swap on 'ended'
// - Consecutive Studio clip stitching into one multi-sentence playback clip
// - Studio adopt() edge-silence trimming & room-tone padding
// - Reader.skipSeconds(-15 / +15) navigation & bounds clamping
// - Studio POST /lines batching when status.batch === true, 503 non-blacklisting, and studio.retry()
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Reader } from '../src/reader/reader.js';
import { Studio } from '../src/studio/studio.js';
import { splitText } from '../src/text/splitter.js';

const RATE = 24000;

class FakeAudio extends EventTarget {
  constructor() {
    super();
    this.src = '';
    this.currentTime = 0;
    this.playbackRate = 1;
    this.defaultPlaybackRate = 1;
    this.ended = false;
    this.loadCalls = 0;
    this.playCalls = 0;
    this.pauseCalls = 0;
  }
  load() {
    this.loadCalls++;
  }
  play() {
    this.playCalls++;
    return Promise.resolve();
  }
  pause() {
    this.pauseCalls++;
  }
}

function makeWavBuffer(samples = 2400, amplitude = 0) {
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  v.setUint32(0, 0x52494646);
  v.setUint32(4, 36 + samples * 2, true);
  v.setUint32(8, 0x57415645);
  v.setUint32(12, 0x666d7420);
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true);
  v.setUint32(28, RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  v.setUint32(36, 0x64617461);
  v.setUint32(40, samples * 2, true);
  if (amplitude) {
    const pcm = new Int16Array(buf, 44, samples);
    for (let i = 0; i < samples; i++) pcm[i] = Math.round(amplitude * Math.sin(i / 10));
  }
  return buf;
}

function arrayBufferToBase64(buf) {
  return Buffer.from(buf).toString('base64');
}

const settle = async (n = 40) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function makeTwoClipEngine(secondsPerSentence = 3) {
  return {
    device: 'wasm',
    dtype: 'uint8',
    sampleRate: RATE,
    async phonemize(texts) {
      return texts.map((t) => (typeof t === 'string' ? 'a'.repeat(Math.max(10, t.length)) : t.parts.map(() => 'a'.repeat(10))));
    },
    async render({ phonemes, assemble }) {
      const count = assemble ? assemble.pauses.length : 1;
      const samplesPerSent = Math.round(secondsPerSentence * RATE);
      const pcm = new Int16Array(samplesPerSent * count);
      pcm.fill(500);
      const offsets = Array.from({ length: count + 1 }, (_, k) => k * samplesPerSent);
      return { assembled: true, pcm, offsets, method: assemble?.plain ? 'plain' : 'timings', problem: '', tokens: phonemes.length, sampleRate: RATE, ms: 40 };
    },
  };
}

test('dual-<audio> preloads next clip onto standbyAudio and swaps seamlessly on ended', async () => {
  globalThis.Audio = FakeAudio;
  let blobId = 0;
  const createdUrls = [];
  const revokedUrls = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => {
    const u = `blob:dual-${++blobId}`;
    createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u) => revokedUrls.push(u);

  try {
    const reader = new Reader(makeTwoClipEngine(3), { idleAhead: 20, bufferAhead: 20 });
    // Two separate paragraphs so planner creates distinct clips for sentence 0 and sentence 1.
    reader.load(splitText('First paragraph sentence.\n\nSecond paragraph sentence.'));
    await settle(60);

    reader.play();
    await settle(20);
    const firstAudio = reader.audio;
    const preloadedAudio = reader.standbyAudio;
    assert.notEqual(firstAudio, preloadedAudio);
    assert.equal(reader.loaded.first, 0);
    assert.ok(reader.standbyClip && reader.standbyClip.first === 1, 'next clip preloaded on standbyAudio');
    const preloadedUrl = reader.standbyUrl;
    const blobsBeforeEnd = createdUrls.length;
    const playsBeforeEnd = preloadedAudio.playCalls;

    // Finishing clip 0 swaps in the preloaded standbyAudio without creating a duplicate blob for clip 1.
    firstAudio.dispatchEvent(new Event('ended'));
    assert.equal(reader.audio, preloadedAudio, 'reader.audio swapped to preloaded element');
    assert.equal(reader.standbyAudio, firstAudio);
    assert.equal(reader.url, preloadedUrl);
    assert.equal(reader.loaded.first, 1);
    assert.equal(reader.current, 1);
    assert.equal(createdUrls.length, blobsBeforeEnd, 'no new blob allocated during gapless swap');
    assert.equal(preloadedAudio.playCalls, playsBeforeEnd + 1, 'preloaded element started playing on swap');
    assert.ok(revokedUrls.length >= 1, 'previous clip URL revoked after swap');
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

test('consecutive Studio clips stitch into one multi-sentence playback clip', async () => {
  globalThis.Audio = FakeAudio;
  if (typeof URL.createObjectURL !== 'function') {
    let id = 0;
    URL.createObjectURL = () => `blob:stitch-${++id}`;
    URL.revokeObjectURL = () => {};
  }
  const neverEngine = {
    device: null,
    phonemize: () => new Promise(() => {}),
    render: () => new Promise(() => {}),
  };
  const reader = new Reader(neverEngine);
  reader.setStudioOnly(true);
  reader.load(splitText('One. Two. Three.'));
  reader.setStudioVoice('af_aoede');

  for (let i = 0; i < 3; i++) {
    reader.adopt(i, new Int16Array(2400), { epoch: reader.epoch, voice: 'af_aoede', sig: reader.signature(i) });
  }
  reader.play();
  assert.equal(reader.state, 'playing');
  assert.equal(reader.loaded.first, 0);
  assert.equal(reader.loaded.last, 2, 'three consecutive Studio sentences stitched into one clip');
  assert.equal(reader.loaded.offsets.length, 4);
  assert.equal(reader.standbyClip, null, 'nothing after stitched clip 0..2');
});

test('adopt() trims excess edge silence and adds room tone on real speech signal while preserving zero test buffers', () => {
  globalThis.Audio = FakeAudio;
  const neverEngine = { device: null, phonemize: () => new Promise(() => {}), render: () => new Promise(() => {}) };
  const reader = new Reader(neverEngine);
  reader.setStudioOnly(true);
  reader.load(splitText('Real speech line. Zero buffer line.'));
  reader.setStudioVoice('af_aoede');

  // 0.6s leading silence + 0.5s speech + 0.6s trailing silence
  const realPcm = new Int16Array(Math.round(1.7 * RATE));
  const speechStart = Math.round(0.6 * RATE);
  const speechEnd = Math.round(1.1 * RATE);
  for (let i = speechStart; i < speechEnd; i++) {
    realPcm[i] = Math.round(12000 * Math.sin(i / 8));
  }
  reader.adopt(0, realPcm, { epoch: reader.epoch, voice: 'af_aoede', sig: reader.signature(0) });
  const trimmed = reader.segments[0].clip.pcm;
  assert.ok(trimmed.length < realPcm.length, `expected excess edge silence trimmed (${trimmed.length} < ${realPcm.length})`);
  // Tail contains non-zero -72 dB room tone (at least some non-zero samples in the pause tail)
  const tailSlice = trimmed.subarray(trimmed.length - Math.round(0.2 * RATE));
  assert.ok(tailSlice.some((v) => v !== 0), 'pause tail uses room tone instead of dead zero');

  // Synthetic silent buffer (peak <= 16) keeps exact length + pause behavior
  const zeroPcm = new Int16Array(2400);
  reader.adopt(1, zeroPcm, { epoch: reader.epoch, voice: 'af_aoede', sig: reader.signature(1) });
  assert.ok(reader.segments[1].clip.pcm.length > 2400);
});

test('skipSeconds jumps forward and backward ~15s and clamps to document bounds', async () => {
  globalThis.Audio = FakeAudio;
  if (typeof URL.createObjectURL !== 'function') {
    let id = 0;
    URL.createObjectURL = () => `blob:skip-${++id}`;
    URL.revokeObjectURL = () => {};
  }
  const reader = new Reader(makeTwoClipEngine(5), { idleAhead: 60, bufferAhead: 60 });
  reader.load(splitText(Array.from({ length: 8 }, (_, i) => `Sentence ${i + 1}.`).join('\n\n')));
  await settle(80);

  reader.skipSeconds(15); // 3 sentences × 5 s = 15 s -> index 3
  assert.equal(reader.current, 3);
  reader.skipSeconds(-15);
  assert.equal(reader.current, 0);
  reader.skipSeconds(-15); // clamps at 0
  assert.equal(reader.current, 0);
  reader.skipSeconds(500); // clamps at last sentence
  assert.equal(reader.current, 7);
});

test('Studio batches lines via POST /lines when batch: true, preserves lines on 503, and supports retry()', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  let statusBatch = true;
  let failLineWith503 = false;
  let down = false;
  const wavB64 = arrayBufferToBase64(makeWavBuffer(240, 1000));

  class FakeReader extends EventTarget {
    constructor(texts) {
      super();
      this.state = 'idle';
      this.voice = 'af_heart';
      this.sentences = texts.map((text) => ({ text }));
      this.segments = [];
      this.current = 0;
      this.epoch = 1;
      this.studioVoice = null;
      this.adopted = [];
    }
    setStudioVoice(v) { this.studioVoice = v; }
    deliveries() { return this.sentences.map((s) => ({ parts: [{ text: s.text, lang: 'en' }] })); }
    isFresh(i) { return Boolean(this.segments[i]); }
    signature(i) { return `sig${i}`; }
    adopt(index, pcm, { voice }) {
      this.segments[index] = { clip: { studio: voice } };
      this.adopted.push(index);
      return true;
    }
  }

  const reader = new FakeReader(['One.', 'Two.', 'Three.', 'Four.']);
  const studio = new Studio(reader, {
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ call: `${init.method} ${path}`, body });
      if (down) throw new TypeError('offline');
      if (path === '/start' || path === '/status') {
        return { status: 200, json: async () => ({ state: 'ready', batch: statusBatch }) };
      }
      if (path === '/lines') {
        if (failLineWith503) return { status: 503, json: async () => ({ error: 'not ready' }) };
        return {
          status: 200,
          json: async () => ({
            results: body.lines.map((l) => ({ id: l.id, status: 200, wav_b64: wavB64, rec: { result: 'ok' } })),
          }),
        };
      }
      if (path === '/line') {
        if (failLineWith503) return { status: 503, json: async () => ({ error: 'not ready' }) };
        return { status: 200, json: async () => ({}), arrayBuffer: async () => makeWavBuffer(240, 1000) };
      }
      throw new Error(`Unexpected ${path}`);
    },
  });

  // 1. Batch endpoint fetches 4 sentences in one POST /lines call
  studio.configure({ on: true, url: 'https://helper.example', key: 'k' });
  reader.state = 'playing';
  reader.dispatchEvent(new Event('state'));
  await settle(40);

  const batchCalls = calls.filter((c) => c.call === 'POST /lines');
  assert.equal(batchCalls.length, 1);
  assert.equal(batchCalls[0].body.lines.length, 3, 'sentences 1..3 batched in one POST /lines while playing 0');
  assert.deepEqual(reader.adopted, [1, 2, 3]);

  // 2. Repeated 503s never blacklist a sentence into studio.failed
  statusBatch = false;
  failLineWith503 = true;
  reader.sentences.push({ text: 'Five.' });
  reader.dispatchEvent(new Event('generated'));
  await settle(20);
  t.mock.timers.tick(8000);
  await settle(20);
  assert.equal(studio.failed.size, 0, '503 must not permanently blacklist lines');

  // 3. studio.retry() recovers from error state
  down = true;
  studio.retry();
  await settle(20);
  assert.equal(studio.state, 'error');
  down = false;
  failLineWith503 = false;
  studio.retry();
  await settle(40);
  assert.equal(studio.state, 'ready');
  assert.ok(reader.adopted.includes(4), 'line 5 recovered after studio.retry()');
});
