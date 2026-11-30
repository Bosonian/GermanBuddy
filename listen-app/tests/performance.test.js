// Tests for mobile responsiveness & memory optimizations:
// - Mobile device heuristics & WebGPU/WASM selection (src/engine/device.js)
// - Reader sliding look-ahead buffer (backpressure) & prepareFull()
// - Rolling PCM memory eviction & jump cleanup
// - Worker-assembled clip handoff (zero main-thread DSP)
// - Lazy delivery signatures, cached counts & throttled 'time' events
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isMobileDevice, defaultWasmThreads, selectDevice } from '../src/engine/device.js';
import { Reader } from '../src/reader/reader.js';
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
  }
  play() { return Promise.resolve(); }
  pause() {}
}

// Stub URL.createObjectURL / revokeObjectURL if not present in Node.
if (typeof URL.createObjectURL !== 'function') {
  let id = 0;
  URL.createObjectURL = () => `blob:fake-${++id}`;
  URL.revokeObjectURL = () => {};
}

const settle = async (n = 40) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

/**
 * Fake voice engine that produces fixed-duration speech per sentence.
 * When `workerAssemble` is true, returns pre-assembled Int16 PCM directly
 * (mirroring kokoro.worker.js).
 */
function makeEngine({ secondsPerSentence = 4, workerAssemble = true, failGroup = false } = {}) {
  const calls = [];
  const engine = {
    device: 'wasm',
    dtype: 'uint8',
    sampleRate: RATE,
    async phonemize(texts) {
      return texts.map((t) => (typeof t === 'string' ? 'a'.repeat(Math.max(10, t.length)) : t.parts.map((p) => 'a'.repeat(Math.max(10, p.text.length)))));
    },
    async render({ phonemes, assemble }) {
      calls.push({ phonemes, assemble });
      const count = assemble ? assemble.pauses.length : 1;
      const samplesPerSent = Math.round(secondsPerSentence * RATE);
      if (workerAssemble && assemble) {
        if (failGroup && count > 1) {
          return { assembled: true, pcm: null, offsets: null, method: 'failed', problem: '', tokens: phonemes.length, sampleRate: RATE, ms: 50 };
        }
        const total = samplesPerSent * count;
        const pcm = new Int16Array(total);
        pcm.fill(1000);
        const offsets = Array.from({ length: count + 1 }, (_, k) => k * samplesPerSent);
        return { assembled: true, pcm, offsets, method: assemble.plain ? 'plain' : 'timings', problem: '', tokens: phonemes.length, sampleRate: RATE, ms: 50 };
      }
      // Raw float fallback (e.g. custom/mock engine without worker assembly)
      const samples = new Float32Array(samplesPerSent);
      for (let i = 0; i < samples.length; i++) samples[i] = 0.25 * Math.sin(i / 15);
      return { samples, durations: null, tokens: phonemes.length, sampleRate: RATE, ms: 50 };
    },
  };
  return { engine, calls };
}

function makeDoc(n) {
  return splitText(Array.from({ length: n }, (_, i) => `Sentence number ${i + 1} has several ordinary words.`).join('\n\n'));
}

test('device heuristics: phones and tablets default to wasm with capped threads, desktop keeps webgpu', () => {
  const s25 = { userAgentData: { mobile: true }, hardwareConcurrency: 8, userAgent: 'Mozilla/5.0 (Linux; Android 15; SM-S938B)' };
  const androidTablet = { userAgentData: { mobile: false, platform: 'Android' }, hardwareConcurrency: 8, userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X910)' };
  const androidUaOnly = { hardwareConcurrency: 4, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile' };
  const ipadSafari = { hardwareConcurrency: 8, maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' };
  const desktop = { userAgentData: { mobile: false, platform: 'Linux' }, hardwareConcurrency: 12, maxTouchPoints: 0, userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' };

  assert.equal(isMobileDevice(s25), true);
  assert.equal(isMobileDevice(androidTablet), true);
  assert.equal(isMobileDevice(androidUaOnly), true);
  assert.equal(isMobileDevice(ipadSafari), true);
  assert.equal(isMobileDevice(desktop), false);

  assert.equal(defaultWasmThreads(s25), 3); // 8 cores -> half = 4, capped at 3 on mobile
  assert.equal(defaultWasmThreads(androidTablet), 3);
  assert.equal(defaultWasmThreads(ipadSafari), 3);
  assert.equal(defaultWasmThreads(androidUaOnly), 2); // 4 cores -> 2
  assert.equal(defaultWasmThreads(desktop), 4); // desktop max 4

  assert.equal(selectDevice({ mode: 'auto', webgpu: true, mobile: true }), 'wasm');
  assert.equal(selectDevice({ mode: 'auto', webgpu: true, mobile: false }), 'webgpu');
  assert.equal(selectDevice({ mode: 'webgpu', webgpu: true, mobile: true }), 'webgpu'); // explicit opt-in still works
  assert.equal(selectDevice({ mode: 'webgpu-fp16', webgpu: true, mobile: true }), 'webgpu');
  assert.equal(selectDevice({ mode: 'wasm', webgpu: true, mobile: false }), 'wasm');
  assert.equal(selectDevice({ mode: 'webgpu', webgpu: false, mobile: false }), 'wasm');
});

test('sliding look-ahead buffer: stops at idleAhead while idle, expands on play, finishes on prepareFull', async () => {
  globalThis.Audio = FakeAudio;
  const { engine, calls } = makeEngine({ secondsPerSentence: 5 });
  const reader = new Reader(engine, { idleAhead: 12, bufferAhead: 25, maxBufferBytes: Infinity });
  reader.load(makeDoc(20)); // 20 paragraphs × 5 s = 100 s total
  await settle(60);

  // Idle: stops after ~12 s (~3 sentences), NOT all 20
  const idleCalls = calls.length;
  assert.ok(idleCalls >= 2 && idleCalls <= 5, `expected bounded idle prep, got ${idleCalls} calls`);
  assert.equal(reader.buffered, true);
  assert.equal(reader.complete, false);

  // Playing: expands up to ~25 s (~5 sentences), still stops well short of 20
  reader.play();
  await settle(60);
  const playCalls = calls.length;
  assert.ok(playCalls > idleCalls, 'playing expands buffer past idleAhead');
  assert.ok(playCalls <= 8, `expected bounded playback buffer, got ${playCalls} calls`);
  assert.equal(reader.buffered, true);

  // Jumping ahead resumes buffering from the new position
  reader.jumpTo(10, { play: true });
  await settle(60);
  assert.ok(reader.segments[10] && reader.segments[12], 'prepares ahead from jump target');
  assert.equal(reader.segments[19], null, 'still does not synthesize end of book yet');

  // prepareFull() disables backpressure and completes the entire document
  reader.prepareFull();
  await settle(150);
  assert.equal(reader.complete, true);
  assert.equal(reader.buffered, false);
  assert.equal(reader.readyCount, 20);
  assert.ok(reader.toWav() !== null);
});

test('short documents under idleAhead finish completely automatically for instant download', async () => {
  globalThis.Audio = FakeAudio;
  const { engine } = makeEngine({ secondsPerSentence: 3 });
  const reader = new Reader(engine, { idleAhead: 25, bufferAhead: 90 });
  reader.load(makeDoc(3)); // 9 s < 25 s
  await settle(60);

  assert.equal(reader.complete, true);
  assert.equal(reader.buffered, false);
  assert.equal(reader.readyCount, 3);
});

test('rolling memory eviction bounds PCM bytes without evicting loaded or nearby clips', async () => {
  globalThis.Audio = FakeAudio;
  // Each 5 s sentence = 5 * 24000 * 2 = 240,000 bytes (~240 KB).
  // Cap at 750 KB (~3 clips), keepBehind = 5 s, bufferAhead = 10 s.
  const { engine } = makeEngine({ secondsPerSentence: 5 });
  const reader = new Reader(engine, { idleAhead: 10, bufferAhead: 10, keepBehind: 5, maxBufferBytes: 750_000 });
  reader.load(makeDoc(15));
  await settle(60);

  // Jump forward across the book; early clips should be evicted once we exceed 750 KB.
  reader.jumpTo(8, { play: true });
  await settle(60);
  assert.equal(reader.segments[0], null, 'old clips left behind after jump are evicted');
  assert.ok(reader.segments[8], 'current clip is preserved');
  assert.ok(reader.bufferedBytes <= 960_000, `bufferedBytes (${reader.bufferedBytes}) stays bounded near cap`);
});

test('worker-assembled path avoids main-thread DSP and falls back to single on failed cut', async () => {
  globalThis.Audio = FakeAudio;
  const { engine, calls } = makeEngine({ secondsPerSentence: 2, workerAssemble: true, failGroup: true });
  const reader = new Reader(engine, { idleAhead: 25, bufferAhead: 90 });
  // One paragraph with 4 short sentences so planner tries a multi-sentence group.
  reader.load(splitText('One short line. Two short lines. Three short lines. Four short lines.'));
  await settle(80);

  assert.ok(calls.some((c) => c.assemble !== null), 'passes assemble spec to worker');
  assert.equal(reader.complete, true, 'recovers from worker failed group cut by making sentences singly');
});

test('lazy signatures avoid eager JSON.stringify over the whole book', () => {
  globalThis.Audio = FakeAudio;
  const { engine } = makeEngine();
  const reader = new Reader(engine, { idleAhead: 0, bufferAhead: 0 });
  reader.load(makeDoc(100));
  // Accessing signature(0) should populate only index 0, leaving index 99 uncomputed.
  assert.ok(typeof reader.signature(0) === 'string');
  const cached = [...reader.directed.values()][0];
  assert.notEqual(cached.sigs[0], undefined);
  assert.equal(cached.sigs[99], undefined);
});

test('time events are throttled during continuous playback but fire immediately on sentence change', async () => {
  globalThis.Audio = FakeAudio;
  const { engine } = makeEngine({ secondsPerSentence: 5 });
  const reader = new Reader(engine, { idleAhead: 20, bufferAhead: 20 });
  reader.load(splitText('First sentence here. Second sentence here.'));
  await settle(60);

  reader.play();
  await settle(10);
  let timeEvents = 0;
  let sentenceEvents = 0;
  reader.addEventListener('time', () => timeEvents++);
  reader.addEventListener('sentence', () => sentenceEvents++);

  // Simulate 10 rapid timeupdate events inside the same sentence (< 66 ms apart).
  for (let i = 0; i < 10; i++) {
    reader.audio.currentTime = 0.1 + i * 0.01;
    reader.audio.dispatchEvent(new Event('timeupdate'));
  }
  assert.ok(timeEvents <= 2, `expected throttled time events, got ${timeEvents}`);
  assert.equal(sentenceEvents, 0);
});

test('toggling expressive reading mid-flight tags completed clip with old signature and re-renders', async () => {
  globalThis.Audio = FakeAudio;
  let releaseFirst;
  let renderCount = 0;
  const engine = {
    device: 'wasm',
    dtype: 'uint8',
    sampleRate: RATE,
    async phonemize(texts) {
      return texts.map((t) => (typeof t === 'string' ? 'a'.repeat(20) : t.parts.map(() => 'a'.repeat(20))));
    },
    async render({ phonemes, assemble }) {
      renderCount++;
      if (renderCount === 1) await new Promise((r) => (releaseFirst = r));
      const count = assemble ? assemble.pauses.length : 1;
      const samplesPerSent = RATE * 2;
      const pcm = new Int16Array(samplesPerSent * count);
      const offsets = Array.from({ length: count + 1 }, (_, k) => k * samplesPerSent);
      return { assembled: true, pcm, offsets, method: 'plain', problem: '', tokens: phonemes.length, sampleRate: RATE, ms: 50 };
    },
  };
  const reader = new Reader(engine, { idleAhead: 25, bufferAhead: 90 });
  // A whispered quote whose delivery signature differs between expressive on vs off.
  reader.load(splitText('She whispered, "Be very quiet now."'));
  await settle(20);
  assert.equal(renderCount, 1);

  const oldSig = reader.signature(0);
  reader.setExpressive(false); // toggle while first render is still in flight
  const newSig = reader.signature(0);
  assert.notEqual(oldSig, newSig);

  releaseFirst();
  await settle(60);

  // Reader must have recognized the in-flight clip as stale and re-rendered with newSig.
  assert.ok(renderCount >= 2, `expected re-render after expressive toggle, got ${renderCount}`);
  assert.equal(reader.isFresh(0), true);
  assert.equal(reader.segments[0].clip.sigs[0], newSig);
});

test('stale currently-heard sentence is still re-prepared once look-ahead buffer is full', async () => {
  globalThis.Audio = FakeAudio;
  const { engine } = makeEngine({ secondsPerSentence: 5 });
  const reader = new Reader(engine, { idleAhead: 10, bufferAhead: 12, maxBufferBytes: Infinity });
  reader.load(makeDoc(10));
  await settle(60);

  reader.play();
  await settle(60);
  assert.equal(reader.current, 0);
  assert.equal(reader.loaded.voice, 'af_heart');

  // Switch voice while sentence 0 is being heard: ahead sentences (1..3) fill bufferAhead (12s),
  // and then stale sentence 0 MUST also be re-prepared in the new voice.
  reader.setVoice('am_adam');
  await settle(80);
  assert.equal(reader.isFresh(0), true, 'stale heard sentence is re-prepared in new voice even when buffer ahead is full');
  assert.equal(reader.segments[0].clip.voice, 'am_adam');
});
