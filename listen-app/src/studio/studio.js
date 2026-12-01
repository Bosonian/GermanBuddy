// The studio voice: an acted voice made on the owner's own cloud machine
// instead of on this device (research/colab-studio/REPORT.md).
//
// The page talks to a small "helper" at an address the owner pastes into the
// settings once, together with its key. Both stay in this browser's storage;
// they are never part of the app's code. Nothing is sent anywhere unless the
// Studio switch is on and the link is set.
//
// How it fits the reader: the device's own voice (Kokoro) prepares and plays
// as always. When listening starts, the helper is asked to start the studio
// (about 2 to 5 minutes). Once it is ready, the sentences ahead of the listener
// are asked for one at a time, and each one that comes back replaces the
// device's version before it is heard (reader.adopt). A sentence that is late,
// refused or lost simply stays as it was. The helper stops the machine by
// itself after a quiet spell (12 minutes after ready if no sentence was asked
// for, 45 minutes after the last one).
//
// Warm-up: so that the wait passes while a text is pasted, the studio is also
// started before anyone listens, in exactly these cases: when the page opens
// (or the studio is switched on or given a link: configure with `warm`), and
// when the page comes back into view after half an hour or more away and the
// helper says it stopped without trouble (wake). At most one warm-up in half an
// hour, never after the helper refused (key not accepted, daily limit, a start
// that failed), and one that gets no answer is not tried again: Play does that.
// Every other way to start the studio stays tied to listening.
//
// "Studio only" (setOnly): the device's voice is off (it lags on some phones),
// so the reader waits for each sentence until the studio has made it. Then the
// sentence at the listener's position is asked for too (unless it is already
// being heard), German and Spanish sentences go to the studio as well, and a
// sentence too long for one line is asked for in parts, joined into one clip.
// A sentence the studio refuses (422, or audio that cannot be read) is passed
// over with a short pause and counted (reader.studioSkipped), so nothing hangs.
// No answer (no network, the studio busy or stopped) is never the sentence's
// fault: the reader keeps waiting on it, the status line says what is wrong,
// and the line is asked for again every little while, but only while someone
// listens (Play carries on), so nothing runs on in a pocket.
//
// Events: 'change' whenever studio.state or studio.note changed.
//   state: 'off' | 'unset' | 'idle' | 'starting' | 'ready' | 'error'
import { studioLines, studioVoiceFor, lineId } from './moods.js';
import { createStudioCache } from './cache.js';

const GAP = 0.12; // seconds of quiet between the parts of a sentence asked for in parts (a clause break)
const POLL_MS = 3000;
const LINE_TIMEOUT_MS = 90_000;
const AHEAD = 40; // sentences ahead of the listener to ask for while listening, at most
const IDLE_AHEAD = 12; // sentences ahead to warm while idle/paused (builds ~45-60s cushion before Play)
const MAX_BATCH = 4; // max lines requested in one POST /lines round-trip
const KEEP = 600; // sentences kept in memory for this visit
const TRIES = 2; // a line that got no answer is asked for once more, then left to the device's voice (not in "Studio only")
const RETRY_MS = 8000; // after trouble on the way (no network, helper busy): wait, then carry on
const MISSES = 40; // unanswered questions in a row to the helper before giving up until the next Play
const WARM_GAP_MS = 30 * 60_000; // at most one warm-up in this long; also the time away after which coming back warms up

/** 16-bit mono WAV bytes -> samples, or null when it is something else. */
export function wavSamples(buffer) {
  const v = new DataView(buffer);
  if (v.byteLength < 44 || v.getUint32(0) !== 0x52494646 || v.getUint32(8) !== 0x57415645) return null;
  let at = 12;
  let ok = false;
  while (at + 8 <= v.byteLength) {
    const id = v.getUint32(at);
    const size = v.getUint32(at + 4, true);
    if (id === 0x666d7420) ok = v.getUint16(at + 8, true) === 1 && v.getUint16(at + 10, true) === 1 && v.getUint32(at + 12, true) === 24000 && v.getUint16(at + 22, true) === 16;
    if (id === 0x64617461) {
      if (!ok) return null;
      const bytes = Math.min(size, v.byteLength - at - 8) & ~1;
      return new Int16Array(buffer.slice(at + 8, at + 8 + bytes));
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

/** The parts of one sentence as one clip, with a short quiet between them (one part: as it is). */
export function joined(pieces, rate = 24000) {
  if (pieces.length === 1) return pieces[0];
  const gap = Math.round(GAP * rate);
  const out = new Int16Array(pieces.reduce((n, p) => n + p.length, 0) + gap * (pieces.length - 1));
  let at = 0;
  pieces.forEach((p, k) => {
    out.set(p, at);
    at += p.length + (k < pieces.length - 1 ? gap : 0);
  });
  return out;
}

function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** "https://host/#key" (one thing to paste) or a bare address -> { url, key }. */
export function parseLink(link) {
  const m = String(link ?? '').trim().match(/^(https:\/\/[^\s#]+?)\/?(?:#(\S+))?$/);
  return m ? { url: m[1], key: m[2] ?? '' } : null;
}

export class Studio extends EventTarget {
  constructor(reader, { fetch: fetchFn = (...a) => fetch(...a), now = () => Date.now(), cache = createStudioCache(), ahead = AHEAD, idleAhead = IDLE_AHEAD } = {}) {
    super();
    this.reader = reader;
    this.fetch = fetchFn;
    this.now = now; // the clock (tests pass their own)
    this.cache = cache; // optional persistent cache (IndexedDB in the browser)
    this.ahead = ahead;
    this.idleAhead = idleAhead;
    this.on = false;
    this.only = false; // "Studio only" (see the top): set by setOnly()
    this.url = '';
    this.key = '';
    this.state = 'off';
    this.note = '';
    this.supportsBatch = false; // true when helper /status reports batch: true (POST /lines)
    this.made = new Map(); // line id -> samples (this visit)
    this.failed = new Set(); // line ids that were refused: not asked again
    this.tries = new Map(); // line id -> times it got no answer
    this.retryTimer = null;
    this.resting = false; // "Studio only": no answer a moment ago; only the retry (or Play) asks again
    this.busy503 = 0; // consecutive 503s from /line or /lines (first checks status immediately; subsequent back off)
    this.busy = false;
    this.timer = null;
    this.wanted = false; // the listener pressed Play since the page opened
    this.misses = 0; // questions to the helper in a row that got no answer
    this.pollRun = 0; // only the newest round of questions to the helper carries on
    this.warmAt = -Infinity; // when the last warm-up was sent (see the top)
    this.warmUps = 0; // warm-ups sent in this visit
    this.refused = false; // the helper's last answer was a refusal (key, daily limit, a failed start): no warm-up
    reader.addEventListener('sentence', () => this.#work());
    reader.addEventListener('generated', () => this.#work());
    reader.addEventListener('state', () => {
      if (reader.state === 'playing' || reader.state === 'waiting') this.listen();
    });
    // A phone stops a page's timers and requests while the screen is off or another app is in
    // front. Back in view: pick up where it stopped (and after a long while away, warm up).
    if (typeof document !== 'undefined') {
      let hiddenAt = null;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') hiddenAt = this.now();
        else if (document.visibilityState === 'visible') {
          const away = hiddenAt === null ? 0 : this.now() - hiddenAt;
          hiddenAt = null;
          this.wake(away);
        }
      });
    }
  }

  /** `warm`: the page just opened, or the studio was just switched on or given a link (see the top). */
  configure({ on, url, key, warm = false }) {
    if ((url ?? '') !== this.url || (key ?? '') !== this.key) {
      this.refused = false; // a refusal was about the old link
      this.supportsBatch = false;
    }
    this.on = Boolean(on);
    this.url = url ?? '';
    this.key = key ?? '';
    clearTimeout(this.timer);
    clearTimeout(this.retryTimer);
    this.resting = false;
    this.busy503 = 0;
    if (!this.on) {
      this.supportsBatch = false;
      this.#set('off');
    } else if (!this.url || !this.key) this.#set('unset');
    else {
      this.#set('idle');
      // Warm it up now, so the wait passes while a text is pasted. Otherwise, after a Play or a
      // warm-up in this visit, only ask how the studio stands; starting it stays tied to listening.
      if (warm && this.#mayWarm()) this.#warm();
      else if (this.wanted || this.warmUps) this.#poll(this.#listening());
    }
    this.#voice();
  }

  /** Explicit user retry (e.g. tapping the studio status pill). */
  retry() {
    if (!this.on || !this.url || !this.key) return;
    clearTimeout(this.retryTimer);
    this.refused = false;
    this.resting = false;
    this.busy503 = 0;
    this.misses = 0;
    this.wanted = true;
    if (this.state === 'ready') this.#work();
    else if (this.state !== 'starting') this.#poll(true);
  }

  /** "Studio only" on or off (the page sets it only while the studio is on and has a link). */
  setOnly(on) {
    this.only = Boolean(on);
    this.resting = false;
    if (this.state === 'ready' && this.note) this.#set('ready'); // a trouble note of the mode goes with it
    this.#work();
  }

  /** The voice in the picker changed: the studio voice follows (a woman's or a man's). */
  voiceChanged() {
    this.#voice();
    this.#work();
  }

  /** Listening began: start the studio if it is not running. */
  listen() {
    this.wanted = true;
    // "Studio only" or 503 backoff: pressing Play resets rest so lines are asked for again.
    this.busy503 = 0;
    this.resting = false;
    if (this.state === 'idle' || this.state === 'error') this.#poll(true);
    else if (this.state === 'ready') this.#work();
  }

  /**
   * Carries on after a pause (the page was hidden for `away` ms, a request was lost): asks the
   * helper how things stand. It never starts the studio, with one exception (the warm-up, see
   * the top): back after half an hour or more, with nobody listening, it asks once, and if the
   * helper stopped without trouble meanwhile, warms it up.
   */
  wake(away = 0) {
    if (!this.on || this.state === 'off' || this.state === 'unset') return;
    // (While someone listens, the usual way below starts it again anyway.)
    if (away >= WARM_GAP_MS && !this.#listening() && this.#mayWarm()) return this.#poll(false, { check: true });
    if (!this.wanted && !this.warmUps) return;
    if (this.only && this.#listening()) this.resting = false; // its retry timer may have been held up
    if (this.state === 'ready') this.#work();
    else this.#poll();
  }

  // After no answer to a line: ask again later. Without "Studio only" the line is given up
  // after TRIES (the device's voice has it), so retrying always is fine. In "Studio only" it is
  // never given up, so it is asked again only while someone listens (Play carries on, see
  // listen()), and nothing else asks for it in between.
  #retry(ms) {
    if (!this.only) return this.#later(() => this.#work(), ms, true);
    this.resting = true;
    this.#later(() => {
      this.resting = false;
      this.#work();
    }, ms);
  }

  // "Studio only": what is wrong right now, on the status line (the reader just waits meanwhile).
  #trouble(note) {
    if (this.only && this.state === 'ready') this.#set('ready', note);
  }

  #listening() {
    return this.reader.state === 'playing' || this.reader.state === 'waiting';
  }

  // A warm-up is allowed: on with a link, the helper's last answer was no refusal, and none was
  // sent in the last half hour (the page opening, switching on and coming back share this clock).
  #mayWarm() {
    return this.on && Boolean(this.url && this.key) && !this.refused && this.now() - this.warmAt >= WARM_GAP_MS;
  }

  #warm() {
    this.warmAt = this.now();
    this.warmUps++;
    this.#poll(true, { warm: true });
  }

  // Trouble that may pass (no network for a moment, the helper busy): try again a little later.
  // Tasks that could start the studio run only while someone listens; `always` is for the ones
  // that cannot (asking how things stand, asking again for a line of a studio that is running).
  #later(task, ms = RETRY_MS, always = false) {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (this.on && (always || this.#listening())) task();
    }, ms);
  }

  #voice() {
    const usable = this.on && this.state !== 'unset' && this.state !== 'off';
    this.reader.setStudioVoice(usable ? studioVoiceFor(this.reader.voice) : null);
  }

  #set(state, note = '') {
    if (state === this.state && note === this.note) return;
    this.state = state;
    this.note = note;
    this.dispatchEvent(new Event('change'));
  }

  async #call(path, { method = 'GET', body, timeout = 20_000 } = {}) {
    const headers = { Authorization: `Bearer ${this.key}` };
    if (body) headers['Content-Type'] = 'application/json';
    return this.fetch(`${this.url}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout), cache: 'no-store' });
  }

  // Asks the helper how things stand (and, with `start`, to start the studio), until it is ready.
  // `warm`: this start is a warm-up. `check`: this question may lead to one (wake).
  async #poll(start = false, { warm = false, check = false } = {}) {
    clearTimeout(this.timer);
    const run = ++this.pollRun;
    const { url, key } = this;
    try {
      const response = await this.#call(start ? '/start' : '/status', { method: start ? 'POST' : 'GET' });
      if (run !== this.pollRun || url !== this.url || key !== this.key || !this.on) return;
      this.misses = 0;
      if (response.status === 401) {
        this.refused = true;
        return this.#set('error', 'The studio key was not accepted.');
      }
      if (response.status === 429) {
        const limit = (await response.json().catch(() => ({}))).error === 'daily limit reached';
        this.refused = limit;
        this.#set('error', limit ? 'The studio has reached its limit for today.' : 'The studio is busy.');
        if (!limit) this.#later(() => this.#poll(true), 30_000);
        return;
      }
      const status = await response.json();
      if (run !== this.pollRun) return; // a newer round of questions took over meanwhile
      this.supportsBatch = Boolean(status.batch);
      this.refused = status.state === 'idle' && Boolean(status.error); // a start that failed: no warm-up retries it
      if (status.state === 'ready') {
        this.tries.clear();
        this.#set('ready');
        this.#voice();
        this.#work();
        return;
      }
      if (status.state === 'idle' && !start) {
        // Back after a long while, and it stopped without trouble meanwhile: warm it up.
        if (check && !status.error && this.#mayWarm()) return this.#warm();
        // It stopped (a quiet spell, or it failed to start): start again only when the listener plays.
        this.#set(status.error ? 'error' : 'idle', status.error ? 'The studio could not start.' : '');
        if (!status.error) this.#later(() => this.#poll(true)); // it was just stopping: start it again
        return;
      }
      this.#set('starting');
    } catch {
      if (run !== this.pollRun || url !== this.url || !this.on) return;
      this.#set('error', 'The studio cannot be reached.');
      // A warm-up (or the question before one) that got no answer is not tried again: Play does that.
      if ((warm || check) && !this.wanted) return;
      // Ask again, also when the text has ended meanwhile (the studio may be starting, and
      // nobody else would notice it getting ready). Starting it stays tied to listening.
      if (++this.misses < MISSES) this.#later(() => this.#poll(this.#listening()), RETRY_MS, true);
      else this.#later(() => this.#poll(true));
      return;
    }
    this.timer = setTimeout(() => this.#poll(), POLL_MS);
  }

  // The next sentence worth asking for: from the one being heard on, the first
  // that the studio has not made, refused, or been asked for. A job is
  // { index, voice, sig, lines, ids }: what to ask for (one line, or the parts
  // of a long sentence). In "Studio only" it can also be { index, voice, sig,
  // skipped } without lines: a sentence with nothing to say (skipped false), or
  // one the studio could not make (true); either is passed over with its pause.
  #jobFor(i, voice, deliveries) {
    if (this.reader.segments[i]?.clip.studio === voice && this.reader.isFresh(i)) return null;
    const parts = deliveries[i].parts;
    const spoken = parts.map((p) => p.text).join(' ');
    if (this.only) {
      // No device voice to fall back on: German and Spanish go too, long sentences in parts.
      const job = { index: i, voice, sig: this.reader.signature(i) };
      const lines = studioLines(spoken);
      if (!lines) return { ...job, skipped: false };
      const ids = lines.map((line) => lineId(voice, line.text));
      if (ids.some((id) => this.failed.has(id))) return { ...job, skipped: true };
      return { ...job, lines, ids };
    }
    if (parts.some((p) => p.lang !== 'en')) return null; // German and Spanish stay with the device's voice
    const lines = studioLines(spoken);
    if (!lines) return null;
    const ids = lines.map((line) => lineId(voice, line.text));
    if (ids.some((id) => this.failed.has(id))) return null;
    return { index: i, voice, sig: this.reader.signature(i), lines, ids };
  }

  #windowRange() {
    const { reader } = this;
    const active = (reader.state === 'playing' || reader.state === 'paused') && (!this.only || reader.hearsCurrent);
    const from = reader.current + (active ? 1 : 0);
    const limit = this.#listening() ? this.ahead : this.idleAhead;
    return { from, end: Math.min(reader.sentences.length, from + limit) };
  }

  #next() {
    const { reader } = this;
    const voice = reader.studioVoice;
    if (!voice || !reader.sentences.length) return null;
    const deliveries = reader.deliveries();
    const { from, end } = this.#windowRange();
    for (let i = from; i < end; i++) {
      const job = this.#jobFor(i, voice, deliveries);
      if (job) return job;
    }
    return null;
  }

  #nextBatch(maxLines = MAX_BATCH) {
    const { reader } = this;
    const voice = reader.studioVoice;
    if (!voice || !reader.sentences.length) return [];
    const deliveries = reader.deliveries();
    const { from, end } = this.#windowRange();
    const jobs = [];
    let lineCount = 0;
    for (let i = from; i < end; i++) {
      const job = this.#jobFor(i, voice, deliveries);
      if (!job) continue;
      if (!job.lines) break; // let the single-job path handle skipped lines immediately
      if (jobs.length > 0 && lineCount + job.lines.length > maxLines) break;
      jobs.push(job);
      lineCount += job.lines.length;
      if (lineCount >= maxLines) break;
    }
    return jobs;
  }

  #rememberLine(id, pcm) {
    this.made.set(id, pcm);
    if (this.made.size > KEEP) this.made.delete(this.made.keys().next().value);
  }

  async #getCachedLine(id) {
    let pcm = this.made.get(id);
    if (!pcm && this.cache) {
      pcm = await this.cache.get(id).catch(() => null);
      if (pcm) this.#rememberLine(id, pcm);
    }
    return pcm;
  }

  async #handleHttpFailure(response, idForNoAnswer = null) {
    const daily = response.status === 429 && (await response.json().catch(() => ({}))).error === 'daily limit reached';
    const limit = daily && this.only;
    this.busy = false;
    if (idForNoAnswer && response.status !== 503) this.#noAnswer(idForNoAnswer);
    if (response.status === 401 || daily) this.refused = true; // no warm-up after this
    if (response.status === 401) this.#set('error', 'The studio key was not accepted.');
    else if (response.status === 503 && this.only) {
      this.#set('idle');
      this.resting = true;
      this.#later(() => {
        this.resting = false;
        this.#poll(true);
      }, RETRY_MS);
    } else if (response.status === 503) {
      this.#set('idle');
      if (++this.busy503 === 1) {
        this.#poll(this.#listening());
      } else {
        this.resting = true;
        this.#later(() => {
          this.resting = false;
          this.#poll(this.#listening());
        }, RETRY_MS);
      }
    } else {
      if (limit) this.#trouble('The studio has reached its limit for today.');
      else this.#trouble(response.status === 429 ? 'The studio is busy.' : 'The studio did not answer.');
      this.#retry(response.status === 429 ? 30_000 : RETRY_MS);
    }
  }

  #noAnswer(id) {
    if (this.only) return; // "Studio only": no answer is not the line's fault; it is never given up (#retry)
    const n = (this.tries.get(id) ?? 0) + 1;
    this.tries.set(id, n);
    if (n >= TRIES) this.failed.add(id);
  }

  async #workBatch(jobs, epoch) {
    const { reader } = this;
    this.busy = true;
    const uncached = [];
    for (const job of jobs) {
      job._pieces = new Array(job.lines.length).fill(null);
      for (let k = 0; k < job.lines.length; k++) {
        const id = job.ids[k];
        const pcm = await this.#getCachedLine(id);
        if (pcm) job._pieces[k] = pcm;
        else uncached.push({ job, k, id, line: job.lines[k] });
      }
    }
    if (uncached.length === 0) {
      for (const job of jobs) reader.adopt(job.index, joined(job._pieces), { epoch, voice: job.voice, sig: job.sig });
      this.busy = false;
      this.dispatchEvent(new Event('change'));
      this.#work();
      return;
    }
    if (uncached.length === 1) {
      // Adopt any already-cached jobs first, then fall back to single POST /line for the 1 missing line.
      for (const job of jobs) {
        if (job._pieces.every(Boolean)) reader.adopt(job.index, joined(job._pieces), { epoch, voice: job.voice, sig: job.sig });
      }
      this.busy = false;
      await this.#workSingle(this.#next(), epoch);
      return;
    }
    let id = uncached[0].id;
    try {
      const response = await this.#call('/lines', {
        method: 'POST',
        timeout: LINE_TIMEOUT_MS,
        body: {
          lines: uncached.map((u) => ({
            id: u.id,
            voice: u.job.voice,
            text: u.line.text,
            expect: u.line.expect,
            kind: 'speech',
            seed: 1,
          })),
        },
      });
      if (response.status !== 200) {
        await this.#handleHttpFailure(response, response.status === 503 ? null : id);
        return;
      }
      const data = await response.json();
      const results = Array.isArray(data?.results) ? data.results : [];
      for (let idx = 0; idx < uncached.length; idx++) {
        const u = uncached[idx];
        const res = results[idx] || {};
        id = u.id;
        if (res.status === 200 && res.wav_b64) {
          const pcm = wavSamples(base64ToArrayBuffer(res.wav_b64));
          if (pcm) {
            this.#rememberLine(u.id, pcm);
            this.cache?.set(u.id, pcm).catch(() => {});
            u.job._pieces[u.k] = pcm;
          } else {
            this.failed.add(u.id);
          }
        } else if (res.status === 422) {
          this.failed.add(u.id);
        } else if (res.status !== 503) {
          this.#noAnswer(u.id);
        }
      }
      for (const job of jobs) {
        if (job._pieces.every(Boolean)) {
          reader.adopt(job.index, joined(job._pieces), { epoch, voice: job.voice, sig: job.sig });
        }
      }
      this.busy503 = 0;
      this.#trouble('');
    } catch {
      this.busy = false;
      this.#noAnswer(id);
      this.#trouble('The studio cannot be reached.');
      this.#retry(RETRY_MS);
      return;
    }
    this.busy = false;
    this.dispatchEvent(new Event('change'));
    this.#work();
  }

  async #work() {
    if (this.busy || this.state !== 'ready' || this.resting) return;
    const job = this.#next();
    if (!job) return;
    const { reader } = this;
    const { epoch } = reader;
    if (!job.lines) {
      // "Studio only", nothing to ask for: passed over with its pause.
      const taken = reader.adopt(job.index, new Int16Array(0), { epoch, voice: job.voice, sig: job.sig, skipped: job.skipped });
      this.dispatchEvent(new Event('change'));
      if (taken) this.#work(); // (if refused, it is looked at again at the next change, never in a loop)
      return;
    }
    if (this.supportsBatch && reader.state !== 'waiting') {
      const jobs = this.#nextBatch(MAX_BATCH);
      if (jobs.length > 1 || (jobs.length === 1 && jobs[0].lines.length > 1)) {
        return this.#workBatch(jobs, epoch);
      }
    }
    return this.#workSingle(job, epoch);
  }

  async #workSingle(job, epoch) {
    if (!job || !job.lines) return;
    const { reader } = this;
    this.busy = true;
    let id = job.ids[0]; // the line being asked for
    try {
      const pieces = [];
      for (let k = 0; k < job.lines.length; k++) {
        id = job.ids[k];
        const line = job.lines[k];
        let pcm = await this.#getCachedLine(id);
        if (!pcm) {
          const response = await this.#call('/line', { method: 'POST', timeout: LINE_TIMEOUT_MS, body: { id, voice: job.voice, text: line.text, expect: line.expect, kind: 'speech', seed: 1 } });
          if (response.status === 200) pcm = wavSamples(await response.arrayBuffer());
          else if (response.status !== 422) {
            await this.#handleHttpFailure(response, id);
            return;
          }
          if (pcm) {
            this.#rememberLine(id, pcm);
            this.cache?.set(id, pcm).catch(() => {});
          }
        }
        if (!pcm) {
          this.failed.add(id); // ("Studio only": the next round passes the sentence over)
          break;
        }
        pieces.push(pcm);
      }
      // Too late for this sentence (it is being heard)? Then it stays in memory for a second listen.
      if (pieces.length === job.lines.length) reader.adopt(job.index, joined(pieces), { epoch, voice: job.voice, sig: job.sig });
      this.busy503 = 0;
      this.#trouble(''); // an answer came through: whatever was wrong has passed
    } catch {
      // Lost on the way (no network, or no answer in time): wait a little instead of
      // running through every sentence ahead; the device's own voice reads meanwhile.
      // (Each line is asked for twice at most, so this ends; in "Studio only" it ends when
      // nobody listens, see #retry.)
      this.busy = false;
      this.#noAnswer(id);
      this.#trouble('The studio cannot be reached.');
      this.#retry(RETRY_MS);
      return;
    }
    this.busy = false;
    this.dispatchEvent(new Event('change'));
    this.#work();
  }
}
