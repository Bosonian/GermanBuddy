// The Reader turns a list of sentences into continuous speech.
//
// - It asks the voice engine for one model call at a time. A call covers
//   several neighbouring sentences of a paragraph (see flow/plan.js for the
//   rules), which makes the reading flow like one connected thought. The
//   result is one "clip" with the exact start of every sentence in it
//   (flow/assemble.js).
// - Work starts with the sentence being listened to and goes forward, so
//   playback can start as soon as the first (small) call is ready. It keeps
//   going until the whole document is done, which makes the download possible.
// - Clips are played through one <audio> element. The browser changes tempo
//   there without changing pitch, so the tempo slider is instant. Which
//   sentence is being heard is worked out from the playback position, many
//   times a second, for the highlight.
// - Each clip remembers the voice and speed it was made with. Changing the
//   voice (or a big tempo change, see schedule.js) never stops the sound:
//   what is already prepared keeps playing, the text from the next sentence
//   on is re-made in small calls first, and at the first sentence boundary
//   where the new voice is ready the player switches clips.
// - Every sentence has a delivery (director/director.js): what is said (the
//   spoken form: "2.5 million euros" for "€2.5 million"), in which style and
//   language. Spoken forms always apply; the styles, and German and Spanish
//   sounds, only while "Expressive reading" is on (reader.expressive). A
//   styled call carries a style offset and its own speed to the voice model,
//   and is made louder or brighter afterwards where the style asks for it. A
//   sentence whose delivery changes inside it is made once per style and cut
//   together (flow/assemble.js, spliceParts). Each clip remembers the delivery
//   of its sentences, so switching the setting re-makes only the sentences
//   whose delivery really changes (none, in ordinary prose).
//
// Any "source" (pasted text today; files, web pages later) just calls
// reader.load(sentences).
//
// Events (listen with reader.addEventListener):
//   'state'      reader.state is now 'idle' | 'waiting' | 'playing' | 'paused'
//   'sentence'   reader.current changed
//   'generated'  preparation progressed (reader.readyCount, reader.prepRatio)
//   'time'       playback position moved (reader.position, 0..1)
//   'slow'       playback ran dry and this device prepares more slowly than it plays
//   'call'       a model call started: event.detail = reader.inFlight
//   'error'      event.detail = { error, fatal }
//
// For the page's waiting ring the reader also reports (read only; none of it
// changes what is prepared when): reader.inFlight, the model call under way,
// and reader.waitMs(), about how long until the current sentence can be heard.
import { toInt16, wavBlob, silentWav } from './audio.js';
import { bakedSpeedFor, speedFactor, prepRatio, predictMs, listenPerToken, expectedCallMs } from './schedule.js';
import { chooseStart, planCall, sizeRule, freshAhead, takeoverStart, firstWords, callLength, MAX_SENTENCES } from '../flow/plan.js';
import { assembleCall, plainClip, designedPause, sentenceAt, spliceParts, KEEP } from '../flow/assemble.js';
import { silentEdges, cosFade, roomTone, makeRandom } from '../flow/signal.js';
import { direct, plainDelivery, styleKey } from '../director/director.js';
import { styleShift, styledSpeed, afterEffects } from '../director/styles.js';
import { isMobileDevice } from '../engine/device.js';

const SPEED_SETTLE_MS = 1000; // wait for the tempo slider to rest before re-preparing at a new speed
// On the graphics chip (WebGPU) one model call occupies the chip until it is
// done, and the phone's own animations (for example the app switcher) stutter
// meanwhile. So calls there are kept shorter: about 180 phonemes is 2 or 3
// sentences, roughly 12 s of speech, about 7 s of work at 1.6x real time.
// While the page is hidden, and for a few seconds after it comes back, calls
// are shorter still. The look-ahead keeps the joins between calls natural.
export const GPU_CAP = 180;
const GPU_CAP_HIDDEN = 100;
const GPU_REST_MS = 100; // a short break between calls on the graphics chip
const GPU_REST_MOBILE_MS = 250; // longer breather on mobile GPUs shared with the UI compositor
const WASM_REST_MS = 20; // brief cooperative yield between WASM calls so UI/audio stay smooth
const WASM_REST_MOBILE_MS = 60;
const MAX_STITCH_SENTENCES = 12; // max consecutive 1-sentence Studio clips stitched into one <audio> blob
const MAX_STITCH_SECONDS = 60;
const MIDWORD_OVERSHOOT_MS = 80; // defer background clip takeover to next boundary if already past start
const VISIBLE_SETTLE_MS = 5000;
const REFILL_SECONDS = 5; // after running dry mid-reading, gather this much before carrying on
// Sliding look-ahead buffer & memory cap: avoids burning CPU/GPU and RAM
// synthesizing hours of a long PDF or EPUB far ahead of the listener.
export const BUFFER_AHEAD_SECONDS = 90; // while playing/waiting: stay ~90 s ahead
export const IDLE_AHEAD_SECONDS = 25; // before Play or while paused: warm ~25 s ahead
export const KEEP_BEHIND_SECONDS = 60; // keep at least ~60 s behind the cursor when evicting
export const MAX_BUFFER_BYTES = 32 * 1024 * 1024; // ~32 MB (~11 min of 24 kHz 16-bit PCM)
const TIME_EMIT_MS = 66; // ~15 Hz progress-bar updates during continuous playback
const RATE = 24000;
// For the waiting ring only: finding a sentence's phonemes before its call
// (a few tenths of a second), and listening seconds per character of text
// before anything has been measured.
const PHONEMIZE_GUESS_MS = 300;
const SECONDS_PER_CHAR_GUESS = 0.065;

// How many model calls a sentence's delivery needs: one per style (a spliced sentence has several).
function renderCount(delivery) {
  return delivery?.spliced ? new Set(delivery.parts.map((p) => styleKey(p.style))).size : 1;
}

// The part with the most phonemes (its style is used when a spliced sentence is made in one go).
function mainPart(known) {
  let best = 0;
  known.parts.forEach((p, k) => {
    if (p.length > known.parts[best].length) best = k;
  });
  return best;
}

// The style of a call made in one go: its sentences' style, or for a spliced
// sentence made quickly ("urgent"), that of its longest part.
function callStyle(delivery, known) {
  return delivery.spliced ? delivery.parts[mainPart(known)].style : delivery.parts[0].style;
}

export class Reader extends EventTarget {
  #modelAbsentAt = -Infinity; // last time waitMs() saw the voice model not loaded
  #segVersion = 0; // bumps whenever segments change (invalidates O(1) counts cache)
  #countsCache = null;
  #lastTimeEmitAt = 0;

  constructor(engine, {
    gpuCap = GPU_CAP,
    bufferAhead = BUFFER_AHEAD_SECONDS,
    idleAhead = IDLE_AHEAD_SECONDS,
    keepBehind = KEEP_BEHIND_SECONDS,
    maxBufferBytes = MAX_BUFFER_BYTES,
  } = {}) {
    super();
    this.engine = engine;
    this.gpuCap = gpuCap; // phonemes per call on the graphics chip (adjustable with ?gpucap=N)
    this.bufferAhead = bufferAhead;
    this.idleAhead = idleAhead;
    this.keepBehind = keepBehind;
    this.maxBufferBytes = maxBufferBytes;
    this.prepareAll = false; // true when preparing the full document for WAV download
    this.buffered = false; // true when preparation paused because the look-ahead buffer is full
    this.shownAt = 0; // when the page last became visible
    this.sentences = [];
    // segments[i] = { clip, k }: sentence i is sentence number k of that clip.
    // A clip is { pcm: Int16Array, offsets, first, last, voice, speed }, where
    // sentence k of the clip runs from offsets[k] to offsets[k + 1] (samples,
    // including the pause after it).
    this.segments = [];
    this.current = 0;
    this.state = 'idle';
    this.voice = 'af_heart';
    this.tempo = 1;
    this.speed = 1; // the speed new clips are made at (follows the tempo, see schedule.js)
    this.expressive = true; // "Expressive reading": the director's styles and foreign sounds
    this.studioVoice = null; // the studio voice in use (src/studio/studio.js), or null: studio clips count only while it matches
    this.studioOnly = false; // "Studio only": the device's voice makes nothing, only studio clips are heard
    this.directed = new Map(); // 'a' | 'b' + on/off -> { deliveries, sigs } per sentence
    this.sizing = 'adaptive'; // or 'ramp' (fixed 1, 2, 4, full calls; for tests)
    this.failedCount = 0;
    this.stats = []; // per model call: { tokens, ms, seconds, speed }
    this.calls = []; // per model call, for tests and curiosity: what was planned and how it went
    // Reporting for the waiting ring (never used for planning):
    this.inFlight = null; // the model call under way: { first, last, tokens, expectedMs, startedAt }
    this.prior = []; // { tokens, ms } of calls on an earlier visit, until this visit has measured one
    this.overheads = []; // recent time per call beyond the model's own (queue, transfer, cutting), ms
    this.phonemes = new Map(); // phonemeKey() -> per sentence { ph, parts, head, n, headN }
    this.single = new Set(); // sentences that must be made on their own (a group could not be cut apart)
    this.ordinal = 0; // model calls since the text was loaded
    this.epoch = 0; // bumps when new text is loaded
    this.busy = false;
    this.halted = false; // the engine could not load; wait for retry()
    this.loaded = null; // the clip in the <audio> element
    this.refilling = false; // ran dry mid-reading: wait for a little lead before carrying on
    this.starting = false; // the listener pressed Play (or jumped) and waits for the first sound
    this.slowNoticed = false;
    this.speedTimer = null;
    this.frame = null;
    this.url = null;
    this.unlocked = false;
    this.silentUrl = null;

    this.audio = this.#createAudio();
    this.standbyAudio = this.#createAudio();
    this.standbyUrl = null;
    this.standbyClip = null;
    // On phones a hidden page is frozen after a while unless sound is playing.
    // When it comes back, carry on preparing (and playing, if it was).
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        this.shownAt = performance.now();
        this.#pump();
        if (this.state === 'waiting' && this.segments[this.current]) this.#startAt(this.current);
      });
    }
  }

  // ---- loading -----------------------------------------------------------

  load(sentences) {
    this.stop();
    this.sentences = sentences;
    this.epoch++;
    this.segments = new Array(sentences.length).fill(null);
    this.#segVersion++;
    this.prepareAll = false;
    this.buffered = false;
    this.phonemes.clear();
    this.directed.clear();
    this.single.clear();
    this.calls = [];
    this.ordinal = 0;
    this.failedCount = 0;
    this.slowNoticed = false;
    this.#emit('generated');
    this.#emit('sentence');
    this.#pump();
  }

  /** Prepares the whole document (disabling the look-ahead pause and eviction) so it can be downloaded. */
  prepareFull() {
    if (this.prepareAll || !this.sentences.length) return;
    this.prepareAll = true;
    this.buffered = false;
    this.#emit('generated');
    this.#pump();
  }

  setVoice(voice) {
    if (voice === this.voice) return;
    this.voice = voice;
    if (this.standbyClip && !this.standbyClip.studio) this.#clearStandby();
    if (!this.studioOnly) this.engine.prefetchVoice?.(voice); // start fetching its data file right away
    this.#emit('generated'); // "prepared" counts only clips in the new voice
    this.#pump();
  }

  setTempo(tempo) {
    this.tempo = tempo;
    this.#applyRate();
    // Re-preparing at a different speed costs work, so only do it once the
    // slider has come to rest, and only when the speed step really changes.
    clearTimeout(this.speedTimer);
    const settle = () => {
      const speed = bakedSpeedFor(this.tempo);
      if (speed === this.speed) return;
      this.speed = speed;
      this.#emit('generated');
      this.#pump();
    };
    if (this.segments.some(Boolean)) this.speedTimer = setTimeout(settle, SPEED_SETTLE_MS);
    else settle(); // nothing prepared yet: nothing to throw away
  }

  /**
   * "Expressive reading" on or off. Like a voice change, it never stops the
   * sound: sentences whose delivery changes are re-made from the next one on.
   */
  setExpressive(on) {
    on = Boolean(on);
    if (on === this.expressive) return;
    this.expressive = on;
    this.#emit('generated');
    this.#pump();
  }

  retry() {
    this.halted = false;
    this.#pump();
  }

  // ---- studio voice ---------------------------------------------------------

  /**
   * Which studio voice may be heard (null: none). Studio clips made in another
   * voice, or all of them when it is switched off, are replaced by the device's
   * own voice from the next sentence on, like after a voice change.
   */
  setStudioVoice(voice) {
    if (voice === this.studioVoice) return;
    this.studioVoice = voice;
    if (this.standbyClip?.studio) this.#clearStandby();
    this.#emit('generated');
    this.#pump();
  }

  /**
   * "Studio only" on or off. On: the device's voice makes nothing more (and is
   * never asked), sentences it made are let go, and playback waits for each
   * sentence until the studio has made it. Off: as before; the device's voice
   * prepares again, and sentences the studio could not make are made by it.
   */
  setStudioOnly(on) {
    on = Boolean(on);
    if (on === this.studioOnly) return;
    this.studioOnly = on;
    this.refilling = false; // (the device's pace no longer decides when playback carries on)
    this.#clearStandby();
    for (let i = 0; i < this.segments.length; i++) {
      const clip = this.segments[i]?.clip;
      if (clip && (on ? !clip.studio : clip.skipped)) this.segments[i] = null;
    }
    this.#segVersion++;
    if (on && this.loaded && !this.loaded.studio) {
      // The device's voice is heard: stop it at once and wait for the studio's version.
      if (this.state === 'playing' || this.state === 'waiting') this.#startAt(this.current);
      else {
        this.audio.pause();
        this.loaded = null;
      }
    }
    this.#emit('generated');
    this.#pump();
  }

  /**
   * Takes one sentence made by the studio voice (16-bit samples at 24 kHz,
   * without the pause after it). Returns false when it is not wanted any more:
   * other text was loaded, the studio voice changed, or the sentence is being
   * heard right now (it is never swapped under the listener). `skipped`
   * ("Studio only"): the studio could not make it; it is passed over with
   * just its pause, and counted in studioSkipped.
   */
  adopt(index, pcm, { epoch, voice, sig, skipped = false }) {
    if (epoch !== this.epoch || voice !== this.studioVoice || !this.sentences[index]) return false;
    if (sig !== this.signature(index)) return false; // what is said changed meanwhile (setting, accent)
    const active = this.state === 'playing' || this.state === 'paused';
    if (active && this.#holdsCurrent() && index === this.current) return false;
    const n = this.sentences.length;
    const endsParagraph = index === n - 1 || this.sentences[index + 1].para !== this.sentences[index].para;
    const pauseSec = designedPause(this.sentences[index], endsParagraph);
    let whole;
    if (!skipped && pcm.length > 0) {
      let peak = 0;
      for (let i = 0; i < pcm.length; i++) {
        const a = Math.abs(pcm[i]);
        if (a > peak) peak = a;
      }
      if (peak > 16) {
        const f32 = new Float32Array(pcm.length);
        for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i] / 32768;
        const { lead, trail } = silentEdges(f32);
        const a = Math.max(0, Math.round((lead - KEEP) * RATE));
        const b = Math.max(a, f32.length - Math.max(0, Math.round((trail - KEEP) * RATE)));
        const trimmed = cosFade(f32.slice(a, b), 0.004, 0.004);
        const remainingTrail = Math.max(0, trail - (f32.length - b) / RATE);
        const gapSec = Math.max(0, pauseSec - remainingTrail - KEEP);
        const tone = roomTone(gapSec, makeRandom(index + 1));
        const combined = new Float32Array(trimmed.length + tone.length);
        combined.set(trimmed);
        combined.set(tone, trimmed.length);
        whole = toInt16(combined);
      } else {
        const pause = Math.round(pauseSec * RATE);
        whole = new Int16Array(pcm.length + pause);
        whole.set(pcm);
      }
    } else {
      const pause = Math.round(pauseSec * RATE);
      whole = new Int16Array(pcm.length + pause);
      whole.set(pcm);
    }
    const clip = { pcm: whole, offsets: [0, whole.length], first: index, last: index, voice: this.voice, speed: 1, studio: voice, sigs: [sig] };
    if (skipped) clip.skipped = true;
    this.#store(clip);
    return true;
  }

  /** True when the sentence at the current position is in the player (heard now, or paused in it). */
  get hearsCurrent() {
    return this.#holdsCurrent();
  }

  // ---- delivery -----------------------------------------------------------

  // 'a' (American) or 'b' (British): the voice's accent.
  #lang() {
    return this.voice[0] === 'b' ? 'b' : 'a';
  }

  // Phonemes depend on the accent and on the setting (foreign sounds only when expressive).
  #phonemeKey() {
    return `${this.#lang()}${this.expressive ? '+' : ''}`;
  }

  /** The delivery of every sentence under the current voice accent and setting (see director/director.js). */
  deliveries() {
    return this.#directed().deliveries;
  }

  #directed() {
    const key = this.#phonemeKey();
    if (!this.directed.has(key)) {
      const british = this.#lang() === 'b';
      const deliveries = this.expressive ? direct(this.sentences, { british }) : this.sentences.map((s) => plainDelivery(s, { british }));
      // Signatures are computed lazily per sentence on first access (avoids eager
      // JSON.stringify over thousands of sentences when opening an EPUB or PDF).
      this.directed.set(key, { deliveries, sigs: new Array(deliveries.length) });
    }
    return this.directed.get(key);
  }

  #sig(i) {
    const d = this.#directed();
    if (d.sigs[i] === undefined) d.sigs[i] = JSON.stringify(d.deliveries[i].parts);
    return d.sigs[i];
  }

  // True when a clip no longer matches the current voice, speed or delivery of its sentences.
  #outdated(clip) {
    if (!clip) return false;
    if (clip.sources) return clip.sources.some((c) => this.#outdated(c));
    if (clip.studio) return clip.studio !== this.studioVoice || clip.sigs[0] !== this.#sig(clip.first);
    if (clip.voice !== this.voice || clip.speed !== this.speed) return true;
    return clip.sigs ? clip.sigs.some((s, k) => s !== this.#sig(clip.first + k)) : false;
  }

  // ---- transport ---------------------------------------------------------

  /** Call directly from a click/tap: phones only allow sound started by a tap. */
  play() {
    if (!this.sentences.length) return;
    this.#unlock();
    if (this.state === 'playing' || this.state === 'waiting') return;
    this.refilling = false;
    this.starting = true;
    if (this.state === 'paused' && this.#holdsCurrent() && !this.audio.ended) {
      this.#setState('playing');
      this.audio.play().catch((e) => this.#playFailed(e));
      this.#pump(); // expand look-ahead from idleAhead to bufferAhead
    } else {
      this.#startAt(this.current);
    }
  }

  pause() {
    if (this.state !== 'playing' && this.state !== 'waiting') return;
    this.audio.pause();
    this.#setState('paused');
  }

  toggle() {
    if (this.state === 'playing' || this.state === 'waiting') this.pause();
    else this.play();
  }

  stop() {
    this.audio.pause();
    this.loaded = null;
    this.#clearStandby();
    this.current = 0;
    this.refilling = false;
    this.#setState('idle');
    this.#emit('sentence');
    this.#emit('time');
  }

  next() {
    if (this.current < this.sentences.length - 1) this.jumpTo(this.current + 1);
  }

  previous() {
    if (this.current > 0) this.jumpTo(this.current - 1);
  }

  /** Skips forward or backward by roughly `deltaSec` seconds of speech, clamping to document bounds. */
  skipSeconds(deltaSec) {
    const n = this.sentences.length;
    if (!n || !Number.isFinite(deltaSec) || deltaSec === 0) return;
    let target = this.current;
    let acc = 0;
    const goal = Math.abs(deltaSec);
    if (deltaSec > 0) {
      while (target < n - 1 && acc < goal) {
        acc += this.#seconds(target) ?? this.#guessSeconds(target);
        target++;
      }
    } else {
      while (target > 0 && acc < goal) {
        target--;
        acc += this.#seconds(target) ?? this.#guessSeconds(target);
      }
    }
    this.jumpTo(target);
  }

  /** Moves to a sentence. Keeps playing if playing; `play: true` always plays. */
  jumpTo(index, { play = false } = {}) {
    if (!this.sentences.length) return;
    this.current = Math.max(0, Math.min(index, this.sentences.length - 1));
    this.refilling = false;
    this.#emit('sentence');
    if (play) this.#unlock();
    if (play || this.state === 'playing' || this.state === 'waiting') {
      this.starting = true;
      this.#startAt(this.current);
    } else {
      this.audio.pause();
      this.loaded = null;
      this.#clearStandby();
      this.#emit('time');
      this.#pump();
    }
  }

  // ---- results -----------------------------------------------------------

  /** True when sentence i is prepared in the current voice and speed. */
  isFresh(i) {
    const clip = this.segments[i]?.clip;
    if (clip?.studio) return clip.studio === this.studioVoice && clip.sigs[0] === this.#sig(i);
    if (!clip || clip.voice !== this.voice || clip.speed !== this.speed) return false;
    return !clip.sigs || clip.sigs[i - clip.first] === this.#sig(i);
  }

  /** True when sentence i is prepared in full quality (not a quick "urgent" version) in the current voice and speed. */
  isFinal(i) {
    return this.isFresh(i) && !this.segments[i].clip.plain;
  }

  /** What decides how sentence i is said (changes with the setting and the voice's accent). */
  signature(index) {
    return this.#sig(index);
  }

  // Single-pass cached counts for O(1) UI reads (invalidated automatically when
  // segments, voice, speed, expressive or studio state change).
  #counts() {
    const key = `${this.voice}|${this.speed}|${this.expressive}|${this.studioVoice}|${this.studioOnly}|${this.#segVersion}`;
    if (this.#countsCache?.key === key) return this.#countsCache;
    let ready = 0;
    let studio = 0;
    let skipped = 0;
    for (let i = 0; i < this.sentences.length; i++) {
      const clip = this.segments[i]?.clip;
      if (!clip || !this.isFresh(i)) continue;
      if (!clip.plain) ready++;
      if (clip.studio && !clip.skipped) studio++;
      if (clip.skipped) skipped++;
    }
    this.#countsCache = { key, ready, studio, skipped };
    return this.#countsCache;
  }

  /**
   * True when studio sentences (always made at normal speed) sit beside device
   * sentences made at a faster speed: one file of both would change speed from
   * sentence to sentence, so there is no download then.
   */
  get mixedSpeeds() {
    // ("Studio only": every sentence is a studio one, all at normal speed.)
    return !this.studioOnly && this.speed !== 1 && this.studioCount > 0;
  }

  /** How many sentences the studio voice has made (in the studio voice in use). */
  get studioCount() {
    return this.#counts().studio;
  }

  /** "Studio only": how many sentences were passed over because the studio could not make them. */
  get studioSkipped() {
    return this.#counts().skipped;
  }

  /** How many sentences are prepared in full quality in the current voice and speed. */
  get readyCount() {
    return this.#counts().ready;
  }

  /** True when every sentence is prepared in the current voice and speed. */
  get complete() {
    return this.sentences.length > 0 && this.#counts().ready === this.sentences.length;
  }

  /** Approximate PCM audio memory currently held for this document, in bytes. */
  get bufferedBytes() {
    const seen = new Set();
    let bytes = 0;
    for (const seg of this.segments) {
      if (seg && !seen.has(seg.clip)) {
        seen.add(seg.clip);
        bytes += seg.clip.pcm?.byteLength ?? 0;
      }
    }
    return bytes;
  }

  /** True while the old voice is still heard after a voice change. */
  get switching() {
    return this.state !== 'idle' && this.loaded !== null && !this.loaded.studio && this.loaded.voice !== this.voice;
  }

  /** Preparation speed compared with playback (above 1 keeps ahead), or null. */
  get prepRatio() {
    return prepRatio(this.stats, this.tempo);
  }

  /** Playback position through the whole document, 0..1. */
  get position() {
    const n = this.sentences.length;
    if (!n) return 0;
    let within = 0;
    if (this.#holdsCurrent()) {
      const { start, end } = this.#span(this.loaded, this.current);
      within = Math.min(1, Math.max(0, (this.audio.currentTime * RATE - start) / (end - start)));
    }
    return (this.current + within) / n;
  }

  /**
   * About how long (ms) until the current sentence can be heard, for the
   * waiting ring: what is left of the model call under way, plus a call for
   * the current sentence if that one does not cover it, plus (after running
   * dry mid-reading) the time to gather a few seconds of lead. Does not
   * include loading the voice model. 0 when it should be ready now (or is
   * overdue). Only reports; changes nothing.
   */
  waitMs(now = performance.now()) {
    const n = this.sentences.length;
    const i = this.current;
    if (!n) return 0;
    let end = i; // the first sentence from the current one on that is not ready
    while (end < n && this.segments[end]) end++;
    // A call asked for while the voice model is still loading only really
    // starts once it has loaded.
    if (!this.engine.device) this.#modelAbsentAt = now;
    let ms = 0;
    const call = this.inFlight;
    if (call) {
      const started = Math.max(call.startedAt, this.#modelAbsentAt);
      ms = Math.max(0, started + call.expectedMs - now);
      if (call.first <= end && end <= call.last) end = call.last + 1;
    }
    if (end === i) {
      // Nothing for the current sentence is being made yet: it is made on its own next.
      const known = this.phonemes.get(this.#phonemeKey())?.[i];
      const tokens = known?.n || this.sentences[i].text.length;
      ms += (known ? 0 : PHONEMIZE_GUESS_MS) + this.#expectMs(tokens);
      end = i + 1;
    }
    if (this.refilling && end < n) {
      let lead = 0;
      for (let k = i; k < end; k++) lead += this.#seconds(k) ?? this.#guessSeconds(k);
      const ratio = Math.max(0.2, this.prepRatio ?? 1);
      if (lead < REFILL_SECONDS) ms += ((REFILL_SECONDS - lead) * 1000) / ratio;
    }
    return ms;
  }

  // Expected wall-clock time of a model call (for the waiting ring).
  #expectMs(tokens) {
    const overhead = this.overheads.length ? Math.min(...this.overheads) : 0;
    return expectedCallMs(this.stats, tokens, this.prior) + overhead;
  }

  // Listening seconds a sentence that is not prepared yet will give, roughly.
  #guessSeconds(i) {
    const known = this.phonemes.get(this.#phonemeKey())?.[i];
    const perToken = listenPerToken(this.stats);
    if (known?.n && perToken) return (known.n * perToken) / this.tempo;
    return (this.sentences[i].text.length * SECONDS_PER_CHAR_GUESS) / this.tempo;
  }

  /** The whole reading as one WAV file (one voice, one speed), or null if not finished. */
  toWav() {
    if (!this.complete || this.mixedSpeeds || this.studioSkipped) return null; // (skipped: a file with holes)
    const parts = this.segments.map(({ clip, k }) => clip.pcm.subarray(clip.offsets[k], clip.offsets[k + 1]));
    return wavBlob(parts, RATE);
  }

  // ---- playback internals --------------------------------------------------

  // Where sentence i lies inside a clip (samples).
  #span(clip, i) {
    const k = i - clip.first;
    return { start: clip.offsets[k], end: clip.offsets[k + 1] };
  }

  #holdsCurrent() {
    const clip = this.loaded;
    return Boolean(clip) && this.current >= clip.first && this.current <= clip.last;
  }

  // Seconds of listening a prepared sentence gives at the current tempo.
  #seconds(i) {
    const seg = this.segments[i];
    if (!seg) return null;
    const { start, end } = this.#span(seg.clip, i);
    return ((end - start) / RATE) * speedFactor(seg.clip.speed) / this.tempo;
  }

  #createAudio() {
    const el = new Audio();
    el.preload = 'auto';
    el.addEventListener('ended', () => {
      if (el === this.audio) this.#clipEnded();
    });
    // Backup for when animation frames stop (background tab, locked screen).
    el.addEventListener('timeupdate', () => {
      if (el === this.audio) this.#tick();
    });
    return el;
  }

  #clearStandby() {
    this.standbyAudio.pause();
    if (this.standbyUrl && this.standbyUrl !== this.silentUrl) URL.revokeObjectURL(this.standbyUrl);
    this.standbyUrl = null;
    this.standbyClip = null;
  }

  // Builds a playable clip wrapper starting at `index`. Consecutive 1-sentence
  // Studio clips in the same studio voice are stitched zero-copy via wavBlob()
  // so Studio playback avoids reloading <audio> on every sentence.
  #buildPlaybackClip(index) {
    const seg = this.segments[index];
    if (!seg) return null;
    const base = seg.clip;
    if (!base.studio) {
      return {
        clip: base,
        sources: Array.from({ length: base.last - base.first + 1 }, () => base),
        parts: [base.pcm],
        offsets: base.offsets,
        first: base.first,
        last: base.last,
        voice: base.voice,
        speed: base.speed,
        studio: null,
      };
    }
    const parts = [];
    const offsets = [0];
    const sources = [];
    let totalSamples = 0;
    let j = index;
    const maxSamples = MAX_STITCH_SECONDS * RATE;
    while (j < this.sentences.length && j - index < MAX_STITCH_SENTENCES) {
      const c = this.segments[j]?.clip;
      if (!c || c.studio !== base.studio || c.speed !== base.speed || !this.isFresh(j)) break;
      if (j > index && totalSamples + c.pcm.length > maxSamples) break;
      parts.push(c.pcm);
      sources.push(c);
      totalSamples += c.pcm.length;
      offsets.push(totalSamples);
      j++;
    }
    if (!parts.length) {
      return {
        clip: base,
        sources: [base],
        parts: [base.pcm],
        offsets: base.offsets,
        first: base.first,
        last: base.last,
        voice: base.voice,
        speed: base.speed,
        studio: base.studio,
      };
    }
    return {
      clip: base,
      sources,
      parts,
      offsets,
      first: index,
      last: j - 1,
      voice: base.voice,
      speed: base.speed,
      studio: base.studio,
    };
  }

  #preloadNext() {
    if (this.state !== 'playing' || !this.loaded) return;
    const next = this.loaded.last + 1;
    if (next >= this.sentences.length || !this.segments[next]) return;
    const plan = this.#buildPlaybackClip(next);
    if (!plan) return;
    if (
      this.standbyClip &&
      this.standbyClip.first === plan.first &&
      this.standbyClip.last === plan.last &&
      this.standbyClip.sources.length === plan.sources.length &&
      this.standbyClip.sources.every((s, k) => s === plan.sources[k])
    ) {
      return;
    }
    this.#clearStandby();
    this.standbyUrl = URL.createObjectURL(wavBlob(plan.parts, RATE));
    this.standbyAudio.src = this.standbyUrl;
    this.standbyAudio.preservesPitch = this.standbyAudio.webkitPreservesPitch = this.standbyAudio.mozPreservesPitch = true;
    const rate = this.tempo / speedFactor(plan.speed);
    this.standbyAudio.defaultPlaybackRate = rate;
    this.standbyAudio.playbackRate = rate;
    this.standbyAudio.load?.();
    this.standbyClip = plan;
  }

  #startAt(index) {
    this.current = index;
    const seg = this.segments[index];
    if (!seg) {
      // Silence the previous sentence, but let the "unlock" sound finish.
      if (this.audio.src !== this.silentUrl) this.audio.pause();
      this.loaded = null;
      this.#clearStandby();
      this.#setState('waiting');
      this.#pump();
      return;
    }
    const standbyValid =
      this.standbyClip &&
      index >= this.standbyClip.first &&
      index <= this.standbyClip.last &&
      this.standbyClip.sources.every((s, k) => this.segments[this.standbyClip.first + k]?.clip === s);

    const loadedValid =
      this.loaded &&
      index >= this.loaded.first &&
      index <= this.loaded.last &&
      this.loaded.sources.every((s, k) => this.segments[this.loaded.first + k]?.clip === s);

    if (standbyValid) {
      const oldAudio = this.audio;
      const oldUrl = this.url;
      if (oldAudio.src !== this.silentUrl) oldAudio.pause();
      this.audio = this.standbyAudio;
      this.standbyAudio = oldAudio;
      this.url = this.standbyUrl;
      this.loaded = this.standbyClip;
      this.standbyUrl = null;
      this.standbyClip = null;
      if (oldUrl && oldUrl !== this.silentUrl) URL.revokeObjectURL(oldUrl);
      const spanStart = this.#span(this.loaded, index).start;
      if (spanStart > 0) this.audio.currentTime = spanStart / RATE;
    } else {
      const a = this.audio;
      if (!loadedValid) {
        const plan = this.#buildPlaybackClip(index);
        if (this.url && this.url !== this.silentUrl) URL.revokeObjectURL(this.url);
        this.url = URL.createObjectURL(wavBlob(plan.parts, RATE));
        a.src = this.url;
        a.preservesPitch = a.webkitPreservesPitch = a.mozPreservesPitch = true;
        this.loaded = plan;
      }
      a.currentTime = this.#span(this.loaded, index).start / RATE;
    }
    this.#applyRate();
    this.#setState('playing');
    this.audio.play().catch((e) => this.#playFailed(e));
    this.starting = false;
    this.#emit('time');
    this.#preloadNext();
    this.#pump();
  }

  // Follows the playback position: moves the highlight, switches to a newer
  // clip (new voice or speed) at the first sentence boundary where one is
  // ready, tops up the sliding look-ahead buffer, and emits throttled 'time'.
  #tick(now = performance.now()) {
    const clip = this.loaded;
    if (!clip || (this.state !== 'playing' && this.state !== 'paused')) return;
    const index = clip.first + sentenceAt(clip.offsets, this.audio.currentTime * RATE);
    if (index !== this.current && this.state === 'playing') {
      this.current = index;
      this.#emit('sentence');
      const seg = this.segments[index];
      const loadedSrc = clip.sources ? clip.sources[index - clip.first] : clip.clip ?? clip;
      if (seg && seg.clip !== loadedSrc) {
        const spanStart = this.#span(clip, index).start;
        const overshootMs = ((this.audio.currentTime * RATE - spanStart) / RATE) * 1000;
        if (overshootMs <= MIDWORD_OVERSHOOT_MS) {
          this.#startAt(index);
          return;
        }
        // Background timeupdate fired mid-word: let this sentence finish and switch cleanly next.
        this.#preloadNext();
      }
      this.#pump();
      this.#lastTimeEmitAt = now;
      this.#emit('time');
      return;
    }
    if (now - this.#lastTimeEmitAt >= TIME_EMIT_MS) {
      this.#lastTimeEmitAt = now;
      this.#emit('time');
    }
  }

  #loop = (now = performance.now()) => {
    this.frame = null;
    if (this.state !== 'playing') return;
    this.#tick(now);
    this.frame = requestAnimationFrame(this.#loop);
  };

  #clipEnded() {
    if (this.state !== 'playing' || !this.loaded) return;
    const next = this.loaded.last + 1;
    if (next < this.sentences.length) {
      this.current = next;
      this.#emit('sentence');
      if (!this.segments[next]) this.#ranDry();
      this.#startAt(next);
    } else {
      this.stop(); // finished: back to the start, ready to play again
    }
  }

  // A clip made at a faster speed is played correspondingly slower, so the
  // listener always hears the chosen tempo.
  #applyRate() {
    const rate = this.tempo / speedFactor(this.loaded ? this.loaded.speed : 1);
    this.audio.defaultPlaybackRate = rate; // survives changing the clip
    this.audio.playbackRate = rate;
    if (this.standbyClip) {
      const standbyRate = this.tempo / speedFactor(this.standbyClip.speed);
      this.standbyAudio.defaultPlaybackRate = standbyRate;
      this.standbyAudio.playbackRate = standbyRate;
    }
  }

  #playFailed(error) {
    if (error?.name === 'AbortError') return; // a newer clip replaced this one
    this.#setState('paused');
    if (error?.name !== 'NotAllowedError') this.#emit('error', { error, fatal: false });
  }

  // Playback caught up with preparation. If this device is simply slower than
  // playback, it would now stop at every call; instead wait until a few
  // seconds are ready before carrying on, and tell the listener once.
  #ranDry() {
    if (this.studioOnly) return; // the studio's pace is not this device's: carry on as soon as the next one is in
    const ratio = this.prepRatio;
    if (ratio === null || ratio >= 1) return; // a one-off hiccup: carry on as soon as possible
    this.refilling = true;
    if (!this.slowNoticed) {
      this.slowNoticed = true;
      this.#emit('slow');
    }
  }

  // Seconds ready to play without a gap from the current sentence (any voice),
  // and whether that reaches the end.
  #readyAhead() {
    let seconds = 0;
    let i = this.current;
    for (; i < this.sentences.length && this.segments[i]; i++) seconds += this.#seconds(i);
    return { seconds, toEnd: i === this.sentences.length };
  }

  #unlock() {
    if (this.unlocked) return;
    this.unlocked = true;
    this.silentUrl = URL.createObjectURL(silentWav());
    this.audio.src = this.silentUrl;
    this.audio.play().catch(() => {});
    this.standbyAudio.src = this.silentUrl;
    this.standbyAudio.play().catch(() => {});
  }

  // ---- preparation ---------------------------------------------------------

  /** The sentence heard right now from an out-of-date clip (it keeps playing), or -1. */
  #heardStale() {
    const active = this.state === 'playing' || this.state === 'paused';
    return active && this.#holdsCurrent() && !this.isFresh(this.current) ? this.current : -1;
  }

  // Makes sure the phonemes of `count` sentences from `start` on are known
  // (a call may use up to 12 sentences plus the one after it).
  // What is said is the director's spoken text (the same as the written text
  // in ordinary prose); `parts` keeps each part's phonemes for a spliced sentence.
  async #ensurePhonemes(start, count = MAX_SENTENCES + 2) {
    const key = this.#phonemeKey();
    const lang = this.#lang();
    const { deliveries } = this.#directed();
    if (!this.phonemes.has(key)) this.phonemes.set(key, new Array(this.sentences.length).fill(null));
    const known = this.phonemes.get(key);
    const wanted = [];
    for (let i = start; i < Math.min(this.sentences.length, start + count); i++) if (!known[i]) wanted.push(i);
    if (!wanted.length) return;
    // Plain English goes as a string (exactly as before the director); other parts with their language.
    const item = (parts) => (parts.length === 1 && parts[0].lang === 'en' && !parts[0].names ? parts[0].text : { parts });
    const texts = wanted.map((i) => item(deliveries[i].parts));
    const heads = wanted.map((i) => {
      const first = deliveries[i].parts[0];
      return item([{ ...first, text: firstWords(first.text) }]);
    });
    let out;
    try {
      out = await this.engine.phonemize([...texts, ...heads], lang);
    } catch (error) {
      if (error.phase !== 'generate') throw error;
      out = []; // unreadable: these sentences are skipped with a short silence
    }
    const asParts = (x) => (Array.isArray(x) ? x : [x ?? '']);
    wanted.forEach((i, j) => {
      const parts = asParts(out[j]);
      const ph = parts.join(' ');
      const head = asParts(out[j + wanted.length]).join(' ');
      known[i] = { ph, parts, head, n: [...ph].length, headN: [...head].length };
    });
  }

  // Longest call allowed now (phonemes): shorter on the graphics chip, and
  // shorter still while the page is hidden or has only just come back.
  #maxPhonemes() {
    if (this.engine.device !== 'webgpu') return Infinity;
    const hidden = typeof document !== 'undefined' && document.hidden;
    const justBack = performance.now() - this.shownAt < VISIBLE_SETTLE_MS;
    return hidden || justBack ? Math.min(this.gpuCap, GPU_CAP_HIDDEN) : this.gpuCap;
  }

  async #pump() {
    // "Studio only": the device's voice is never asked for anything.
    if (this.busy || this.halted || this.studioOnly || !this.sentences.length) return;
    this.busy = true;
    let again = false;
    try {
      again = await this.#prepareNext();
    } catch (error) {
      again = this.#failed(error);
    }
    this.inFlight = null;
    this.busy = false;
    // On the graphics chip, leave it free for a moment between calls (longer on phones).
    // On WASM in browsers, yield briefly once playback isn't blocked on the current sentence.
    if (again && this.engine.device === 'webgpu') {
      setTimeout(() => this.#pump(), isMobileDevice() ? GPU_REST_MOBILE_MS : GPU_REST_MS);
    } else if (
      again &&
      this.engine.device === 'wasm' &&
      typeof window !== 'undefined' &&
      this.state !== 'waiting' &&
      Boolean(this.segments[this.current])
    ) {
      setTimeout(() => this.#pump(), isMobileDevice() ? WASM_REST_MOBILE_MS : WASM_REST_MS);
    } else if (again) {
      this.#pump();
    }
  }

  // Plans and makes one call. Returns true when there may be more to do.
  async #prepareNext() {
    const { epoch, voice, speed, expressive, sentences } = this;
    // The text, voice, speed or setting changed while waiting: plan again.
    const moved = () => epoch !== this.epoch || voice !== this.voice || speed !== this.speed || expressive !== this.expressive;
    const n = sentences.length;
    const stale = this.#heardStale();
    let fresh;
    let start = -1;
    let upgrade = false;

    if (this.prepareAll || (this.bufferAhead === Infinity && this.idleAhead === Infinity)) {
      fresh = sentences.map((_, i) => this.isFresh(i));
      start = chooseStart(fresh, this.current, stale);
      // Everything playable: re-make sentences that were made quickly ("urgent") in full quality.
      if (start < 0) {
        fresh = sentences.map((_, i) => this.isFinal(i));
        start = chooseStart(fresh, this.current);
        upgrade = true;
      }
      if (start < 0) {
        this.buffered = false;
        return false;
      }
    } else {
      // Sliding look-ahead buffer: only prepare up to `limit` seconds ahead of
      // the listener so long PDFs/EPUBs don't thrash CPU/GPU or fill phone RAM.
      const active = this.state === 'playing' || this.state === 'waiting';
      const limit = active ? this.bufferAhead : this.idleAhead;
      let elapsedNow = 0;
      if (this.#holdsCurrent() && this.isFresh(this.current)) {
        const { start: s } = this.#span(this.loaded, this.current);
        elapsedNow = ((this.audio.currentTime - s / RATE) * speedFactor(this.loaded.speed)) / this.tempo;
      }
      let ahead = 0;
      let hitLimit = false;
      for (let i = this.current; i < n; i++) {
        if (i === stale) continue;
        if (!this.isFresh(i)) {
          start = i;
          break;
        }
        const sec = this.#seconds(i) ?? 0;
        ahead += i === this.current ? Math.max(0, sec - elapsedNow) : sec;
        if (ahead >= limit) {
          hitLimit = true;
          break;
        }
      }
      if (start < 0 && stale >= 0 && !this.isFresh(stale)) {
        // Everything ahead is buffered, so redo the stale currently-heard sentence now.
        start = stale;
      }
      if (start < 0) {
        // Reached the end of the document from current (without hitting the buffer cap):
        // upgrade any quick "urgent" clips in the prepared tail so short texts finish cleanly.
        if (!hitLimit) {
          for (let i = this.current; i < n; i++) {
            if (!this.isFinal(i)) {
              start = i;
              upgrade = true;
              break;
            }
          }
        }
        if (start < 0) {
          const wasBuffered = this.buffered;
          this.buffered = !this.complete;
          if (this.buffered !== wasBuffered) this.#emit('generated');
          return false;
        }
      }
      this.buffered = false;
      const winStart = Math.max(0, Math.min(this.current, start) - 2);
      const winEnd = Math.min(n - 1, Math.max(this.current, start) + MAX_SENTENCES + 24);
      fresh = new Array(n);
      for (let i = winStart; i <= winEnd; i++) fresh[i] = upgrade ? this.isFinal(i) : this.isFresh(i);
    }

    const { deliveries } = this.#directed();
    // Only this sentence and the next are needed for a one-sentence call, and
    // only this one for an urgent call (phonemes for 28 texts take about half
    // a second, which would delay the first audio).
    const nothingYet = start === this.current && !this.segments[start] && !upgrade;
    await this.#ensurePhonemes(start, nothingYet ? 1 : 2);
    if (moved()) return true;
    // The opening sentence of a text, or the listener is waiting for the first
    // sound: make this sentence quickly and plainly. (Measured: prepared in
    // full quality while the listener was still about to press Play, the
    // opening sentence made the first sound about 1.8 s later.)
    const urgent = nothingYet && (this.ordinal === 0 || (this.starting && this.state === 'waiting'));
    if (!urgent) {
      await this.#ensurePhonemes(start, 2); // the next sentence: look-ahead and voice row
      if (moved()) return true;
    }
    const phonemes = this.phonemes.get(this.#phonemeKey());
    const measured = this.stats.length > 0;
    const predict = (tokens) => predictMs(this.stats, tokens) ?? 0;
    let seconds;
    if (this.prepareAll || (this.bufferAhead === Infinity && this.idleAhead === Infinity)) {
      seconds = sentences.map((_, i) => this.#seconds(i));
    } else {
      const winStart = Math.max(0, Math.min(this.current, start) - 2);
      const winEnd = Math.min(n - 1, Math.max(this.current, start) + MAX_SENTENCES + 24);
      seconds = new Array(n);
      for (let i = winStart; i <= winEnd; i++) seconds[i] = this.#seconds(i);
    }

    // After a voice, speed or setting change, while the old audio plays on: take over
    // at the first sentence the new audio can be ready for in time.
    const old = this.loaded;
    if (this.state === 'playing' && old && this.#outdated(old) && this.#holdsCurrent() && start > this.current && measured) {
      const alone = (k) => {
        if (!phonemes[k]?.n) return Infinity;
        const call = planCall({ sentences, phonemes, fresh, start: k, rule: { maxSentences: 1, maxMs: Infinity }, single: this.single, deliveries });
        return predict(call.tokens) * renderCount(deliveries[k]);
      };
      await this.#ensurePhonemes(start);
      if (moved()) return true;
      const { end } = this.#span(old, this.current);
      const remaining = Math.max(0, ((end / RATE - this.audio.currentTime) * speedFactor(old.speed)) / this.tempo);
      // (only sentences whose phonemes are known count: up to 13 past `start`)
      start = takeoverStart({ start, current: this.current, remaining, seconds, predictMs: alone, fresh });
      await this.#ensurePhonemes(start, 2);
      if (moved()) return true;
    }

    // How large this call may be (see flow/plan.js).
    let elapsed = 0;
    if (this.#holdsCurrent() && fresh[this.current]) {
      const { start: s } = this.#span(this.loaded, this.current);
      elapsed = ((this.audio.currentTime - s / RATE) * speedFactor(this.loaded.speed)) / this.tempo;
    }
    const budgetSeconds = upgrade ? Infinity : freshAhead({ fresh, seconds, current: this.current, elapsed, start });
    const rule = sizeRule({ ordinal: this.ordinal, budgetSeconds, measured, sizing: this.sizing });
    if (!urgent && rule.maxSentences > 1) {
      await this.#ensurePhonemes(start); // the call may grow: know its neighbours
      if (moved()) return true;
    }
    // The growth floor (see flow/plan.js) only when nothing at all is playable
    // there yet; while old-voice audio can fill in, small calls take over sooner.
    const growth = this.segments[start] ? 0 : listenPerToken(this.stats) / this.tempo;
    const options = { sentences, phonemes, fresh, start, rule, predict, single: this.single, listenPerToken: growth, maxPhonemes: this.#maxPhonemes(), deliveries };
    let call = planCall({ ...options, plain: urgent });
    // Early in a reading, if the full-quality call cannot be ready before the
    // listener needs it, a wait is coming anyway: keep it short with a plain call.
    const listening = this.state === 'playing' || this.state === 'waiting';
    if (!call.plain && !upgrade && listening && this.ordinal < 2 && measured && predict(call.tokens) * renderCount(deliveries[start]) > budgetSeconds * 1000) {
      call = planCall({ ...options, plain: true });
    }

    const indices = [];
    for (let i = call.first; i <= call.last; i++) indices.push(i);
    if (indices.some((i) => !phonemes[i].n)) return this.#giveUp(indices, new Error('Nothing to read in this sentence.'));
    const members = indices.map((i) => phonemes[i].ph);
    if (call.lookahead >= 0) members.push(phonemes[call.lookahead].head);
    // What is said (for the broken-audio check): the spoken text.
    const text = indices.map((i) => deliveries[i].parts.map((p) => p.text).join(' ')).join(' ');

    const endsParagraph = (i) => i === n - 1 || sentences[i + 1].para !== sentences[i].para;
    // Pauses are shortened for faster clips so they sound right when played slower.
    const pauses = indices.map((i) => designedPause(sentences[i], endsParagraph(i)) / speedFactor(speed));
    const joinedInside = indices.map((i) => i < call.last && Boolean(sentences[i].joined));
    const style = callStyle(deliveries[start], phonemes[start]);
    // Offload after-effects, sentence cutting, pauses and 16-bit conversion to
    // the voice worker when the engine supports it (keeps the UI thread idle).
    const assemble = call.spliced && !call.plain
      ? null
      : {
          plain: Boolean(call.plain),
          members,
          lookahead: call.lookahead >= 0,
          pauses,
          joinedInside,
          fadeIn: call.first === 0 ? 0.008 : 0.002,
          seed: call.first + 1,
          effects: style.shelfDb || style.gainDb ? { shelfDb: style.shelfDb, gainDb: style.gainDb } : null,
        };

    // Capture delivery signatures BEFORE awaiting render, so toggling Expressive
    // reading (or accent) mid-flight never tags old-delivery audio as fresh.
    const clipSigs = indices.map((i) => this.#sig(i));

    let result;
    const startedAt = performance.now();
    const renders = call.spliced && !call.plain ? renderCount(deliveries[start]) : 1;
    this.inFlight = { first: call.first, last: call.last, tokens: call.tokens, expectedMs: this.#expectMs(call.tokens) * renders, startedAt };
    this.#emit('call', this.inFlight);
    try {
      result = call.spliced && !call.plain
        ? await this.#renderSpliced({ delivery: deliveries[start], known: phonemes[start], voice, speed, text })
        : await this.#renderStyled({ style, phonemes: members.join(' '), voice, speed, row: call.row, tokens: call.tokens, text, assemble });
    } catch (error) {
      if (error.phase !== 'generate') throw error;
      // A group failed: make its sentences one by one; a lone sentence is skipped.
      if (indices.length > 1 || call.lookahead >= 0) {
        for (const i of indices) this.single.add(i);
        return true;
      }
      return this.#giveUp(indices, error);
    }
    if (epoch !== this.epoch) return true; // new text was loaded meanwhile
    this.ordinal++;

    let pcm;
    let offsets;
    let method;
    if (result.assembled) {
      pcm = result.pcm;
      offsets = result.offsets;
      method = result.method;
    } else {
      const built = call.plain ? plainClip(result.samples, pauses[0], call.first + 1) : assembleCall({
        audio: result.samples,
        durations: result.durations,
        members: result.spliced ? [members.join(' ')] : members,
        lookahead: call.lookahead >= 0,
        pauses,
        joinedInside,
        fadeIn: call.first === 0 ? 0.008 : 0.002,
        seed: call.first + 1,
      });
      method = !built ? 'failed' : result.spliced ? result.spliced : built.method;
      pcm = built ? toInt16(built.samples) : null;
      offsets = built ? built.offsets : null;
    }
    this.calls.push({ ...call, voice, speed, ms: result.ms, method, key: deliveries[start].key, renders: result.stats.length, modelSpeed: result.modelSpeed });
    if (!pcm) {
      // The sentences could not be told apart: make them one by one instead.
      for (const i of indices) this.single.add(i);
      return true;
    }
    const clip = { pcm, offsets, first: call.first, last: call.last, voice, speed, plain: Boolean(call.plain), sigs: clipSigs };
    const kept = callLength(phonemes, call.first, call.last);
    // One measurement per model call; the clip's listening time counts once.
    result.stats.forEach((s, k) => this.stats.push({ tokens: s.tokens, kept: k ? 0 : kept, ms: s.ms, seconds: k ? 0 : pcm.length / RATE, speed }));
    this.overheads = [...this.overheads.slice(-3), Math.max(0, performance.now() - startedAt - result.ms)];
    this.#store(clip);
    return true;
  }

  // One model call in one style: the style's offset to the voice row, its
  // speed, then louder or brighter where it asks for it. A plain style is
  // exactly the plain call of before.
  async #renderStyled({ style, phonemes, voice, speed, row, tokens, text, assemble = null }) {
    const modelSpeed = styledSpeed(style, speed);
    const result = await this.engine.render({ phonemes, voice, speed: modelSpeed, row, text, shift: styleShift(style, tokens), assemble });
    if (result.assembled) {
      return { ...result, modelSpeed, stats: [{ tokens: result.tokens, ms: result.ms }] };
    }
    const samples = afterEffects(result.samples, style);
    return { ...result, raw: result.samples, samples, modelSpeed, stats: [{ tokens: result.tokens, ms: result.ms }] };
  }

  // A sentence whose delivery changes inside it: the whole sentence is made
  // once per style (own voice row, no look-ahead), and each part is cut out of
  // the render in its own style (flow/assemble.js). If the renders cannot be
  // cut, the render in the style of the longest part is used for all of it.
  async #renderSpliced({ delivery, known, voice, speed, text }) {
    const full = known.parts.join(' ');
    const keys = delivery.parts.map((p) => styleKey(p.style));
    const unique = [...new Set(keys)];
    const renders = [];
    for (const key of unique) {
      const style = delivery.parts[keys.indexOf(key)].style;
      renders.push(await this.#renderStyled({ style, phonemes: full, voice, speed, row: known.n, tokens: known.n, text }));
    }
    const stats = renders.flatMap((r) => r.stats);
    const ms = renders.reduce((a, r) => a + r.ms, 0);
    // The renders are spliced before their after-effects, which each part then gets on its own.
    const raw = renders.map((r) => ({ samples: r.raw, durations: r.durations }));
    const partRender = keys.map((k) => unique.indexOf(k));
    const samples = spliceParts({ renders: raw, partRender, members: known.parts, post: (piece, k) => afterEffects(piece, delivery.parts[k].style) });
    if (samples) return { samples, durations: null, ms, stats, spliced: 'splice', modelSpeed: renders.map((r) => r.modelSpeed) };
    const main = partRender[mainPart(known)];
    return { samples: renders[main].samples, durations: null, ms, stats, spliced: 'splice-fallback', modelSpeed: renders.map((r) => r.modelSpeed) };
  }

  // Files a finished clip. A clip in a voice, speed or delivery that was
  // changed meanwhile only fills gaps (it is playable until its replacement
  // is ready); otherwise it replaces what was there.
  #store(clip) {
    if (this.studioOnly && !clip.studio) return; // a device call that ended after "Studio only" went on
    const current = !this.#outdated(clip);
    if (this.standbyClip && clip.first <= this.standbyClip.last && clip.last >= this.standbyClip.first) {
      this.#clearStandby();
    }
    for (let i = clip.first; i <= clip.last; i++) {
      // A sentence the studio voice already made stays, whatever the device's own voice makes later.
      if (!clip.studio && this.segments[i]?.clip.studio && this.isFresh(i)) continue;
      if (current || !this.segments[i]) this.segments[i] = { clip, k: i - clip.first };
    }
    this.#segVersion++;
    this.#evictOldClips();
    this.#emit('generated');
    if (this.state === 'waiting' && this.segments[this.current]) {
      const ahead = this.#readyAhead();
      if (!this.refilling || ahead.toEnd || ahead.seconds >= REFILL_SECONDS) {
        this.refilling = false;
        this.#startAt(this.current);
      }
    } else if (this.state === 'playing') {
      this.#preloadNext();
    }
  }

  // Rolling eviction: keeps PCM memory bounded on long PDFs/EPUBs by releasing
  // clips far from the listener once total PCM exceeds maxBufferBytes.
  // Never evicts while prepareAll is active, never evicts the loaded clip or
  // sentences within [keepBehind, bufferAhead] around the current sentence.
  #evictOldClips() {
    if (this.prepareAll || !Number.isFinite(this.maxBufferBytes)) return;
    const seen = new Set();
    let totalBytes = 0;
    for (const seg of this.segments) {
      if (seg && !seen.has(seg.clip)) {
        seen.add(seg.clip);
        totalBytes += seg.clip.pcm?.byteLength ?? 0;
      }
    }
    if (totalBytes <= this.maxBufferBytes) return;
    // Protected window around the current sentence (stops at gaps so clips left
    // behind after a long jump are always eligible for eviction).
    let protectStart = Math.max(0, this.current - 2);
    let behindSec = 0;
    for (let i = this.current - 1; i >= 0; i--) {
      const s = this.#seconds(i);
      if (s === null) {
        if (i < this.current - 2) break;
        continue;
      }
      protectStart = i;
      behindSec += s;
      if (behindSec >= this.keepBehind && i <= this.current - 2) break;
    }
    let protectEnd = this.current;
    let aheadSec = 0;
    const keepAhead = Math.max(this.bufferAhead, this.idleAhead);
    for (let i = this.current; i < this.sentences.length; i++) {
      const s = this.#seconds(i);
      if (s === null) {
        if (i > this.current) break;
        continue;
      }
      protectEnd = i;
      aheadSec += s;
      if (aheadSec >= keepAhead) break;
    }
    const candidates = [];
    for (const clip of seen) {
      if (clip === this.loaded || this.loaded?.sources?.includes(clip)) continue;
      if (clip.last >= protectStart && clip.first <= protectEnd) continue;
      const dist = clip.last < this.current ? this.current - clip.last : clip.first - this.current;
      candidates.push({ clip, dist });
    }
    // Evict clips furthest away from the listener first.
    candidates.sort((a, b) => b.dist - a.dist);
    let evicted = false;
    for (const { clip } of candidates) {
      if (totalBytes <= this.maxBufferBytes) break;
      if (this.standbyClip?.sources?.includes(clip)) this.#clearStandby();
      for (let i = clip.first; i <= clip.last; i++) {
        if (this.segments[i]?.clip === clip) this.segments[i] = null;
      }
      totalBytes -= clip.pcm?.byteLength ?? 0;
      evicted = true;
    }
    if (evicted) this.#segVersion++;
  }

  // One sentence could not be read: leave a short silence and carry on.
  #giveUp(indices, error) {
    for (const i of indices) {
      const pcm = new Int16Array(Math.round(0.3 * RATE));
      this.#store({ pcm, offsets: [0, pcm.length], first: i, last: i, voice: this.voice, speed: this.speed, sigs: [this.#sig(i)] });
      this.failedCount++;
      this.#emit('error', { error, fatal: false, index: i });
    }
    return true;
  }

  #failed(error) {
    if (error?.phase === 'cancelled') return true; // engine restarted: ask again
    // The model itself is unavailable; nothing else will work until it loads.
    this.halted = true;
    if (this.state === 'waiting') this.#setState('paused');
    this.#emit('error', { error, fatal: true });
    return false;
  }

  #setState(state) {
    if (state === this.state) return;
    this.state = state;
    if (state === 'playing' && !this.frame && typeof requestAnimationFrame === 'function') {
      this.frame = requestAnimationFrame(this.#loop);
    }
    this.#emit('state');
  }

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
