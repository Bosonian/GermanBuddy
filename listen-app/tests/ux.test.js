// Tests for UI/UX helpers (src/ui/ux.js) and session store fallback (src/ui/session.js):
// - O(1) remaining time estimation & formatting
// - Scrub bar ratio -> sentence index mapping
// - Chapter/heading detection (structured EPUB/PDF/link headings + plain-text fallback)
// - Sleep timer (timed countdowns and end-of-paragraph)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCharSuffix,
  estimateRemainingSeconds,
  formatTimeLeft,
  sentenceIndexFromRatio,
  detectChapters,
  currentChapterIndex,
  createSleepTimer,
} from '../src/ui/ux.js';
import { createSessionStore } from '../src/ui/session.js';
import { splitText } from '../src/text/splitter.js';

test('remaining time: O(1) suffix sums scale cleanly with position and tempo', () => {
  const sentences = [
    { text: 'a'.repeat(100), para: 0 },
    { text: 'b'.repeat(200), para: 0 },
    { text: 'c'.repeat(300), para: 1 },
  ];
  const suffix = buildCharSuffix(sentences);
  assert.deepEqual([...suffix], [600, 500, 300, 0]);
  assert.equal(estimateRemainingSeconds(suffix, 0, 1, 0.1), 60);
  assert.equal(estimateRemainingSeconds(suffix, 0, 2, 0.1), 30);
  assert.equal(estimateRemainingSeconds(suffix, 2, 1, 0.1), 30);
  assert.equal(estimateRemainingSeconds(suffix, 99, 1, 0.1), 0);
});

test('formatTimeLeft produces compact human labels', () => {
  assert.equal(formatTimeLeft(0), '');
  assert.equal(formatTimeLeft(-5), '');
  assert.equal(formatTimeLeft(20), '< 1 min left');
  assert.equal(formatTimeLeft(60), '~1 min left');
  assert.equal(formatTimeLeft(14 * 60), '~14 min left');
  assert.equal(formatTimeLeft(60 * 60), '~1h left');
  assert.equal(formatTimeLeft(85 * 60), '~1h 25m left');
});

test('sentenceIndexFromRatio maps scrub ratios cleanly to valid sentence bounds', () => {
  assert.equal(sentenceIndexFromRatio(0, 10), 0);
  assert.equal(sentenceIndexFromRatio(-0.5, 10), 0);
  assert.equal(sentenceIndexFromRatio(0.5, 10), 5);
  assert.equal(sentenceIndexFromRatio(1, 10), 9);
  assert.equal(sentenceIndexFromRatio(1.5, 10), 9);
  assert.equal(sentenceIndexFromRatio(0.5, 0), 0);
});

test('detectChapters matches structured headings from EPUB/PDF and finds active chapter', () => {
  const sentences = splitText('Book Title.\n\nBy Author.\n\nDawn.\n\nFirst sentence. Second sentence.\n\nDusk.\n\nThird sentence.');
  const chapters = detectChapters(sentences, ['Dawn', 'Dusk']);
  assert.equal(chapters.length, 2);
  assert.equal(chapters[0].title, 'Dawn');
  assert.equal(chapters[1].title, 'Dusk');
  assert.equal(sentences[chapters[0].index].text, 'Dawn.');
  assert.equal(sentences[chapters[1].index].text, 'Dusk.');

  assert.equal(currentChapterIndex(chapters, 0), -1);
  assert.equal(currentChapterIndex(chapters, chapters[0].index), 0);
  assert.equal(currentChapterIndex(chapters, chapters[0].index + 1), 0);
  assert.equal(currentChapterIndex(chapters, chapters[1].index), 1);
  assert.equal(currentChapterIndex(chapters, chapters[1].index + 1), 1);
});

test('detectChapters falls back to chapter headings on plain pasted text without false positives', () => {
  const plain = splitText('Chapter 1: Arrival.\n\nThe train stopped at noon. Rain fell.\n\nChapter 2: Departure.\n\nThey left at dawn.');
  const chapters = detectChapters(plain);
  assert.deepEqual(
    chapters.map((c) => c.title),
    ['Chapter 1: Arrival', 'Chapter 2: Departure'],
  );

  // Ordinary multi-sentence prose with no headings should not create chapters.
  const prose = splitText('Just a normal note. Nothing fancy here.\n\nAnother ordinary paragraph. Still no headings.');
  assert.deepEqual(detectChapters(prose), []);
});

test('sleep timer: timed countdown and end-of-paragraph trigger cleanly', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let clock = 1_000_000;
  const ticks = [];
  let expired = 0;
  const timer = createSleepTimer({
    now: () => clock,
    onTick: (lbl) => ticks.push(lbl),
    onExpire: () => expired++,
  });

  // Timed 15 min countdown
  timer.set('15');
  assert.equal(timer.mode, '15');
  assert.equal(timer.label(), '15m');
  clock += 14 * 60_000 + 30_000;
  t.mock.timers.tick(15_000);
  assert.equal(timer.label(), '<1m');
  clock += 45_000;
  t.mock.timers.tick(15_000);
  assert.equal(expired, 1);
  assert.equal(timer.mode, 'off');

  // End-of-paragraph mode
  timer.set('paragraph');
  assert.equal(timer.label(), 'End of para');
  timer.onParagraphChange();
  assert.equal(expired, 2);
  assert.equal(timer.mode, 'off');

  // Calling again while off does nothing
  timer.onParagraphChange();
  assert.equal(expired, 2);
});

test('createSessionStore returns null gracefully when indexedDB is absent', () => {
  assert.equal(createSessionStore({ idb: undefined }), null);
});
