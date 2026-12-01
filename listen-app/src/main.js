// Wires the page together: text box -> splitter -> Reader -> speakers.
import './styles.css';
import { splitText, splitOpening } from './text/splitter.js';
import { createKokoroEngine } from './engine/kokoro-engine.js';
import { Reader } from './reader/reader.js';
import { speedFactor } from './reader/schedule.js';
import { VOICE_GROUPS, ALL_VOICES, DEFAULT_VOICE, voiceLabel, voiceName } from './voices.js';
import { createWaitRing } from './ui/ring.js';
import { isRepeatTap } from './ui/wait.js';
import {
  buildCharSuffix,
  estimateRemainingSeconds,
  formatTimeLeft,
  formatPrepStatus,
  sentenceIndexFromRatio,
  detectChapters,
  currentChapterIndex,
  createSleepTimer,
} from './ui/ux.js';
import { createSessionStore } from './ui/session.js';
import { Studio, parseLink } from './studio/studio.js';
import { syncStudioButton, handleStudioButtonClick, cleanStudioLink, studioUnsetMessage } from './ui/studio-button.js';
import { nextTheme, applyTheme } from './ui/theme.js';

const $ = (id) => document.getElementById(id);
const ui = {
  engineStatus: $('engine-status'),
  studioPill: $('studio-pill'),
  studioPillText: $('studio-pill-text'),
  installButton: $('install-button'),
  themeButton: $('theme-button'),
  settingsButton: $('settings-button'),
  prefsPanel: $('prefs-panel'),
  modelCard: $('model-card'),
  modelText: $('model-text'),
  modelProgressWrap: $('model-progress-wrap'),
  modelProgress: $('model-progress'),
  modelButton: $('model-button'),
  message: $('message'),
  text: $('text'),
  wordCount: $('word-count'),
  reading: $('reading'),
  chapterSelect: $('chapter-select'),
  fontSmaller: $('font-smaller'),
  fontLarger: $('font-larger'),
  editButton: $('edit-button'),
  clearButton: $('clear-button'),
  player: document.querySelector('.player'),
  follow: $('follow-button'),
  bar: $('progress-bar'),
  barReady: $('bar-ready'),
  barPlayed: $('bar-played'),
  positionText: $('position-text'),
  preparedText: $('prepared-text'),
  prev: $('prev-button'),
  back15: $('back15-button'),
  play: $('play-button'),
  waitRing: $('wait-ring'),
  waitStatus: $('wait-status'),
  fwd15: $('fwd15-button'),
  next: $('next-button'),
  stop: $('stop-button'),
  more: $('more-button'),
  moreText: $('more-text'),
  settingsRow: $('settings'),
  tempo: $('tempo'),
  tempoValue: $('tempo-value'),
  tempoPresets: $('tempo-presets'),
  voice: $('voice'),
  sleepTimer: $('sleep-timer'),
  sleepValue: $('sleep-value'),
  download: $('download-button'),
  downloadText: $('download-text'),
  mode: $('mode'),
  wakeLockField: $('wake-lock-field'),
  wakeLock: $('wake-lock'),
  wakeLockHelp: $('wake-lock-help'),
  expressive: $('expressive'),
  studio: $('studio'),
  studioSetup: $('studio-setup'),
  studioLink: $('studio-link'),
  studioLinkToggle: $('studio-link-toggle'),
  studioConnect: $('studio-connect'),
  studioStatus: $('studio-status'),
  studioOnly: $('studio-only'),
  studioOnlyField: $('studio-only-field'),
  studioOnlyHelp: $('studio-only-help'),
};

// ---- remembered settings (quietly ignored if the browser blocks storage) ---

const settings = {
  get(key, fallback) {
    try {
      return localStorage.getItem(`listen.${key}`) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`listen.${key}`, String(value));
    } catch {
      /* private mode etc. */
    }
  },
};

// ---- messages -------------------------------------------------------------

function showMessage(text, { action, onAction, info = false } = {}) {
  ui.message.replaceChildren(text);
  ui.message.classList.toggle('info', info);
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button';
    button.textContent = action;
    button.addEventListener('click', onAction);
    ui.message.append(' ', button);
  }
  ui.message.hidden = false;
}

function hideMessage() {
  ui.message.hidden = true;
}

// ---- browser support ------------------------------------------------------

const supported = typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined' && typeof Audio !== 'undefined';
if (!supported) {
  ui.engineStatus.textContent = 'This browser is not supported';
  showMessage('Sorry, this browser can’t run Hearshot. Please open it in a recent version of Chrome, Edge, Firefox or Safari.');
  for (const b of [ui.play, ui.prev, ui.back15, ui.fwd15, ui.next, ui.stop]) b.disabled = true;
  throw new Error('Unsupported browser');
}

const MODES = ['auto', 'webgpu', 'webgpu-fp16', 'wasm'];
const savedMode = settings.get('mode', 'auto');
// ?debug exposes the reader and engine for tests. Test-only extras:
//   &dtype=fp32     force a model file
//   &threads=2      use this many CPU threads (a slower device)
//   &slowdown=1.5   pretend preparation takes 1.5 times as long (a slower device)
const params = new URLSearchParams(location.search);
const debug = params.has('debug');
const engine = createKokoroEngine({
  mode: MODES.includes(savedMode) ? savedMode : 'auto',
  dtype: debug ? params.get('dtype') : null,
  threads: debug ? Number(params.get('threads')) || null : null,
  slowdown: debug ? Number(params.get('slowdown')) || 1 : 1,
});
// ?gpucap=N: phonemes per model call on the graphics chip (default 180), to try on a phone.
const reader = new Reader(engine, { gpuCap: Number(params.get('gpucap')) || undefined });
if (debug) window.listen = { reader, engine };

// "Studio only" is in effect (see applyStudioOnly below): the voice on this
// device is never started or asked for anything.
let studioOnly = false;

// ---- waiting for the sound: the ring around Play -----------------------------

const WAIT_TEXT = {
  preparing: 'Preparing the voice…',
  late: 'Still preparing…',
  loading: 'Getting the voice ready…',
  downloading: 'Downloading the voice…',
  studio: 'Waiting for the studio…',
  studioStarting: 'The studio is starting…',
  studioDown: 'The studio is not available',
};
const MODEL_START_MS = 2000; // after the download, starting the model (a guess, only for the ring)
const ANNOUNCE_AFTER_MS = 1000; // screen readers hear about a wait only if it lasts
let download = null; // { loaded, total, at, loaded0, t0 } while the voice model downloads

/** How long the listener still waits ({ ms: null } when it cannot be told), and why. */
function waitEstimate(now) {
  if (studioOnly) {
    // How long the studio takes cannot be told: the ring circles, and says what it waits for.
    const ready = studio.state === 'ready';
    const phase = ready && !studio.note ? 'studio' : ready ? 'studioDown' : studio.state === 'idle' || studio.state === 'starting' ? 'studioStarting' : 'studioDown';
    return { ms: null, phase };
  }
  const calls = reader.waitMs(now);
  if (engine.device) return { ms: calls, phase: 'preparing' };
  const d = download;
  const rate = d ? (d.loaded - d.loaded0) / (d.at - d.t0) : 0; // bytes per ms
  if (d && d.at - d.t0 > 1000 && rate > 0) {
    const downloaded = d.at + (d.total - d.loaded) / rate; // when the download should end
    return { ms: Math.max(0, downloaded + MODEL_START_MS - now) + calls, phase: 'downloading' };
  }
  return { ms: null, phase: d ? 'downloading' : 'loading' };
}

let announceTimer = null;
function onWaitPhase(phase) {
  clearTimeout(announceTimer);
  if (phase === 'off') ui.waitStatus.textContent = '';
  else announceTimer = setTimeout(() => (ui.waitStatus.textContent = WAIT_TEXT[phase]), ANNOUNCE_AFTER_MS);
  updateProgress();
}

const ring = createWaitRing(ui.waitRing, { estimate: waitEstimate, onPhase: onWaitPhase });

// How fast this device made speech on an earlier visit, so the ring's first
// estimate is right on later visits too. (Not kept from test runs that
// imitate a slower device.)
const priorKey = (p) => `calls.${p.device}.${p.dtype}`;
function loadPrior() {
  try {
    reader.prior = plan ? JSON.parse(settings.get(priorKey(plan), '[]')) : [];
  } catch {
    reader.prior = [];
  }
}
const PRIOR_SAVE_MIN_MS = 5000;
let lastPriorSaveAt = 0;
function savePrior(force = false) {
  if (!engine.device || !reader.stats.length || params.has('slowdown') || params.has('threads')) return;
  const now = performance.now();
  if (!force && now - lastPriorSaveAt < PRIOR_SAVE_MIN_MS) return;
  lastPriorSaveAt = now;
  const calls = reader.stats.slice(-8).map(({ tokens, ms }) => ({ tokens, ms: Math.round(ms) }));
  settings.set(priorKey({ device: engine.device, dtype: engine.dtype }), JSON.stringify(calls));
}

// ---- voice model: one-time download ----------------------------------------

let plan = null; // { device, dtype, cached, webgpu }
let modelStarted = false;
let modelRun = 0; // ignores answers from an engine that has since been restarted
const SIZE_MB = { uint8: 177, fp32: 326, fp16: 163 }; // model download size per engine mode

function modeName(device, dtype = engine.dtype ?? plan?.dtype) {
  if (device !== 'webgpu') return 'Standard mode (WebAssembly)';
  return dtype === 'fp16' ? 'Graphics mode (WebGPU, smaller model)' : 'Graphics mode (WebGPU)';
}

/** "Graphics mode (WebGPU) · preparing 1.4× faster than playback" */
function updateStatus() {
  if (studioOnly) {
    ui.engineStatus.textContent = 'Voice made by the studio · the voice on this device is off';
    return;
  }
  const device = engine.device ?? plan?.device;
  if (!device) return;
  let text = `Voice runs on this device · ${modeName(device)}`;
  const ratio = engine.device ? reader.prepRatio : null;
  if (ratio !== null) {
    const r = ratio.toFixed(1);
    if (ratio >= 1.05) text = `${modeName(device)} · preparing ${r}× faster than playback`;
    else if (ratio > 0.95) text = `${modeName(device)} · preparing about as fast as playback`;
    else text = `${modeName(device)} · preparing ${r}× (slower than playback)`;
  }
  // With ?debug: the size of the last model call, so it can be reported from a phone.
  const last = debug ? reader.calls.at(-1) : null;
  if (last) {
    const cap = engine.device === 'webgpu' ? `, cap ${reader.gpuCap}` : '';
    text += ` · last call ${last.last - last.first + 1} sentence(s), ${last.tokens} phonemes, ${(last.ms / 1000).toFixed(1)} s${cap}`;
  }
  ui.engineStatus.textContent = text;
}

async function checkModel({ notice, switching = false } = {}) {
  if (studioOnly) return updateStatus(); // the voice on this device is not started at all
  const run = modelRun;
  try {
    plan = await engine.probe();
  } catch {
    plan = { device: 'wasm', dtype: 'uint8', cached: false, webgpu: false };
  }
  if (run !== modelRun) return;
  loadPrior();
  // Only offer the graphics chip where this browser has one.
  for (const option of ui.mode.querySelectorAll('[value^="webgpu"]')) {
    option.hidden = !plan.webgpu;
    option.disabled = !plan.webgpu;
  }
  if (!plan.webgpu && ui.mode.value.startsWith('webgpu')) ui.mode.value = 'auto';
  updateStatus();
  if (plan.cached) {
    startModel();
  } else {
    const size = SIZE_MB[plan.dtype];
    if (switching) {
      ui.modelText.textContent = `${modeName(plan.device, plan.dtype)} needs its own one-time download of about ${size} MB. The other mode stays saved on this device.`;
    } else if (plan.previous) {
      // Someone who used an earlier version: the voice model has been replaced.
      ui.modelText.textContent = `Hearshot’s voice has been improved: sentences now flow into each other more naturally. The new voice model is a one-time download of about ${size} MB; the old one is then removed to free the space.`;
    } else {
      ui.modelText.textContent = `Hearshot reads aloud with a voice model that runs on your own device. It needs a one-time download of about ${size} MB, then it works instantly.`;
    }
    if (typeof caches === 'undefined') {
      ui.modelText.textContent += ' Note: this page isn’t on a secure (https) address, so the download can’t be saved and will be needed again next time.';
    }
    ui.modelProgressWrap.hidden = true;
    ui.modelButton.hidden = false;
    ui.modelCard.hidden = false;
  }
  if (notice) showMessage(notice, { info: true });
  updateProgress();
}

function startModel() {
  if (modelStarted || studioOnly) return;
  modelStarted = true;
  updateProgress();
  const run = modelRun;
  hideMessage();
  const cached = plan?.cached;
  ui.modelButton.hidden = true;
  ui.modelProgressWrap.hidden = false;
  ui.modelCard.hidden = false;
  ui.modelText.textContent = cached ? 'Getting the voice ready…' : 'Downloading voice model, one time only: 0%';
  download = null;
  engine
    .load((loaded, total) => {
      if (!cached) {
        const at = performance.now();
        download = download ? { ...download, loaded, total, at } : { loaded, total, at, loaded0: loaded, t0: at };
      }
      const pct = Math.floor((loaded / total) * 100);
      ui.modelProgress.value = pct;
      if (!cached) {
        const mb = (n) => Math.round(n / 1e6);
        ui.modelText.textContent = `Downloading voice model, one time only: ${pct}% (${mb(loaded)} of ${mb(total)} MB)`;
      }
    })
    .then(() => {
      if (run !== modelRun) return;
      download = null;
      ui.modelCard.hidden = true;
      updateStatus();
      updateProgress();
    })
    .catch((error) => {
      if (run !== modelRun || error.phase === 'cancelled') return;
      showModelError(error);
    });
}

/** The engine was restarted in another mode: start over with probe / load. */
function restartModel(options) {
  modelRun++;
  modelStarted = false;
  reader.stats.length = 0; // speed readings from the other mode no longer apply
  reader.overheads.length = 0;
  ui.modelCard.hidden = true;
  ui.engineStatus.textContent = 'Starting the voice…';
  checkModel(options);
}

function showModelError(error) {
  modelStarted = false;
  ui.modelCard.hidden = true;
  updateProgress();
  const offline = navigator.onLine === false || /fetch|network|load failed/i.test(error?.message ?? '');
  const text = offline
    ? 'Couldn’t download the voice model. Please check your internet connection and try again. (It only needs to download once.)'
    : `The voice model couldn’t start in this browser (${error?.message ?? 'unknown error'}). A recent version of Chrome, Edge, Firefox or Safari should work.`;
  showMessage(text, {
    action: 'Try again',
    onAction: () => {
      startModel();
      reader.retry();
    },
  });
}

ui.modelButton.addEventListener('click', startModel);

ui.mode.value = engine.mode;
ui.mode.addEventListener('change', () => {
  settings.set('mode', ui.mode.value);
  engine.setMode(ui.mode.value);
  restartModel({ switching: true });
});

engine.onFallback = (reason) => {
  settings.set('mode', 'wasm');
  ui.mode.value = 'wasm';
  const what = reason === 'start' ? 'couldn’t start' : 'produced faulty audio';
  restartModel({
    switching: true,
    notice: `Graphics mode ${what} on this device, so Hearshot switched to standard mode. You can try graphics mode again under Settings.`,
  });
};

// ---- text box and reading view ---------------------------------------------

let loadedText = null; // the text the reader currently holds
let sentenceEls = []; // cached <span class="sentence"> elements for O(1) highlight updates
let docMeta = { title: '', headings: [] };
let pendingSourceMeta = null;
let puttingSourceText = false;
let charSuffix = null; // cumulative char suffix sums for O(1) remaining time
let chapters = []; // [{ title, index }] for chapter jump dropdown
let lastSentencePara = null;
const sessionStore = createSessionStore();
let saveSessionTimer = null;

function scheduleSessionSave(immediate = false) {
  if (!sessionStore || !loadedText || !reader.sentences.length) return;
  clearTimeout(saveSessionTimer);
  const saveNow = () => {
    sessionStore.savePosition({
      current: reader.current,
      total: reader.sentences.length,
    });
  };
  if (immediate) saveNow();
  else saveSessionTimer = setTimeout(saveNow, 1500);
}

function renderChapters() {
  ui.chapterSelect.replaceChildren();
  if (chapters.length < 2) {
    ui.chapterSelect.hidden = true;
    return;
  }
  for (const ch of chapters) ui.chapterSelect.append(new Option(ch.title, String(ch.index)));
  ui.chapterSelect.hidden = false;
  updateChapterSelect();
}

function updateChapterSelect() {
  if (chapters.length < 2) return;
  const idx = currentChapterIndex(chapters, reader.current);
  const val = String(chapters[Math.max(0, idx)].index);
  if (ui.chapterSelect.value !== val) ui.chapterSelect.value = val;
}

ui.chapterSelect.addEventListener('change', () => {
  const target = Number(ui.chapterSelect.value);
  if (!Number.isFinite(target)) return;
  userScrolledAway = false;
  ui.follow.hidden = true;
  if (ui.reading.hidden) showReading();
  reader.jumpTo(target);
});

function countWords(s) {
  let count = 0;
  let inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const space = c <= 32 || c === 160 || (c >= 0x2000 && c <= 0x200b) || c === 0x3000 || c === 0xfeff;
    if (space) inWord = false;
    else if (!inWord) {
      inWord = true;
      count++;
    }
  }
  return count;
}

function updateWordCount() {
  const words = countWords(ui.text.value);
  ui.wordCount.textContent = words ? `${words.toLocaleString()} word${words === 1 ? '' : 's'}` : '';
}

/** Hands the text box's text to the reader (if it changed). False if it has no words. */
function loadText() {
  const text = ui.text.value;
  if (text === loadedText) return true;
  // A long first sentence is split so the voice can start sooner.
  const sentences = splitOpening(splitText(text));
  if (!sentences.length) return false;
  docMeta = pendingSourceMeta ?? { title: '', headings: [] };
  pendingSourceMeta = null;
  charSuffix = buildCharSuffix(sentences);
  chapters = detectChapters(sentences, docMeta.headings);
  lastSentencePara = sentences[0]?.para ?? null;
  renderReading(sentences);
  renderChapters();
  reader.load(sentences);
  loadedText = text;
  clearTimeout(saveSessionTimer);
  sessionStore?.saveDoc({
    text: loadedText,
    title: docMeta.title,
    headings: docMeta.headings,
    current: reader.current,
    total: sentences.length,
  });
  if (navigator.mediaSession) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: docMeta.title || sentences[0].text.slice(0, 80), artist: 'Hearshot' });
  }
  return true;
}

function showReading() {
  if (!loadText()) return false;
  ui.text.hidden = true;
  ui.reading.hidden = false;
  ui.editButton.hidden = false;
  return true;
}

function renderReading(sentences) {
  const fragment = document.createDocumentFragment();
  sentenceEls = new Array(sentences.length);
  let paragraph = null;
  sentences.forEach((s, i) => {
    if (!paragraph || sentences[i - 1].para !== s.para) {
      paragraph = document.createElement('p');
      fragment.append(paragraph);
    }
    const span = document.createElement('span');
    span.className = 'sentence';
    span.dataset.index = i;
    span.textContent = s.text;
    sentenceEls[i] = span;
    paragraph.append(span, ' ');
  });
  highlighted = null;
  ui.reading.replaceChildren(fragment);
}

function showEditor() {
  reader.pause();
  ui.reading.hidden = true;
  ui.text.hidden = false;
  ui.editButton.hidden = true;
  ui.text.focus();
}

// Start preparing as soon as the typing or pasting pauses, so that Play
// usually finds the first sentences ready. (Nothing is downloaded by this:
// the engine waits until the voice model has been allowed and loaded.)
// Pasted (or dropped) text is complete, so it is prepared at once; typing
// waits for a pause of 0.6 s.
let typingTimer = null;
const prepareText = () => ui.text.value.trim() && loadText();
ui.text.addEventListener('input', (event) => {
  if (!puttingSourceText) pendingSourceMeta = null;
  updateWordCount();
  clearTimeout(typingTimer);
  if (event.inputType === 'insertFromPaste' || event.inputType === 'insertFromDrop') prepareText();
  else typingTimer = setTimeout(prepareText, 600);
});
ui.editButton.addEventListener('click', showEditor);
ui.clearButton.addEventListener('click', () => {
  reader.load([]);
  loadedText = null;
  docMeta = { title: '', headings: [] };
  pendingSourceMeta = null;
  charSuffix = null;
  chapters = [];
  lastSentencePara = null;
  sentenceEls = [];
  highlighted = null;
  userScrolledAway = false;
  ui.follow.hidden = true;
  ui.chapterSelect.hidden = true;
  ui.chapterSelect.replaceChildren();
  clearTimeout(saveSessionTimer);
  sessionStore?.clear();
  ui.text.value = '';
  updateWordCount();
  ui.reading.replaceChildren();
  showEditor();
  updateProgress();
});
ui.reading.addEventListener('click', (event) => {
  const span = event.target.closest('.sentence');
  if (span) {
    userScrolledAway = false;
    ui.follow.hidden = true;
    reader.jumpTo(Number(span.dataset.index), { play: true });
  }
});

// ==== Sources: text from elsewhere into the text box ========================

/**
 * Puts text from a source (a PDF or a link) into the text box and takes
 * exactly the path of a paste: word count, splitter and reader all update.
 */
function putSourceText(text, meta = null) {
  if (!ui.reading.hidden) {
    // Back to the text box, as "Edit text" does, but without focusing it (that would open a phone's keyboard).
    reader.pause();
    ui.reading.hidden = true;
    ui.text.hidden = false;
    ui.editButton.hidden = true;
  }
  pendingSourceMeta = meta;
  ui.text.value = text;
  ui.text.scrollTop = 0;
  puttingSourceText = true;
  try {
    ui.text.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' }));
  } finally {
    puttingSourceText = false;
  }
}

/**
 * The text box already holds text: ask first, in the message area, with two
 * buttons. One question for every source, so they all ask the same way.
 * `what`: e.g. "the text of “report.pdf”".
 */
function askToReplace(what, { onReplace, onKeep }) {
  showMessage(`Replace the text in the box with ${what}?`, { info: true, action: 'Replace', onAction: onReplace });
  const keep = document.createElement('button');
  keep.type = 'button';
  keep.className = 'button';
  keep.textContent = 'Keep my text';
  keep.addEventListener('click', () => {
    onKeep?.();
    hideMessage();
  });
  ui.message.append(' ', keep);
  ui.message.querySelector('button')?.focus();
}

// One line for whichever source is at work, with its Cancel button. Only one
// source works at a time: each new one gets the next number, and older ones stop.
const sourceUi = { status: $('source-status'), statusText: $('source-status-text'), cancel: $('source-cancel') };
let sourceRun = 0;
let activeSource = null; // 'pdf' | 'epub' | 'link' | null

// ---- Open PDF (src/pdf/) ----
// The PDF code and its 5 MB reader are fetched only when a PDF is opened.
const pdfUi = { button: $('pdf-button'), file: $('pdf-file') };
const pdfDeps = {
  status: sourceUi.status,
  statusText: sourceUi.statusText,
  focusAfter: pdfUi.button,
  showMessage,
  hideMessage,
  askToReplace,
  hasText: () => ui.text.value.trim() !== '',
  putText: putSourceText,
};
let pdfCode = null;
async function openPdfFile(file) {
  const run = ++sourceRun;
  activeSource = 'pdf';
  cancelLink(); // only one source at a time
  await stopEpubQuietly();
  if (run !== sourceRun) return;
  let code;
  try {
    code = await (pdfCode ??= import('./pdf/open-pdf.js'));
  } catch {
    pdfCode = null; // try loading again next time
    if (run === sourceRun) showMessage('The PDF reader could not be loaded. Please check the internet connection and try again.');
    return;
  }
  if (run === sourceRun) code.openPdf(file, pdfDeps); // (unless another source was asked for meanwhile)
}
pdfUi.button.addEventListener('click', () => pdfUi.file.click());
pdfUi.file.addEventListener('change', () => {
  const file = pdfUi.file.files[0];
  pdfUi.file.value = ''; // so the same file can be chosen again
  if (file) openPdfFile(file);
});
/** Another source is starting: a PDF being read (or its pending question) is dropped without a word. */
async function stopPdfQuietly() {
  try {
    (await pdfCode)?.stopPdfQuietly(pdfDeps);
  } catch {
    /* the PDF code never loaded, so no PDF is being read */
  }
}
// ---- end of Open PDF ----

// ---- Open EPUB (src/epub/) ----
// The EPUB code and fflate (~8 KB gzipped) are fetched only when an EPUB is opened or dropped.
const epubUi = { button: $('epub-button'), file: $('epub-file') };
const epubDeps = {
  status: sourceUi.status,
  statusText: sourceUi.statusText,
  focusAfter: epubUi.button,
  showMessage,
  hideMessage,
  askToReplace,
  hasText: () => ui.text.value.trim() !== '',
  putText: putSourceText,
};
let epubCode = null;
async function openEpubFile(file) {
  const run = ++sourceRun;
  activeSource = 'epub';
  cancelLink(); // only one source at a time
  await stopPdfQuietly();
  if (run !== sourceRun) return;
  let code;
  try {
    code = await (epubCode ??= import('./epub/open-epub.js'));
  } catch {
    epubCode = null; // try loading again next time
    if (run === sourceRun) showMessage('The EPUB reader could not be loaded. Please check the internet connection and try again.');
    return;
  }
  if (run === sourceRun) code.openEpub(file, epubDeps);
}
epubUi.button.addEventListener('click', () => epubUi.file.click());
epubUi.file.addEventListener('change', () => {
  const file = epubUi.file.files[0];
  epubUi.file.value = ''; // so the same file can be chosen again
  if (file) openEpubFile(file);
});
/** Another source is starting: an EPUB being read (or its pending question) is dropped without a word. */
async function stopEpubQuietly() {
  try {
    (await epubCode)?.stopEpubQuietly(epubDeps);
  } catch {
    /* the EPUB code never loaded, so no EPUB is being read */
  }
}
// ---- end of Open EPUB ----

sourceUi.cancel.addEventListener('click', async () => {
  if (linkRun !== null) stopLink();
  else if (activeSource === 'epub') (await epubCode)?.stopEpub(epubDeps);
  else (await pdfCode)?.stopPdf(pdfDeps);
});
// A file dropped onto the text box is opened (otherwise the browser would leave the page to show it).
// Routes EPUBs to the EPUB reader and PDFs (or unknown files) to the PDF reader.
async function openDroppedFile(file) {
  const isEpubName = /\.epub$/i.test(file.name || '') || file.type === 'application/epub+zip';
  if (isEpubName) return openEpubFile(file);
  try {
    const head = new Uint8Array(await file.slice(0, 128).arrayBuffer());
    const isZip = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05);
    if (isZip && new TextDecoder('latin1').decode(head).includes('application/epub+zip')) return openEpubFile(file);
  } catch {
    /* fall through to PDF reader */
  }
  return openPdfFile(file);
}
const dragsFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
ui.text.addEventListener('dragover', (event) => {
  if (!dragsFiles(event)) return;
  event.preventDefault();
  ui.text.classList.add('drop-target');
});
ui.text.addEventListener('dragleave', () => ui.text.classList.remove('drop-target'));
ui.text.addEventListener('drop', (event) => {
  ui.text.classList.remove('drop-target');
  if (!dragsFiles(event)) return;
  event.preventDefault();
  const file = event.dataTransfer.files[0];
  if (file) openDroppedFile(file);
});

// ---- Read a link (src/link/) ----
// Your own helper server (the address and key in the studio link, Settings)
// fetches the page; the article is picked out on this device. Works with the
// "Studio voice" switch on or off. The link code and its article finder are
// fetched only when the form opens or a link is read, so a normal visit
// downloads none of it.
const linkUi = { button: $('link-button'), form: $('link-form'), url: $('link-url'), close: $('link-close'), privacy: $('link-privacy') };
const LINK_TEXT = {
  fetching: 'Fetching the page…',
  finding: 'Finding the article…',
  stopped: 'Stopped reading the link. The text box was not changed.',
  noCode: 'The link reader could not be loaded. Please check the internet connection and try again.',
  offer: 'That looks like a link. Read the page?',
  // Said instead of the link code's own words for these two, which do not name the setting.
  no_helper: 'Reading a link needs your studio link in Settings.',
  key: 'Reading a link needs your studio link in Settings, and the one there was not accepted; please paste it again.',
};
let linkCode = null;
function loadLinkCode() {
  if (!linkCode) {
    linkCode = import('./link/index.js');
    linkCode.catch(() => (linkCode = null)); // try loading again next time
  }
  return linkCode;
}
let linkRun = null; // the number (from sourceRun) of the link being read or waiting for its question
let linkFieldWanted = false; // the studio link field is shown even with the studio voice off (see updateStudio)

function showLinkStatus(text) {
  sourceUi.status.hidden = false; // shown first, so screen readers announce the text that follows
  sourceUi.statusText.textContent = text;
}
function hideLinkStatus() {
  // Keep keyboard users in place when the Cancel button they are on disappears.
  const hadFocus = sourceUi.status.contains(document.activeElement);
  sourceUi.status.hidden = true;
  sourceUi.statusText.textContent = '';
  if (hadFocus) linkUi.button.focus();
}
/** Drops the link being read (its answer is ignored when it comes), without a word. */
function cancelLink() {
  if (linkRun === null) return;
  linkRun = null;
  hideLinkStatus();
}
/** The Cancel button next to "Fetching the page…". */
function stopLink() {
  cancelLink();
  showMessage(LINK_TEXT.stopped, { info: true });
}

async function readLinkFrom(input) {
  const run = ++sourceRun;
  activeSource = 'link';
  linkRun = run;
  const current = () => linkRun === run;
  hideMessage();
  await Promise.all([stopPdfQuietly(), stopEpubQuietly()]); // only one source at a time
  if (!current()) return;
  showLinkStatus(LINK_TEXT.fetching);
  let code;
  try {
    code = await loadLinkCode();
  } catch {
    if (current()) {
      cancelLink();
      showMessage(LINK_TEXT.noCode);
    }
    return;
  }
  linkUi.privacy.textContent = code.PRIVACY_NOTE; // (in case it could not be loaded when the form opened)
  if (!current()) return;
  const result = await code.readLink(input, {
    helper: parseLink(ui.studioLink.value), // the field, as for the studio; null when it is empty
    // Once the helper has answered, the rest happens on this device.
    fetch: async (...args) => {
      const response = await fetch(...args);
      if (current()) showLinkStatus(LINK_TEXT.finding);
      return response;
    },
  });
  if (!current()) return; // cancelled, or another source started meanwhile: the answer is ignored
  hideLinkStatus();
  if (!result.ok) {
    linkRun = null;
    showLinkFailure(result);
    return;
  }
  // No question when the box holds nothing but this same link (it was just pasted there).
  const boxText = ui.text.value.trim();
  if (boxText && boxText !== String(input).trim()) {
    askToReplace(`the text of ${result.title ? `“${result.title}”` : 'the page'}`, {
      onReplace: () => placeLink(result, run),
      onKeep: () => {
        if (linkRun === run) linkRun = null;
      },
    });
  } else placeLink(result, run);
}

function placeLink(result, run) {
  if (linkRun !== run) return;
  linkRun = null;
  linkUi.url.value = '';
  closeLinkForm();
  putSourceText(result.text, { title: result.title || '', headings: result.headings || [] });
  showMessage(linkSummary(result), { info: true });
}

/** "“Quiet Streets” · townpost.example.com · about 2 minutes of listening. Press Play to listen." plus any warnings. */
function linkSummary({ title, site, minutes, warnings = [] }) {
  const about = `about ${minutes} minute${minutes === 1 ? '' : 's'} of listening`;
  const line = [title && `“${title}”`, site, about].filter(Boolean).join(' · ');
  return [`${line}. Press Play to listen.`, ...warnings].join(' ');
}

// The link code's message is shown as it is (for a PDF it already says to
// download it and use Open PDF); a missing or refused studio link gets a way to Settings.
function showLinkFailure({ kind, message }) {
  if (kind === 'no_helper' || kind === 'key') showMessage(LINK_TEXT[kind], { action: 'Open Settings', onAction: showStudioLinkField });
  else showMessage(message);
}
/** Opens Settings at the studio link field (shown even when the studio voice is off). */
function showStudioLinkField() {
  hideMessage();
  linkFieldWanted = true;
  ui.studioSetup.hidden = false;
  if (ui.prefsPanel) ui.prefsPanel.open = true;
  syncSettingsButton();
  ui.studioLink.focus();
}

function openLinkForm({ focus = true } = {}) {
  linkUi.form.hidden = false;
  linkUi.button.setAttribute('aria-expanded', 'true');
  if (focus) linkUi.url.focus();
  // Fetch the link code now: it holds the privacy note, and it is usually here by the time a link is pasted.
  loadLinkCode().then(
    (code) => (linkUi.privacy.textContent = code.PRIVACY_NOTE),
    () => {}, // said when a link is read
  );
}
function closeLinkForm() {
  const hadFocus = linkUi.form.contains(document.activeElement);
  linkUi.form.hidden = true;
  linkUi.button.setAttribute('aria-expanded', 'false');
  if (hadFocus) linkUi.button.focus();
}
linkUi.button.addEventListener('click', () => (linkUi.form.hidden ? openLinkForm() : closeLinkForm()));
linkUi.close.addEventListener('click', closeLinkForm);
linkUi.form.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  closeLinkForm();
});
linkUi.form.addEventListener('submit', (event) => {
  event.preventDefault(); // Enter or "Read": the page stays where it is
  readLinkFrom(linkUi.url.value.trim());
});
// A paste of nothing but a web address goes into the box as usual; Hearshot
// only offers to read the page (with the form and its privacy note in view).
ui.text.addEventListener('paste', (event) => {
  const pasted = (event.clipboardData?.getData('text/plain') ?? '').trim();
  if (!/^https?:\/\/\S+$/i.test(pasted)) return;
  showMessage(LINK_TEXT.offer, {
    info: true,
    action: 'Read the page',
    onAction: () => {
      linkUi.url.value = pasted;
      openLinkForm({ focus: false }); // (no focus: it would open a phone's keyboard)
      readLinkFrom(pasted);
    },
  });
});
// ---- end of Read a link ----

// ==== end of sources ========================================================

// ---- transport -------------------------------------------------------------

function play() {
  if (!reader.sentences.length || ui.reading.hidden) {
    if (!ui.text.value.trim()) {
      showMessage('Paste or type some text first, then press Play.');
      ui.text.focus();
      return;
    }
    if (!showReading()) {
      showMessage('There are no words to read in that text.');
      return;
    }
  }
  hideMessage();
  startModel();
  reader.play();
}

// Play / pause. Taps that follow each other quickly (an impatient listener
// tapping again while the voice is being prepared) count as one, so they can
// not flip between playing and paused; a tap after a short break still
// pauses, or cancels the wait. The space bar follows the same rule.
let lastTap = -Infinity;
ui.play.addEventListener('click', () => {
  const now = performance.now();
  const repeat = isRepeatTap(now, lastTap);
  lastTap = now;
  if (repeat) return;
  if (reader.state === 'playing' || reader.state === 'waiting') reader.pause();
  else play();
});
ui.prev.addEventListener('click', () => reader.previous());
ui.back15.addEventListener('click', () => reader.skipSeconds(-15));
ui.fwd15.addEventListener('click', () => reader.skipSeconds(15));
ui.next.addEventListener('click', () => reader.next());
ui.stop.addEventListener('click', () => reader.stop());

document.addEventListener('keydown', (event) => {
  const tag = event.target.tagName;
  if (['TEXTAREA', 'INPUT', 'SELECT'].includes(tag) || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === ' ' && tag !== 'BUTTON' && tag !== 'SUMMARY') {
    event.preventDefault();
    if (!event.repeat) ui.play.click(); // holding the key down is not several taps
  } else if (event.key === '[' || (event.shiftKey && event.key === 'ArrowLeft')) {
    reader.skipSeconds(-15);
  } else if (event.key === ']' || (event.shiftKey && event.key === 'ArrowRight')) {
    reader.skipSeconds(15);
  } else if (event.key === 'ArrowLeft') reader.previous();
  else if (event.key === 'ArrowRight') reader.next();
});

function updateMediaPosition() {
  if (!navigator.mediaSession?.setPositionState || !charSuffix || !reader.sentences.length) return;
  const total = estimateRemainingSeconds(charSuffix, 0, 1);
  const left = estimateRemainingSeconds(charSuffix, reader.current, 1);
  const duration = Math.max(1, total);
  const position = Math.max(0, Math.min(duration, total - left));
  try {
    navigator.mediaSession.setPositionState({ duration, playbackRate: reader.tempo, position });
  } catch {
    /* setPositionState unsupported or invalid state */
  }
}

if (navigator.mediaSession) {
  const handlers = {
    play,
    pause: () => reader.pause(),
    previoustrack: () => reader.previous(),
    nexttrack: () => reader.next(),
    seekbackward: (details) => reader.skipSeconds(-(details?.seekOffset || 15)),
    seekforward: (details) => reader.skipSeconds(details?.seekOffset || 15),
    stop: () => reader.stop(),
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      /* action not supported */
    }
  }
}

// ---- reading font size ------------------------------------------------------

const MIN_FONT_REM = 0.95;
const MAX_FONT_REM = 1.6;
let readingFontRem = Math.min(MAX_FONT_REM, Math.max(MIN_FONT_REM, Number(settings.get('fontSize', '1.15')) || 1.15));
function applyReadingFontSize(save = false) {
  readingFontRem = Math.round(Math.min(MAX_FONT_REM, Math.max(MIN_FONT_REM, readingFontRem)) * 100) / 100;
  document.documentElement.style.setProperty('--reading-size', `${readingFontRem.toFixed(2)}rem`);
  ui.fontSmaller.disabled = readingFontRem <= MIN_FONT_REM + 0.01;
  ui.fontLarger.disabled = readingFontRem >= MAX_FONT_REM - 0.01;
  if (save) settings.set('fontSize', readingFontRem.toFixed(2));
}
applyReadingFontSize(false);
ui.fontSmaller.addEventListener('click', () => {
  readingFontRem -= 0.1;
  applyReadingFontSize(true);
});
ui.fontLarger.addEventListener('click', () => {
  readingFontRem += 0.1;
  applyReadingFontSize(true);
});

// ---- tempo, voice, sleep timer and wake lock -------------------------------

const sleepTimer = createSleepTimer({
  onTick(text) {
    setText(ui.sleepValue, text);
    updateMoreText();
  },
  onExpire() {
    ui.sleepTimer.value = 'off';
    reader.pause();
    showMessage('Sleep timer ended — playback paused.', { info: true });
  },
});

ui.sleepTimer.addEventListener('change', () => sleepTimer.set(ui.sleepTimer.value));

function updateMoreText() {
  const sleep = sleepTimer.label();
  ui.moreText.textContent = `${voiceName(ui.voice.value)} · ${reader.tempo.toFixed(2)}×${sleep ? ` · ${sleep}` : ''}`;
}

let tempoSaveTimer = null;
function setTempo(value, { immediate = false } = {}) {
  const tempo = Math.min(2.5, Math.max(0.5, Number(value) || 1));
  ui.tempo.value = tempo;
  ui.tempoValue.textContent = `${tempo.toFixed(2)}×`;
  for (const chip of ui.tempoPresets.querySelectorAll('.chip')) {
    chip.setAttribute('aria-pressed', String(Math.abs(Number(chip.dataset.tempo) - tempo) < 0.001));
  }
  reader.setTempo(tempo);
  clearTimeout(tempoSaveTimer);
  if (immediate) settings.set('tempo', tempo);
  else tempoSaveTimer = setTimeout(() => settings.set('tempo', tempo), 250);
  updateMoreText();
  if (reader.sentences.length) updateProgress();
  updateMediaPosition();
}
ui.tempo.addEventListener('input', () => setTempo(ui.tempo.value));
ui.tempo.addEventListener('change', () => setTempo(ui.tempo.value, { immediate: true }));
ui.tempoPresets.addEventListener('click', (event) => {
  const chip = event.target.closest('.chip[data-tempo]');
  if (chip) setTempo(chip.dataset.tempo, { immediate: true });
});

// Screen Wake Lock: keeps a phone awake while playing so the browser does not
// stall background audio when the screen locks. Shown only where supported.
let wakeLockSentinel = null;
const wakeLockSupported = typeof navigator !== 'undefined' && 'wakeLock' in navigator;
if (wakeLockSupported) {
  ui.wakeLockField.hidden = ui.wakeLockHelp.hidden = false;
  ui.wakeLock.checked = settings.get('wakeLock', 'on') !== 'off';
  ui.wakeLock.addEventListener('change', () => {
    settings.set('wakeLock', ui.wakeLock.checked ? 'on' : 'off');
    syncWakeLock();
  });
}
async function syncWakeLock() {
  if (!wakeLockSupported) return;
  const want = ui.wakeLock.checked && (reader.state === 'playing' || reader.state === 'waiting') && document.visibilityState === 'visible';
  if (want && !wakeLockSentinel) {
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => (wakeLockSentinel = null));
    } catch {
      /* battery saver or browser policy declined wake lock */
    }
  } else if (!want && wakeLockSentinel) {
    try {
      await wakeLockSentinel.release();
    } catch {
      /* already released */
    }
    wakeLockSentinel = null;
  }
}
document.addEventListener('visibilitychange', () => {
  syncWakeLock();
  if (document.visibilityState === 'hidden') scheduleSessionSave(true);
});

for (const group of VOICE_GROUPS) {
  const optgroup = document.createElement('optgroup');
  optgroup.label = group.label;
  for (const id of group.voices) optgroup.append(new Option(voiceLabel(id), id));
  ui.voice.append(optgroup);
}
ui.voice.addEventListener('change', () => {
  reader.setVoice(ui.voice.value); // cheap: nothing is thrown away or re-drawn
  studio.voiceChanged();
  settings.set('voice', ui.voice.value);
  updateMoreText();
});

// Phones: the voice and tempo row folds away to keep the player small.
ui.more.addEventListener('click', () => {
  const open = ui.more.getAttribute('aria-expanded') !== 'true';
  ui.more.setAttribute('aria-expanded', String(open));
  ui.settingsRow.classList.toggle('open', open);
});

// "Expressive reading" (on unless switched off before): whispered, raised or
// slower quotes and German or Spanish sounds. Switching it never stops the
// sound; sentences whose delivery changes are re-made from the next one on.
ui.expressive.checked = settings.get('expressive', 'on') !== 'off';
reader.setExpressive(ui.expressive.checked);
ui.expressive.addEventListener('change', () => {
  reader.setExpressive(ui.expressive.checked);
  settings.set('expressive', ui.expressive.checked ? 'on' : 'off');
});

// "Studio voice" (off unless switched on): an acted voice from the owner's own
// cloud machine (src/studio/studio.js). The link holds the address and the key;
// it is kept in this browser's storage and never shown again in full.
const studio = new Studio(reader);
const STUDIO_TEXT = {
  unset: 'Paste your studio link to use the studio voice.',
  idle: 'The studio starts when you open the app or when you press Play.',
  starting: 'The studio is starting (about 2 to 5 minutes). The voice on this device reads meanwhile.',
  error: 'The studio is not available. The voice on this device reads.',
};
// With "Studio only" nothing plays without the studio, so the line says so.
const STUDIO_ONLY_TEXT = {
  idle: 'The studio starts when you open the app or when you press Play. Nothing plays until it is ready.',
  starting: 'The studio is starting (about 2 to 5 minutes). Nothing plays until then.',
  error: 'The studio is not available, so nothing can play.',
};
const ONLY_HINT = ' Nothing plays meanwhile; switch off “Studio only” to hear the voice on this device.';
function updateStudio() {
  const on = ui.studio.checked;
  ui.studioSetup.hidden = !on && !linkFieldWanted; // "Read a link" may ask for the field with the studio off

  ui.studioStatus.hidden = !on;
  ui.studioOnlyField.hidden = ui.studioOnlyHelp.hidden = !on;
  const made = reader.studioCount;

  // Header activation/status button stays visible at all times.
  syncStudioButton(ui.studioPill, ui.studioPillText, {
    on,
    state: studio.state,
    note: studio.note,
    made,
    total: reader.sentences.length,
  });

  const fallbackText = studio.state === 'unset' ? studioUnsetMessage(ui.studioLink.value, parseLink) : STUDIO_TEXT[studio.state] ?? '';
  if (studioOnly) {
    const skipped = reader.studioSkipped;
    const passed = skipped ? ` · ${skipped} skipped (the studio could not make ${skipped === 1 ? 'it' : 'them'})` : '';
    const ready = `Studio voice ready · ${made} of ${reader.sentences.length} sentences acted${passed}`;
    ui.studioStatus.textContent = studio.note ? studio.note + ONLY_HINT : studio.state === 'ready' ? ready : STUDIO_ONLY_TEXT[studio.state] ?? fallbackText;
    return;
  }
  const ready = made ? `Studio voice ready · ${made} of ${reader.sentences.length} sentences acted` : 'Studio voice ready.';
  ui.studioStatus.textContent = studio.note || (studio.state === 'ready' ? ready : fallbackText);
}

ui.studioPill.addEventListener('click', () => {
  handleStudioButtonClick({
    on: ui.studio.checked,
    studio,
    activate: () => {
      ui.studio.checked = true;
      settings.set('studio', 'on');
      warmOrRetryStudio();
      updateProgress();
    },
    openSettings: (target) => {
      if (ui.prefsPanel) ui.prefsPanel.open = true;
      syncSettingsButton();
      const focusEl = target === 'link' ? ui.studioLink : ui.studio;
      focusEl?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      focusEl?.focus?.();
    },
  });
});

// "Studio only" (off unless switched on): the voice on this device is not used
// at all, which saves a phone's power and memory. It counts only while the
// studio voice is on and has a link; otherwise everything is as without it.
function applyStudioOnly() {
  const link = parseLink(ui.studioLink.value);
  const on = ui.studio.checked && ui.studioOnly.checked && Boolean(link?.url && link?.key);
  if (on === studioOnly) return;
  studioOnly = on;
  reader.setStudioOnly(on);
  studio.setOnly(on);
  if (on) {
    // If the voice on this device was started in this visit: stop it, which frees its memory.
    modelRun++; // answers from it are ignored from now on
    modelStarted = false;
    download = null;
    engine.release();
    ui.modelCard.hidden = true;
    updateStatus();
  } else {
    // Back to the voice on this device, as when the page opens (no reload needed).
    restartModel();
    reader.retry();
  }
}

// `warm`: start the studio now, before Play, so the wait passes while a text is pasted. Only when
// the page opens and when the studio is switched on or given a link (the studio checks the rest).
function configureStudio(warm = false) {
  const link = parseLink(ui.studioLink.value); // the field, so it works for this visit even when storage is blocked
  studio.configure({ on: ui.studio.checked, url: link?.url, key: link?.key, warm });
  applyStudioOnly();
  updateStudio();
}
ui.studio.checked = settings.get('studio', 'off') === 'on';
ui.studioLink.value = settings.get('studioLink', '');
ui.studioOnly.checked = settings.get('studioOnly', 'off') === 'on';
function warmOrRetryStudio({ retryError = false } = {}) {
  const warmBefore = studio.warmUps;
  configureStudio(true);
  if (studio.warmUps === warmBefore && ui.studio.checked && (studio.state === 'idle' || (retryError && studio.state === 'error'))) {
    studio.retry();
  }
}

let lastStudioLink = cleanStudioLink(ui.studioLink.value);
function applyStudioLink({ force = false } = {}) {
  const val = cleanStudioLink(ui.studioLink.value);
  if (!force && val === lastStudioLink) return;
  lastStudioLink = val;
  ui.studioLink.value = val;
  settings.set('studioLink', val);
  if (force && val) {
    ui.studio.checked = true;
    settings.set('studio', 'on');
  }
  if (force) warmOrRetryStudio({ retryError: true });
  else configureStudio(true);
  updateProgress();
}
ui.studioOnly.addEventListener('change', () => {
  settings.set('studioOnly', ui.studioOnly.checked ? 'on' : 'off');
  applyStudioOnly();
  updateStudio();
  updateProgress();
});
ui.studio.addEventListener('change', () => {
  settings.set('studio', ui.studio.checked ? 'on' : 'off');
  warmOrRetryStudio();
  updateProgress();
});
ui.studioLink.addEventListener('change', () => applyStudioLink());
ui.studioLink.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  applyStudioLink({ force: true });
});
ui.studioLink.addEventListener('input', (event) => {
  const cleaned = cleanStudioLink(ui.studioLink.value);
  if (event.inputType === 'insertFromPaste' || !cleaned) applyStudioLink();
});
ui.studioConnect?.addEventListener('click', () => applyStudioLink({ force: true }));
ui.studioLinkToggle?.addEventListener('click', () => {
  const show = ui.studioLink.type === 'password';
  ui.studioLink.type = show ? 'text' : 'password';
  ui.studioLinkToggle.textContent = show ? 'Hide' : 'Show';
  ui.studioLinkToggle.setAttribute('aria-pressed', String(show));
  ui.studioLinkToggle.setAttribute('aria-label', show ? 'Hide studio link' : 'Show studio link');
});

// ---- header theme, settings sheet, and PWA install --------------------------

let currentTheme = applyTheme(document.documentElement, ui.themeButton, settings.get('theme', 'auto'));
ui.themeButton?.addEventListener('click', () => {
  currentTheme = applyTheme(document.documentElement, ui.themeButton, nextTheme(currentTheme));
  settings.set('theme', currentTheme);
});

function syncSettingsButton() {
  const open = Boolean(ui.prefsPanel?.open);
  ui.settingsButton?.setAttribute('aria-expanded', String(open));
  ui.settingsButton?.classList.toggle('is-active', open);
}
ui.settingsButton?.addEventListener('click', () => {
  if (!ui.prefsPanel) return;
  ui.prefsPanel.open = !ui.prefsPanel.open;
  syncSettingsButton();
});
ui.prefsPanel?.addEventListener('toggle', syncSettingsButton);
syncSettingsButton();

let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  if (ui.installButton) ui.installButton.hidden = false;
});
ui.installButton?.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  const prompt = deferredInstallPrompt;
  deferredInstallPrompt = null;
  if (ui.installButton) ui.installButton.hidden = true;
  try {
    await prompt.prompt();
    await prompt.userChoice;
  } catch {
    /* install prompt dismissed or unavailable */
  }
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  if (ui.installButton) ui.installButton.hidden = true;
});
studio.addEventListener('change', () => {
  updateStudio();
  updateProgress();
});
reader.addEventListener('generated', updateStudio);

// ---- download --------------------------------------------------------------

/** "" at normal speed, otherwise e.g. "1.6" (the file is made at the speed it was prepared at). */
function fileSpeed() {
  // ("Studio only": every sentence is made at normal speed.)
  return reader.speed === 1 || studioOnly ? '' : speedFactor(reader.speed).toFixed(1);
}

ui.download.addEventListener('click', () => {
  if (!reader.complete) {
    if (reader.buffered && !reader.prepareAll && !studioOnly) {
      startModel();
      reader.prepareFull();
    }
    return;
  }
  const wav = reader.toWav();
  if (!wav) return;
  const name = (loadedText ?? '').trim().split(/\s+/).slice(0, 5).join(' ').replace(/[^\p{L}\p{N} ]/gu, '').trim() || 'reading';
  const speed = fileSpeed() ? ` (${fileSpeed()}x speed)` : '';
  const link = document.createElement('a');
  link.href = URL.createObjectURL(wav);
  link.download = `Hearshot - ${name}${speed}.wav`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
});

// ---- keeping the screen in sync --------------------------------------------

let highlighted = null;
let lastAriaPct = -1;
let userScrolledAway = false;
let isProgrammaticScroll = false;
let programmaticScrollTimer = null;
let scrollRaf = 0;
let scrubbing = false;
let scrubIndex = 0;

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function clearProgrammaticScroll() {
  isProgrammaticScroll = false;
  clearTimeout(programmaticScrollTimer);
  programmaticScrollTimer = null;
}

function scrollToHighlighted() {
  if (!highlighted) return;
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  isProgrammaticScroll = true;
  clearTimeout(programmaticScrollTimer);
  programmaticScrollTimer = setTimeout(clearProgrammaticScroll, smooth ? 1500 : 150);
  highlighted.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
}

if ('onscrollend' in window) {
  window.addEventListener('scrollend', clearProgrammaticScroll, { passive: true });
}
const onUserScrollIntent = () => {
  if (isProgrammaticScroll) clearProgrammaticScroll();
};
window.addEventListener('wheel', onUserScrollIntent, { passive: true });
window.addEventListener('touchstart', onUserScrollIntent, { passive: true });

function syncFollowPill(box = null, playerTop = null) {
  if (!highlighted || ui.reading.hidden || reader.state === 'idle') {
    ui.follow.hidden = true;
    userScrolledAway = false;
    return;
  }
  const rect = box ?? highlighted.getBoundingClientRect();
  const bottomLimit = playerTop ?? ui.player.getBoundingClientRect().top;
  const above = rect.bottom < 0;
  const below = rect.top > bottomLimit;
  if (!above && !below) {
    userScrolledAway = false;
    ui.follow.hidden = true;
  } else if (userScrolledAway) {
    setText(ui.follow, above ? 'Back to playing ↑' : 'Back to playing ↓');
    ui.follow.hidden = false;
  }
}

window.addEventListener(
  'scroll',
  () => {
    if (scrollRaf || ui.reading.hidden || !highlighted || reader.state === 'idle') return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (ui.reading.hidden || !highlighted || reader.state === 'idle') return;
      if (isProgrammaticScroll) return;
      const box = highlighted.getBoundingClientRect();
      const playerTop = ui.player.getBoundingClientRect().top;
      if (box.bottom < 0 || box.top > playerTop) userScrolledAway = true;
      syncFollowPill(box, playerTop);
    });
  },
  { passive: true },
);

ui.follow.addEventListener('click', () => {
  userScrolledAway = false;
  ui.follow.hidden = true;
  scrollToHighlighted();
});

// ---- scrubbable progress bar -----------------------------------------------

function ratioFromPointer(event) {
  const rect = ui.bar.getBoundingClientRect();
  if (!rect.width) return 0;
  return Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
}

function previewScrub(ratio) {
  const n = reader.sentences.length;
  if (!n) return;
  scrubIndex = sentenceIndexFromRatio(ratio, n);
  ui.barPlayed.style.transform = `scaleX(${ratio})`;
  const left = formatTimeLeft(estimateRemainingSeconds(charSuffix, scrubIndex, reader.tempo));
  setText(ui.positionText, `Jump to sentence ${scrubIndex + 1} of ${n}${left ? ` · ${left}` : ''}`);
}

ui.bar.addEventListener('pointerdown', (event) => {
  if (!reader.sentences.length) return;
  scrubbing = true;
  ui.bar.classList.add('is-scrubbing');
  ui.bar.setPointerCapture?.(event.pointerId);
  previewScrub(ratioFromPointer(event));
});
ui.bar.addEventListener('pointermove', (event) => {
  if (!scrubbing) return;
  previewScrub(ratioFromPointer(event));
});
function finishScrub(commit) {
  if (!scrubbing) return;
  scrubbing = false;
  ui.bar.classList.remove('is-scrubbing');
  if (commit && reader.sentences.length) {
    userScrolledAway = false;
    ui.follow.hidden = true;
    if (ui.reading.hidden) showReading();
    reader.jumpTo(scrubIndex);
  } else {
    updateProgress();
  }
}
ui.bar.addEventListener('pointerup', () => finishScrub(true));
ui.bar.addEventListener('pointercancel', () => finishScrub(false));
ui.bar.addEventListener('keydown', (event) => {
  const n = reader.sentences.length;
  if (!n) return;
  let target = null;
  if (event.key === 'ArrowRight') target = Math.min(n - 1, reader.current + 1);
  else if (event.key === 'ArrowLeft') target = Math.max(0, reader.current - 1);
  else if (event.key === 'PageDown') target = Math.min(n - 1, reader.current + 10);
  else if (event.key === 'PageUp') target = Math.max(0, reader.current - 10);
  else if (event.key === 'Home') target = 0;
  else if (event.key === 'End') target = n - 1;
  if (target === null) return;
  event.preventDefault();
  event.stopPropagation();
  userScrolledAway = false;
  if (ui.reading.hidden) showReading();
  reader.jumpTo(target);
});

function updateHighlight() {
  highlighted?.classList.remove('current');
  highlighted?.removeAttribute('aria-current');
  highlighted = sentenceEls[reader.current] ?? null;
  if (!highlighted || reader.state === 'idle') {
    ui.follow.hidden = true;
    userScrolledAway = false;
    return;
  }
  highlighted.classList.add('current');
  highlighted.setAttribute('aria-current', 'true');
  const box = highlighted.getBoundingClientRect();
  const playerTop = ui.player.getBoundingClientRect().top;
  if (box.top < 0 || box.bottom > playerTop) {
    if (userScrolledAway) syncFollowPill(box, playerTop);
    else scrollToHighlighted();
  } else {
    syncFollowPill(box, playerTop);
  }
}

/** Fast path for 'time' events: GPU-composited scaleX only, zero layout or O(N) scans. */
function updatePlayedBar() {
  if (scrubbing) return;
  const pos = reader.position;
  ui.barPlayed.style.transform = `scaleX(${pos})`;
  const pct = Math.round(pos * 100);
  if (pct !== lastAriaPct) {
    lastAriaPct = pct;
    ui.bar.setAttribute('aria-valuenow', pct);
  }
}

function updateProgress() {
  const n = reader.sentences.length;
  const ready = reader.readyCount;
  const complete = reader.complete;
  const skipped = studioOnly ? reader.studioSkipped : 0; // sentences the studio could not make
  const prep = formatPrepStatus({
    total: n,
    ready,
    complete,
    buffered: reader.buffered,
    prepareAll: reader.prepareAll,
    mixedSpeeds: reader.mixedSpeeds,
    skipped,
    fileSpeed: fileSpeed(),
    studioOnly,
    studioState: studio.state,
    engineReady: Boolean(engine.device),
    modelStarted,
  });
  updatePlayedBar();
  ui.barReady.style.transform = `scaleX(${n ? ready / n : 0})`;
  if (!n) {
    setText(ui.positionText, 'Nothing to read yet');
    setText(ui.preparedText, '');
  } else if (!scrubbing) {
    const note = reader.switching ? ` · switching to ${voiceName(reader.voice)}…` : '';
    const left = formatTimeLeft(estimateRemainingSeconds(charSuffix, reader.current, reader.tempo));
    const leftPart = left ? ` · ${left}` : '';
    setText(ui.positionText, reader.state === 'waiting' ? WAIT_TEXT[ring.phase] ?? WAIT_TEXT.preparing : `Sentence ${reader.current + 1} of ${n}${leftPart}${note}`);
    setText(ui.preparedText, prep.preparedText);
  }
  setText(ui.download, prep.canPrepareFull ? 'Prepare full audio' : 'Download audio');
  ui.download.disabled = prep.canPrepareFull ? false : !complete || reader.mixedSpeeds || skipped > 0;
  setText(ui.downloadText, prep.downloadText);
}

function updateState() {
  const active = reader.state === 'playing' || reader.state === 'waiting';
  const waiting = reader.state === 'waiting';
  if (waiting) ring.start();
  else ring.stop({ heard: reader.state === 'playing' });
  ui.play.classList.toggle('is-playing', active);
  const label = waiting ? 'Cancel' : active ? 'Pause' : 'Play';
  ui.play.setAttribute('aria-label', label);
  ui.play.title = `${label} (space)`;
  if (navigator.mediaSession) navigator.mediaSession.playbackState = active ? 'playing' : 'paused';
  syncWakeLock();
  if (reader.state === 'paused') {
    scheduleSessionSave(true);
    savePrior(true);
  }
  updateHighlight();
  updateProgress();
  updateMediaPosition();
}

reader.addEventListener('state', updateState);
reader.addEventListener('sentence', () => {
  const para = reader.sentences[reader.current]?.para ?? null;
  if (reader.state === 'playing' && lastSentencePara !== null && para !== null && para !== lastSentencePara) {
    sleepTimer.onParagraphChange();
  }
  lastSentencePara = para;
  updateChapterSelect();
  updateHighlight();
  updateProgress();
  updateMediaPosition();
  scheduleSessionSave();
});
reader.addEventListener('generated', () => {
  updateProgress();
  updateStatus();
  savePrior(reader.complete);
  if (reader.stats.length) removePreviousModel();
});

// The model of earlier versions has been replaced by one that also reports
// when each sentence starts. Once the new one works, free the old one's space.
let previousRemoved = false;
async function removePreviousModel() {
  // Preview builds published beside the main one set VITE_KEEP_OLD_MODEL=1, so
  // the main version (which still uses the old model) does not have to download it again.
  if (previousRemoved || import.meta.env.VITE_KEEP_OLD_MODEL === '1') return;
  previousRemoved = true;
  const freed = await engine.removePreviousModel();
  if (freed > 0 && ui.message.hidden) {
    showMessage(`Removed the previous voice model (${Math.round(freed / 1e6)} MB) to free space on this device.`, { info: true });
  }
}
reader.addEventListener('time', updatePlayedBar);
reader.addEventListener('slow', () => {
  showMessage('This device prepares audio more slowly than it plays. Pause for a moment to let it get ahead, or lower the tempo.', { info: true });
});
reader.addEventListener('error', ({ detail }) => {
  if (detail.fatal) showModelError(detail.error);
  else showMessage('A sentence couldn’t be read and was skipped.');
});

// Offers one-tap resume if the browser reloaded mid-reading.
async function checkResumeSession() {
  if (!sessionStore || ui.text.value.trim()) return;
  const saved = await sessionStore.load();
  if (!saved || ui.text.value.trim()) return;
  const title = saved.title ? `“${saved.title}”` : 'your last reading';
  const where = saved.total > 1 ? ` (sentence ${Math.min(saved.current + 1, saved.total)} of ${saved.total})` : '';
  showMessage(`Resume ${title}${where}?`, {
    info: true,
    action: 'Resume',
    onAction: () => {
      hideMessage();
      pendingSourceMeta = { title: saved.title || '', headings: saved.headings || [] };
      ui.text.value = saved.text;
      updateWordCount();
      if (showReading() && saved.current > 0) reader.jumpTo(saved.current);
    },
  });
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'button';
  dismiss.textContent = 'Dismiss';
  dismiss.addEventListener('click', () => {
    hideMessage();
    sessionStore.clear();
  });
  ui.message.append(' ', dismiss);
}

const savedVoice = settings.get('voice', DEFAULT_VOICE);
ui.voice.value = ALL_VOICES.includes(savedVoice) ? savedVoice : DEFAULT_VOICE;
applyStudioOnly(); // before the voice is set, so "Studio only" fetches nothing for the device's voice
reader.setVoice(ui.voice.value);
configureStudio(true); // the page opened: warm the studio up if it is on and has a link
setTempo(settings.get('tempo', 1));
updateWordCount();
updateState();
checkModel();
checkResumeSession();
