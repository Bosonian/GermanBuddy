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

/**
 * Finds chapter/section start indices in `sentences`.
 * Uses structured `knownHeadings` (from EPUB/PDF/article extraction) when
 * available, falling back to conservative chapter-heading detection for plain text.
 * Returns [{ title, index }].
 */
export function detectChapters(sentences, knownHeadings = []) {
  if (!sentences?.length) return [];
  const chapters = [];

  if (knownHeadings?.length) {
    let cursor = 0;
    for (const raw of knownHeadings) {
      const target = normHeading(raw);
      if (!target) continue;
      for (let i = cursor; i < sentences.length; i++) {
        const sNorm = normHeading(sentences[i].text);
        const paraStart = i === 0 || sentences[i].para !== sentences[i - 1].para;
        if (sNorm === target || (paraStart && target.length >= 4 && sNorm.startsWith(target))) {
          if (!chapters.length || chapters.at(-1).index !== i) {
            chapters.push({ title: displayHeading(raw), index: i });
          }
          cursor = i + 1;
          break;
        }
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
