// "Open EPUB": reads an EPUB book on this device and puts its text into the
// text box. The file never leaves this device.
//
// The page loads this file (and fflate, ~8 KB gzipped) only when someone opens
// or drops an EPUB, so a normal visit downloads none of it.
import { extractEpub } from './extract.js';
import { looksLikeEpub, sizeWarning, REFUSALS, progressText, resultMessage } from './messages.js';

const PROGRESS_EVERY_MS = 200;

let current = null; // the reading in progress, or the question waiting for an answer

function cancelEpub() {
  if (!current) return false;
  current.cancelled = true;
  current = null;
  return true;
}

/** The Cancel button next to "Reading EPUB: chapter N of M". */
export function stopEpub(deps) {
  cancelEpub();
  hideStatus(deps);
  deps.showMessage('Stopped reading the EPUB. The text box was not changed.', { info: true });
}

/** Another source (a PDF or a link) is starting: stop the EPUB quietly. */
export function stopEpubQuietly(deps) {
  if (cancelEpub()) hideStatus(deps);
}

/**
 * Reads `file` and puts its text into the text box.
 * deps: same interface as src/pdf/open-pdf.js.
 */
export async function openEpub(file, deps) {
  cancelEpub();
  const run = (current = { cancelled: false });
  try {
    await read(file, deps, run);
  } catch (error) {
    console.warn('EPUB could not be opened:', error);
    if (current !== run) return;
    cancelEpub();
    hideStatus(deps);
    deps.showMessage(REFUSALS.failed);
  }
}

async function read(file, deps, run) {
  const { showMessage, hideMessage } = deps;
  const stillCurrent = () => current === run && !run.cancelled;
  hideMessage();

  const head = new Uint8Array(await file.slice(0, 128).arrayBuffer());
  if (!stillCurrent()) return;
  if (!looksLikeEpub(head, file.name)) {
    current = null;
    showMessage(REFUSALS['not-epub']);
    return;
  }
  const warning = sizeWarning(file.size);
  if (warning) showMessage(warning, { info: true });

  showStatus(deps, progressText(0, 0));
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!stillCurrent()) return;

  let shownAt = 0;
  const result = await extractEpub(bytes, {
    onOpen: (total) => {
      if (stillCurrent()) deps.statusText.textContent = progressText(0, total);
    },
    onChapter: (done, total) => {
      if (!stillCurrent()) return;
      const now = performance.now();
      if (now - shownAt >= PROGRESS_EVERY_MS) {
        shownAt = now;
        deps.statusText.textContent = progressText(done, total);
      }
    },
    isCancelled: () => !stillCurrent(),
  });
  if (!stillCurrent()) return;
  hideStatus(deps);

  if (!result.ok) {
    current = null;
    if (result.message) showMessage(result.message);
    return;
  }
  const label = result.title ? `“${result.title}”` : file.name ? `“${file.name}”` : 'the EPUB';
  const fallbackTitle = result.title || (file.name ? file.name.replace(/\.epub$/i, '') : '');
  if (deps.hasText()) {
    deps.askToReplace(`the text of ${label}`, {
      onReplace: () => place(result, fallbackTitle, deps, run),
      onKeep: () => {
        if (current === run) current = null;
      },
    });
  } else {
    place(result, fallbackTitle, deps, run);
  }
}

function place(result, title, deps, run) {
  if (current !== run) return;
  current = null;
  const headings = result.chapters
    .filter((c) => c.title)
    .map((c) => (typeof c.ratio === 'number' ? { title: c.title, ratio: c.ratio } : c.title));
  deps.putText(result.text, { title, headings });
  deps.showMessage(
    resultMessage({
      title: result.title,
      author: result.author,
      chapters: result.chapters.length,
      words: result.words,
      minutes: result.minutes,
      warnings: result.warnings,
    }),
    { info: true },
  );
}

function showStatus(deps, text) {
  deps.status.hidden = false;
  deps.statusText.textContent = text;
}

function hideStatus(deps) {
  const hadFocus = deps.status.contains(document.activeElement);
  deps.status.hidden = true;
  deps.statusText.textContent = '';
  if (hadFocus) deps.focusAfter?.focus();
}
