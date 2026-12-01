// Pure UI/UX helpers for Hearshot: remaining listening time, scrub bar math,
// chapter/heading navigation, and sleep timer (tested in tests/ux.test.js).

export const SECONDS_PER_CHAR = 0.065; // matches Reader's default estimate (~15.4 chars/s at 1x)
export const TEMPO_PRESETS = [1, 1.25, 1.5, 1.75, 2];

/**
 * Builds a cumulative character suffix sum so remaining time lookup is O(1)
 * on every sentence change, even for a 5,000-sentence EPUB.
 */
export function buildCharSuffix(sentences) {
  const n = sentences.length;
  const suffix = new Int32Array(n + 1);
  for (let i = n - 1; i >= 0; i--) {
    suffix[i] = suffix[i + 1] + (sentences[i]?.text?.length || 0);
  }
  return suffix;
}

/** Estimated listening seconds left from `index` to the end at `tempo`. */
export function estimateRemainingSeconds(suffix, index, tempo = 1, secondsPerChar = SECONDS_PER_CHAR) {
  if (!suffix || suffix.length <= 1) return 0;
  const i = Math.max(0, Math.min(index, suffix.length - 1));
  const rate = Math.max(0.25, Number(tempo) || 1);
  return (suffix[i] * secondsPerChar) / rate;
}

/** Compact, plain-English remaining time label, e.g. "~14 min left" or "~1h 20m left". */
export function formatTimeLeft(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 45) return '< 1 min left';
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `~${mins} min left`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `~${h}h ${m}m left` : `~${h}h left`;
}

/** Maps a 0..1 progress bar ratio to a sentence index 0..count-1. */
export function sentenceIndexFromRatio(ratio, count) {
  if (!count || count <= 0) return 0;
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
  return Math.min(count - 1, Math.floor(clamped * count));
}

const normHeading = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[.!?…:;,\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const displayHeading = (s) => {
  const clean = String(s ?? '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  return clean.length > 72 ? clean.slice(0, 71).trimEnd() + '…' : clean;
};

const CHAPTER_PATTERN = /^(?:chapter|part|book|section|prologue|epilogue|preface|foreword|introduction|conclusion|afterword|appendix|kapitel|teil)\b/i;
const NUMBERED_HEADING = /^(?:[IVXLCDM]{1,6}|\d{1,3})[.:)]\s+\p{Lu}/u;

function nonWsLength(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 32) n++;
  return n;
}

/**
 * Finds chapter/section start indices in `sentences`.
 * Uses structured `knownHeadings` (strings, or `{ title, ratio }` from EPUB
 * extraction) when available, falling back to conservative chapter-heading
 * detection for plain text. Returns [{ title, index }] in strictly increasing order.
 */
export function detectChapters(sentences, knownHeadings = []) {
  if (!sentences?.length) return [];
  const chapters = [];

  if (knownHeadings?.length) {
    // Precompute full text of each paragraph's opening (handles multi-sentence
    // headings like "Chapter II." + "PENDULUMS" split across two sentences),
    // plus cumulative non-whitespace lengths (same unit as EPUB chapter ratios).
    const paraNorm = new Map();
    const nonWsPrefix = new Int32Array(sentences.length + 1);
    for (let i = 0; i < sentences.length; i++) {
      nonWsPrefix[i + 1] = nonWsPrefix[i] + nonWsLength(sentences[i]?.text || '');
      if (i > 0 && sentences[i].para === sentences[i - 1].para) continue;
      let combined = sentences[i].text;
      let j = i + 1;
      while (j < sentences.length && sentences[j].para === sentences[i].para && combined.length < 140) {
        combined += ' ' + sentences[j].text;
        j++;
      }
      paraNorm.set(i, normHeading(combined));
    }
    const totalNonWs = nonWsPrefix[sentences.length] || 1;

    const indexAtRatio = (ratio) => {
      const targetChar = Math.max(0, Math.min(1, ratio)) * totalNonWs;
      let lo = 0;
      let hi = sentences.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (nonWsPrefix[mid] < targetChar) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };

    const matchesAt = (i, target) => {
      const sNorm = normHeading(sentences[i].text);
      if (sNorm === target) return true;
      const pNorm = paraNorm.get(i);
      if (pNorm === undefined) return false;
      if (pNorm === target) return true;
      return target.length >= 4 && (sNorm.startsWith(target) || pNorm.startsWith(target));
    };

    let cursor = 0;
    for (const entry of knownHeadings) {
      if (cursor >= sentences.length) break;
      const raw = typeof entry === 'string' ? entry : entry?.title;
      const ratio = typeof entry === 'object' && typeof entry?.ratio === 'number' ? entry.ratio : null;
      const target = normHeading(raw);
      if (!target) continue;
      let matched = -1;
      if (ratio !== null) {
        const approx = indexAtRatio(ratio);
        const window = Math.max(30, Math.round(sentences.length * 0.015));
        const lo = Math.max(cursor, approx - window);
        const hi = Math.min(sentences.length - 1, approx + window);
        let bestDist = Infinity;
        for (let i = lo; i <= hi; i++) {
          if (matchesAt(i, target)) {
            const dist = Math.abs(i - approx);
            if (dist < bestDist) {
              bestDist = dist;
              matched = i;
            }
          }
        }
        if (matched < 0) {
          // Heading text wasn't repeated literally near its known EPUB position:
          // snap directly to the paragraph start nearest `approx` (never before
          // `cursor`, and without scanning unboundedly through the rest of the book).
          let p = Math.max(cursor, approx);
          while (p > cursor && sentences[p].para === sentences[p - 1].para) p--;
          matched = p;
        }
      } else {
        for (let i = cursor; i < sentences.length; i++) {
          if (matchesAt(i, target)) {
            matched = i;
            break;
          }
        }
      }
      if (matched >= cursor) {
        if (!chapters.length || chapters.at(-1).index < matched) {
          chapters.push({ title: displayHeading(raw), index: matched });
        }
        cursor = matched + 1;
      }
    }
    if (chapters.length >= 2) return chapters;
    chapters.length = 0;
  }

  // Fallback for pasted/plain text: standalone 1-sentence paragraphs that clearly look like headings.
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    const paraStart = i === 0 || sentences[i - 1].para !== s.para;
    const paraEnd = i === sentences.length - 1 || sentences[i + 1].para !== s.para;
    if (!paraStart || !paraEnd) continue;
    const text = s.text.trim();
    if (!text || text.length > 90) continue;
    if (CHAPTER_PATTERN.test(text) || NUMBERED_HEADING.test(text)) {
      chapters.push({ title: displayHeading(text), index: i });
    }
  }
  return chapters;
}

/** Index into `chapters` for the chapter containing sentence `current` (or -1). */
export function currentChapterIndex(chapters, current) {
  if (!chapters?.length) return -1;
  let found = -1;
  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].index <= current) found = i;
    else break;
  }
  return found;
}

const SHORT_DOC_SENTENCES = 30;

/**
 * Formats the "prepared" and "download" status lines cleanly so large books,
 * uncached models, and Studio-only starts never look stuck at "Preparing file: 0%".
 */
export function formatPrepStatus({
  total,
  ready,
  complete,
  buffered,
  prepareAll,
  mixedSpeeds,
  skipped = 0,
  fileSpeed = '',
  studioOnly = false,
  studioState = 'off',
  engineReady = false,
  modelStarted = false,
}) {
  if (!total) return { preparedText: '', downloadText: '', canPrepareFull: false };

  const canPrepareFull = !complete && buffered && !prepareAll && !studioOnly && !mixedSpeeds;
  const readyStr = ready.toLocaleString('en-US');
  const totalStr = total.toLocaleString('en-US');

  let preparedText;
  if (complete) preparedText = 'All prepared';
  else if (studioOnly && studioState !== 'ready') {
    preparedText = studioState === 'error' || studioState === 'unset' ? 'Studio not available' : 'Waiting for studio…';
  } else if (!studioOnly && !engineReady && ready === 0) {
    preparedText = modelStarted ? 'Loading voice model…' : 'Voice model not downloaded yet';
  } else if (buffered && !prepareAll) {
    preparedText = `Buffered ahead (${readyStr} of ${totalStr})`;
  } else {
    preparedText = `Prepared ${readyStr} of ${totalStr}`;
  }

  let downloadText;
  if (complete && mixedSpeeds) downloadText = 'No file at this tempo with the studio voice';
  else if (complete && skipped) downloadText = `No file: the studio could not make ${skipped} sentence${skipped === 1 ? '' : 's'}`;
  else if (complete) downloadText = fileSpeed ? `File plays at about ${fileSpeed}× speed` : '';
  else if (studioOnly) {
    if (studioState === 'error' || studioState === 'unset') downloadText = 'Studio not available';
    else if (studioState !== 'ready' || ready === 0) downloadText = 'Waiting for the studio…';
    else downloadText = `Studio ready: ${readyStr} of ${totalStr}`;
  } else if (!engineReady) {
    if (ready > 0) downloadText = `Studio ready: ${readyStr} of ${totalStr}`;
    else downloadText = modelStarted ? 'Waiting for the voice model…' : 'Download the voice model or press Play to start';
  } else if (canPrepareFull) {
    downloadText = 'Buffering as you listen';
  } else if (!prepareAll && total >= SHORT_DOC_SENTENCES) {
    downloadText = ready > 0 ? `Buffering ahead (${readyStr} of ${totalStr})` : 'Buffering ahead…';
  } else {
    const pct = (ready / total) * 100;
    if (total >= 200) {
      const pctLabel = ready > 0 && pct < 1 ? (pct < 0.1 ? '<0.1' : pct.toFixed(1)) : String(Math.floor(pct));
      downloadText = `Preparing file: ${pctLabel}% (${readyStr} of ${totalStr})`;
    } else {
      downloadText = `Preparing file: ${Math.floor(pct)}%`;
    }
  }

  return { preparedText, downloadText, canPrepareFull };
}

/**
 * Sleep timer supporting timed countdowns ('15', '30', '45' minutes) and
 * 'paragraph' (stops at the next paragraph boundary).
 */
export function createSleepTimer({ onTick = () => {}, onExpire = () => {}, now = () => Date.now() } = {}) {
  let mode = 'off';
  let endAt = 0;
  let timer = null;

  function stopInterval() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function label() {
    if (mode === 'off') return '';
    if (mode === 'paragraph') return 'End of para';
    const leftMs = Math.max(0, endAt - now());
    if (leftMs < 60_000) return '<1m';
    return `${Math.ceil(leftMs / 60_000)}m`;
  }

  function clear() {
    stopInterval();
    mode = 'off';
    endAt = 0;
    onTick('');
  }

  function check() {
    if (mode === 'off' || mode === 'paragraph') return;
    if (now() >= endAt) {
      clear();
      onExpire();
    } else {
      onTick(label());
    }
  }

  return {
    get mode() {
      return mode;
    },
    label,
    clear,
    set(next) {
      stopInterval();
      if (!next || next === 'off') {
        clear();
        return;
      }
      mode = String(next);
      if (mode === 'paragraph') {
        endAt = 0;
        onTick(label());
        return;
      }
      const mins = Number(mode);
      if (!Number.isFinite(mins) || mins <= 0) {
        clear();
        return;
      }
      endAt = now() + mins * 60_000;
      onTick(label());
      timer = setInterval(check, 15_000);
    },
    onParagraphChange() {
      if (mode !== 'paragraph') return;
      clear();
      onExpire();
    },
  };
}
