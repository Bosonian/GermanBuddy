// What Hearshot says about an opened EPUB, in plain words. Pure code: used by
// the page (src/epub/open-epub.js), the extractor and tests.

// Above this file size a warning is shown, but the EPUB is still read.
// Images and fonts inside the EPUB are skipped without decompressing, though
// the whole file is still read into memory once.
export const LARGE_EPUB_BYTES = 50 * 1024 * 1024;

// Above this word count a note reminds the listener that very long books take
// a lot of memory in the browser (prepared audio is kept in memory for download).
export const LONG_BOOK_WORDS = 50_000;

const countLabel = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/**
 * Recognises an EPUB by its opening bytes (and, when needed, its name):
 * a ZIP header ("PK\x03\x04") with either the EPUB mimetype marker in the
 * opening bytes or an ".epub" file name.
 */
export function looksLikeEpub(bytes, name = '') {
  if (!bytes || bytes.length < 4) return false;
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05);
  if (!isZip) return false;
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 128)));
  if (head.includes('application/epub+zip')) return true;
  return /\.epub$/i.test(String(name ?? ''));
}

/** A warning for a large file, or '' (the EPUB is read either way). */
export function sizeWarning(byteLength) {
  if (byteLength <= LARGE_EPUB_BYTES) return '';
  const mb = Math.round(byteLength / (1024 * 1024));
  return `This EPUB is large (${mb} MB). On a phone, opening it may be slow, and the page may reload if the phone runs short of memory.`;
}

export const REFUSALS = {
  'not-epub': 'That file is not an EPUB book, so Hearshot cannot open it. For other documents, copy the text and paste it here.',
  drm: 'This EPUB is locked with copy protection (DRM), so Hearshot cannot open it.',
  unreadable: 'This EPUB could not be read. The file may be damaged or incomplete.',
  failed: 'Hearshot could not finish reading this EPUB. If it is very large, try a smaller one; if this device is offline, connect and try again.',
  empty: 'No readable text was found in this EPUB. The text box was not changed.',
};

/** "Reading EPUB: chapter 3 of 18" */
export function progressText(done, total) {
  return total ? `Reading EPUB: chapter ${Math.min(done + 1, total)} of ${total}` : 'Reading EPUB…';
}

/**
 * Summary line once an EPUB has been put into the text box.
 * e.g. '“Pride and Prejudice” by Jane Austen · 61 chapters · about 450 minutes of listening. Press Play to listen.'
 */
export function resultMessage({ title = '', author = '', chapters = 0, words = 0, minutes = 1, warnings = [] } = {}) {
  const lead = title ? (author ? `“${title}” by ${author}` : `“${title}”`) : author ? `By ${author}` : '';
  const parts = [
    lead,
    chapters > 1 ? countLabel(chapters, 'chapter', 'chapters') : '',
    `about ${countLabel(Math.max(1, minutes), 'minute', 'minutes')} of listening`,
  ].filter(Boolean);
  const allWarnings = [...warnings];
  if (words > LONG_BOOK_WORDS) {
    allWarnings.push('This is a very long book; on a phone, consider trimming to a chapter or two in the text box to save memory.');
  }
  const summary = parts.length ? `${parts.join(' · ')}. Press Play to listen.` : 'The text of the EPUB is in the box. Press Play to listen.';
  return [summary, ...allWarnings].join(' ');
}
