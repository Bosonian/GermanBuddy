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
  formatPrepStatus,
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

test('detectChapters matches multi-sentence headings and skips printed TOC via ratio', () => {
  const toc = 'Contents.\n\nChapter I. DAWN.\n\nChapter II. PENDULUMS.';
  const ch1 = 'Chapter I. DAWN.\n\n' + 'Opening body sentence here. '.repeat(20);
  const ch2 = 'Chapter II. PENDULUMS.\n\n' + 'Second chapter body sentence here. '.repeat(20);
  const text = `${toc}\n\n${ch1}\n\n${ch2}`;
  const sentences = splitText(text);
  const ch1Ratio = text.indexOf(ch1) / text.length;
  const ch2Ratio = text.indexOf(ch2) / text.length;
  const chapters = detectChapters(sentences, [
    { title: 'Chapter I. DAWN', ratio: ch1Ratio },
    { title: 'Chapter II. PENDULUMS', ratio: ch2Ratio },
  ]);
  assert.equal(chapters.length, 2);
  // Must land in the real chapters, NOT inside the front-matter Contents block!
  assert.ok(chapters[0].index >= 3);
  assert.equal(sentences[chapters[0].index].text, 'Chapter I. DAWN.');
  assert.ok(chapters[1].index > chapters[0].index + 15);
  assert.equal(sentences[chapters[1].index].text, 'Chapter II.');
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

test('formatPrepStatus avoids misleading "Preparing file: 0%" across all states', () => {
  // Uncached voice model before user taps Download or Play
  const uncached = formatPrepStatus({
    total: 16909, ready: 0, complete: false, buffered: false, prepareAll: false,
    mixedSpeeds: false, engineReady: false, modelStarted: false,
  });
  assert.equal(uncached.preparedText, 'Voice model not downloaded yet');
  assert.equal(uncached.downloadText, 'Download the voice model or press Play to start');
  assert.equal(uncached.canPrepareFull, false);

  // Model downloading / starting
  const loading = formatPrepStatus({
    total: 16909, ready: 0, complete: false, buffered: false, prepareAll: false,
    mixedSpeeds: false, engineReady: false, modelStarted: true,
  });
  assert.equal(loading.preparedText, 'Loading voice model…');
  assert.equal(loading.downloadText, 'Waiting for the voice model…');

  // Actively filling look-ahead buffer on a huge book (11/16,909 would floor to 0%)
  const filling = formatPrepStatus({
    total: 16909, ready: 11, complete: false, buffered: false, prepareAll: false,
    mixedSpeeds: false, engineReady: true, modelStarted: true,
  });
  assert.match(filling.preparedText, /Prepared 11 of 16,909/);
  assert.match(filling.downloadText, /Buffering ahead \(11 of 16,909\)/);
  assert.doesNotMatch(filling.downloadText, /0%/);

  // Look-ahead buffer reached
  const buffered = formatPrepStatus({
    total: 16909, ready: 11, complete: false, buffered: true, prepareAll: false,
    mixedSpeeds: false, engineReady: true, modelStarted: true,
  });
  assert.equal(buffered.canPrepareFull, true);
  assert.equal(buffered.downloadText, 'Buffering as you listen');

  // Explicit full-file preparation on a huge book shows sub-1% + sentence count
  const fullBig = formatPrepStatus({
    total: 16909, ready: 18, complete: false, buffered: false, prepareAll: true,
    mixedSpeeds: false, engineReady: true, modelStarted: true,
  });
  assert.equal(fullBig.downloadText, 'Preparing file: 0.1% (18 of 16,909)');

  const fullTiny = formatPrepStatus({
    total: 16909, ready: 5, complete: false, buffered: false, prepareAll: true,
    mixedSpeeds: false, engineReady: true, modelStarted: true,
  });
  assert.equal(fullTiny.downloadText, 'Preparing file: <0.1% (5 of 16,909)');

  // Short text full-file preparation stays compact
  const fullShort = formatPrepStatus({
    total: 10, ready: 4, complete: false, buffered: false, prepareAll: true,
    mixedSpeeds: false, engineReady: true, modelStarted: true,
  });
  assert.equal(fullShort.downloadText, 'Preparing file: 40%');

  // Studio-only waiting & error states
  const studioWait = formatPrepStatus({
    total: 50, ready: 0, complete: false, buffered: false, prepareAll: false,
    mixedSpeeds: false, studioOnly: true, studioState: 'starting',
  });
  assert.equal(studioWait.preparedText, 'Waiting for studio…');
  assert.equal(studioWait.downloadText, 'Waiting for the studio…');

  const studioErr = formatPrepStatus({
    total: 50, ready: 0, complete: false, buffered: false, prepareAll: false,
    mixedSpeeds: false, studioOnly: true, studioState: 'error',
  });
  assert.equal(studioErr.preparedText, 'Studio not available');
  assert.equal(studioErr.downloadText, 'Studio not available');
});
