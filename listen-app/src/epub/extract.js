// EPUB 2 & EPUB 3 -> listening text, running entirely on this device.
// Based on research/pdf-pipeline/lib/formats.js, hardened for real-world books:
//   - skips images, fonts, CSS and media during unzip (huge memory/CPU win on illustrated books);
//   - detects DRM while allowing standard EPUB font obfuscation;
//   - falls back from strict XHTML to HTML parsing when a publisher ships broken XML;
//   - strips footnotes/endnotes, page-break markers, nav/TOC documents and script/style tags;
//   - reuses Hearshot's document listening layer (pdf/listen.js + pdf/handoff.js) so text-box
//     clean-up and voice spokenForms never clash or double-expand abbreviations.
//
// Pure ES module (takes optional DOMParser for Node tests with linkedom). Never throws.
import { unzip, strFromU8 } from 'fflate';
import { DEFAULT_SETTINGS, listeningText } from '../pdf/listen.js';
import { repairForApp } from '../pdf/handoff.js';
import { REFUSALS } from './messages.js';

export const WPM = 165; // matches src/link/extract.js
const VOICE_LANGUAGES = new Set(['en', 'de', 'es']);
const LANGUAGE_NAMES = {
  en: 'English', de: 'German', es: 'Spanish', fr: 'French', it: 'Italian',
  nl: 'Dutch', pt: 'Portuguese', pl: 'Polish', ru: 'Russian', zh: 'Chinese',
  ja: 'Japanese', ko: 'Korean', ar: 'Arabic', hi: 'Hindi', tr: 'Turkish',
  sv: 'Swedish', da: 'Danish', no: 'Norwegian', fi: 'Finnish', cs: 'Czech',
};

// Only text/structure entries are decompressed; images, fonts, audio and video stay untouched.
const TEXT_ENTRY = /(?:^mimetype$|^meta-inf\/[^/]+\.xml$|\.(?:opf|ncx|xhtml|html|htm|xml)$)/i;
const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;

// Standard EPUB font-obfuscation algorithms (NOT DRM: the book text itself is unencrypted).
const FONT_OBFUSCATION = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#rc',
]);

const BLOCK_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'FIGCAPTION', 'CAPTION',
  'TABLE', 'PRE', 'DT', 'DD', 'ASIDE', 'NAV', 'HEADER', 'FOOTER', 'MATH', 'DIV', 'SECTION',
  'ARTICLE', 'UL', 'OL', 'FIGURE', 'IMG', 'HR', 'BODY', 'MAIN', 'DL',
]);

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'SVG', 'AUDIO', 'VIDEO', 'IFRAME', 'CANVAS', 'OBJECT', 'EMBED']);

const countWords = (t) => (String(t).match(/\p{L}[\p{L}\p{N}'’-]*|\p{N}+/gu) || []).length;

function localNameOf(el) {
  return (el.localName || el.tagName || '').toLowerCase().replace(/^[^:]+:/, '');
}

function walkElements(root, visit) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.nodeType === 1 && visit(node) === true) return;
    const kids = node.childNodes;
    if (kids) {
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
}

function findAll(root, name) {
  const out = [];
  walkElements(root, (el) => {
    if (localNameOf(el) === name) out.push(el);
  });
  return out;
}

function findFirst(root, name) {
  let found = null;
  walkElements(root, (el) => {
    if (localNameOf(el) === name) {
      found = el;
      return true;
    }
  });
  return found;
}

function attr(el, name) {
  return el.getAttribute?.(name) ?? '';
}

function epubType(el) {
  const raw =
    el.getAttribute?.('epub:type') ||
    el.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type') ||
    el.getAttribute?.('role') ||
    '';
  return raw.toLowerCase();
}

const isPageBreak = (el) => /\b(pagebreak|doc-pagebreak)\b/.test(epubType(el));
const isNote = (el) =>
  /\b(footnote|endnote|rearnote|doc-footnote|doc-endnote)\b/.test(epubType(el)) ||
  /(^|\s)(footnotes?|endnotes?)(\s|$)/i.test(attr(el, 'class')) ||
  /^(footnote|fn|endnote)[-_]?\d+/i.test(attr(el, 'id'));
const FOOTNOTE_HREF = /#(?:fn|footnote|note|endnote|ftn|ref)[-_]?\d+$/i;
const FOOTNOTE_MARKER_TEXT = /^[\[(]?(?:\d+|[ivx]+|[*†‡§¶]+)[\])]?$/i;
const isNoteLink = (el) =>
  localNameOf(el) === 'a' &&
  FOOTNOTE_HREF.test(attr(el, 'href')) &&
  FOOTNOTE_MARKER_TEXT.test((el.textContent || '').trim());
const isNoteRef = (el) => {
  if (/\b(noteref|doc-noteref)\b/.test(epubType(el))) return true;
  if (isNoteLink(el)) return true;
  if (localNameOf(el) === 'sup') {
    const link = findFirst(el, 'a');
    if (link && (attr(link, 'href').includes('#') || FOOTNOTE_MARKER_TEXT.test((el.textContent || '').trim()))) return true;
  }
  return false;
};
const isFrontMatterSkip = (el) => /\b(toc|landmarks|page-list|doc-toc|doc-pagelist)\b/.test(epubType(el));

function textOf(el) {
  let t = '';
  const walk = (n) => {
    if (n.nodeType === 3) {
      t += n.nodeValue;
      return;
    }
    if (n.nodeType !== 1) return;
    const tag = localNameOf(n).toUpperCase();
    if (SKIP_TAGS.has(tag) || tag === 'IMG' || isNoteRef(n) || isPageBreak(n)) return;
    if (tag === 'BR') {
      t += ' ';
      return;
    }
    for (const c of n.childNodes) walk(c);
    if (BLOCK_TAGS.has(tag)) t += ' ';
  };
  walk(el);
  return t.replace(/[\u00a0\u200b\u2060\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Walks an EPUB chapter's DOM into Hearshot's typed block model. */
export function htmlToBlocks(root, { chapter = 1 } = {}) {
  const blocks = [];
  let n = 0;
  const push = (type, el, extra = {}) => {
    const text = textOf(el);
    if (text) {
      blocks.push({
        page: chapter,
        blockId: `e${chapter}-b${n++}`,
        type,
        text,
        bbox: null,
        confidence: 0.95,
        reason: 'epub-' + localNameOf(el),
        source: 'struct',
        ...extra,
      });
    }
  };
  const visitChildren = (el, ctx) => {
    for (const c of el.children) visit(c, ctx);
  };
  const visit = (el, ctx = {}) => {
    if (el.nodeType !== 1) return;
    const tag = localNameOf(el).toUpperCase();
    if (SKIP_TAGS.has(tag) || isPageBreak(el)) return;
    if (isFrontMatterSkip(el)) return;
    if (isNote(el)) {
      if (['OL', 'UL', 'SECTION', 'DIV', 'ASIDE'].includes(tag) && el.querySelector?.('li, p')) {
        for (const c of el.querySelectorAll('li, p')) push('footnote', c);
      } else {
        push('footnote', el);
      }
      return;
    }
    if (tag === 'NAV') {
      const isToc = /toc/.test(epubType(el)) || Boolean(el.querySelector?.('ol a, ul a'));
      for (const c of el.querySelectorAll('li, h1, h2, p')) {
        if (!c.querySelector?.('li')) push(isToc ? 'toc' : 'other', c);
      }
      return;
    }
    if (tag === 'HEADER' || tag === 'FOOTER') {
      if (ctx.root) {
        visitChildren(el, ctx);
        return;
      }
      push('other', el);
      return;
    }
    if (/^H[1-6]$/.test(tag)) {
      push('heading', el, { level: +tag[1] });
      return;
    }
    if (tag === 'P' || tag === 'DT' || tag === 'DD') {
      push('paragraph', el);
      return;
    }
    if (tag === 'LI') {
      if (el.querySelector?.('p, ul, ol')) {
        visitChildren(el, ctx);
        return;
      }
      push('list-item', el);
      return;
    }
    if (tag === 'FIGCAPTION' || tag === 'CAPTION') {
      push('caption', el);
      return;
    }
    if (tag === 'TABLE') {
      push('table', el);
      return;
    }
    if (tag === 'PRE') {
      push('other', el, { reason: 'epub-pre' });
      return;
    }
    if (tag === 'MATH') {
      push('equation', el);
      return;
    }
    if (tag === 'ASIDE') {
      push('other', el, { reason: 'epub-aside' });
      return;
    }
    if (tag === 'BLOCKQUOTE') {
      if (el.querySelector?.('p')) visitChildren(el, { ...ctx, inQuote: true });
      else push('paragraph', el);
      return;
    }
    const directText = [...el.childNodes].some((c) => c.nodeType === 3 && c.nodeValue.trim());
    const onlyInline = [...el.children].every((c) => !BLOCK_TAGS.has(localNameOf(c).toUpperCase()));
    if ((directText || onlyInline) && !['BODY', 'MAIN', 'ARTICLE', 'SECTION', 'HTML'].includes(tag)) {
      push('paragraph', el);
      return;
    }
    visitChildren(el, ctx);
  };
  const body = root.body || findFirst(root, 'body') || root.documentElement || root;
  visit(body, { root: true });
  return blocks;
}

function parseXml(Parser, text) {
  const doc = new Parser().parseFromString(text, 'application/xml');
  if (findFirst(doc, 'parsererror')) return new Parser().parseFromString(text, 'text/html');
  return doc;
}

const VOID_HTML = new Set(['br', 'hr', 'img', 'meta', 'link', 'input', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr']);

function brokenXml(doc) {
  let bad = false;
  walkElements(doc, (el) => {
    const name = localNameOf(el);
    if (name === 'parsererror' || (VOID_HTML.has(name) && el.childNodes?.length > 0)) {
      bad = true;
      return true;
    }
  });
  return bad;
}

function parseChapter(Parser, text, mediaType) {
  if (mediaType === 'application/xhtml+xml') {
    const doc = new Parser().parseFromString(text, 'application/xhtml+xml');
    if (!brokenXml(doc)) return doc;
  }
  return new Parser().parseFromString(text, 'text/html');
}

/** Resolves a relative href inside the ZIP against the OPF's directory. */
export function resolveZipPath(baseDir, href) {
  const clean = String(href ?? '').split('#')[0].split('?')[0];
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    /* keep raw when malformed percent-encoding */
  }
  const combined = decoded.startsWith('/') ? decoded.slice(1) : baseDir + decoded;
  const parts = [];
  for (const seg of combined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

/** Looks up a ZIP entry by exact path first, then case-insensitively. */
function getEntry(files, path) {
  if (files[path]) return files[path];
  const lower = path.toLowerCase();
  for (const key of Object.keys(files)) {
    if (key.toLowerCase() === lower) return files[key];
  }
  return null;
}

/** True when META-INF/encryption.xml encrypts book content (ignores standard font obfuscation). */
export function hasDrm(encryptionXml, Parser) {
  if (!encryptionXml) return false;
  const doc = parseXml(Parser, encryptionXml);
  const items = findAll(doc, 'encrypteddata');
  if (!items.length) return false;
  for (const item of items) {
    const method = findFirst(item, 'encryptionmethod');
    const algo = attr(method || {}, 'Algorithm').trim().toLowerCase();
    if (!FONT_OBFUSCATION.has(algo)) return true;
  }
  return false;
}

const headingSentence = (text) => (/[.!?…]["'”’)\]]*$/.test(text) ? text : text.replace(/\s*[:;,–—-]+$/, '') + '.');

const NON_CHAPTER_TYPE = /\b(?:cover|titlepage|halftitlepage|copyright-page|imprint|colophon|toc|landmarks|loi|lot)\b/;
const NON_CHAPTER_TITLE = /^(?:cover(?:\s+page|\s+image)?|title\s*page|half[\s-]*title|copyright(?:\s+page)?|table\s+of\s+contents|contents|toc|colophon|imprint|front\s*matter|back\s*matter|list\s+of\s+(?:illustrations|figures|tables))$/i;
const MIN_TOC_CHAPTER_WORDS = 15;

function nonWsLength(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 32) n++;
  return n;
}

function isNonChapterDoc(doc) {
  const body = doc.body || findFirst(doc, 'body') || doc.documentElement;
  if (!body) return false;
  if (NON_CHAPTER_TYPE.test(epubType(body))) return true;
  if (body.children?.length === 1 && NON_CHAPTER_TYPE.test(epubType(body.children[0]))) return true;
  return false;
}

/**
 * Maps each spine XHTML path (lowercase) to its first table-of-contents label,
 * reading EPUB 3 `nav` documents or EPUB 2 `toc.ncx` files. Helps books that
 * style chapter titles with `<p class="...">` instead of `<h1>`–`<h6>`.
 */
function extractTocByPath(files, manifest, baseDir, Parser) {
  const byPath = new Map();
  const dirOf = (p) => (p.includes('/') ? p.replace(/[^/]+$/, '') : '');
  const add = (dir, href, rawLabel) => {
    const label = String(rawLabel ?? '').replace(/\s+/g, ' ').trim();
    if (!href || !label) return;
    const key = resolveZipPath(dir, href).toLowerCase();
    if (key && !byPath.has(key)) byPath.set(key, label);
  };

  for (const item of manifest.values()) {
    if (!item.props.includes('nav')) continue;
    const navPath = resolveZipPath(baseDir, item.href);
    const bytes = getEntry(files, navPath);
    if (!bytes) continue;
    const doc = parseChapter(Parser, strFromU8(bytes), item.type);
    const navs = findAll(doc, 'nav');
    const tocNav = navs.find((n) => /\btoc\b/.test(epubType(n))) || navs[0];
    if (!tocNav) continue;
    const navDir = dirOf(navPath);
    for (const a of findAll(tocNav, 'a')) add(navDir, attr(a, 'href'), a.textContent);
    if (byPath.size) return byPath;
  }

  for (const item of manifest.values()) {
    if (!item.type.includes('ncx') && !/\.ncx$/i.test(item.href)) continue;
    const ncxPath = resolveZipPath(baseDir, item.href);
    const bytes = getEntry(files, ncxPath);
    if (!bytes) continue;
    const doc = parseXml(Parser, strFromU8(bytes));
    const ncxDir = dirOf(ncxPath);
    for (const point of findAll(doc, 'navpoint')) {
      const label = findFirst(point, 'navlabel');
      const text = (findFirst(label || point, 'text')?.textContent ?? '').trim();
      const content = findFirst(point, 'content');
      add(ncxDir, attr(content || {}, 'src'), text);
    }
    if (byPath.size) return byPath;
  }

  return byPath;
}

const yieldTick = () => new Promise((resolve) => setTimeout(resolve, 0));

function unzipAsync(u8, { filter, isCancelled }) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const stop = unzip(u8, { filter }, (err, data) => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      if (err) reject(err);
      else resolve(data);
    });
    if (isCancelled) {
      timer = setInterval(() => {
        if (!done && isCancelled()) {
          done = true;
          clearInterval(timer);
          try {
            stop?.();
          } catch {
            /* ignore */
          }
          resolve(null);
        }
      }, 50);
      timer.unref?.();
    }
  });
}

/**
 * Extracts listening text from an EPUB (Uint8Array or ArrayBuffer).
 * Options:
 *   DOMParser    optional (tests pass linkedom's DOMParser)
 *   onOpen(n)    called once the spine chapter count is known
 *   onChapter(done, total) called after each chapter
 *   isCancelled() checked during unzip and between chapters so Cancel stops at once
 * Resolves to:
 *   { ok: true, text, title, author, language, chapters, words, minutes, warnings }
 * | { ok: false, kind, message }
 */
export async function extractEpub(
  bytes,
  {
    DOMParser: DP,
    onOpen = () => {},
    onChapter = () => {},
    isCancelled = () => false,
    maxEntryBytes = MAX_ENTRY_BYTES,
    maxTotalBytes = MAX_TOTAL_BYTES,
  } = {},
) {
  const Parser = DP ?? globalThis.DOMParser;
  if (!Parser) return { ok: false, kind: 'failed', message: REFUSALS.failed };
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

  let files;
  const skippedEntries = new Set();
  try {
    let totalBytes = 0;
    files = await unzipAsync(u8, {
      isCancelled,
      filter(file) {
        if (!TEXT_ENTRY.test(file.name)) return false;
        if (file.originalSize > maxEntryBytes || totalBytes + file.originalSize > maxTotalBytes) {
          skippedEntries.add(file.name.toLowerCase());
          return false;
        }
        totalBytes += file.originalSize;
        return true;
      },
    });
  } catch {
    return { ok: false, kind: 'unreadable', message: REFUSALS.unreadable };
  }
  if (!files || isCancelled()) return { ok: false, kind: 'cancelled', message: '' };

  const encBytes = getEntry(files, 'META-INF/encryption.xml');
  if (encBytes && hasDrm(strFromU8(encBytes), Parser)) {
    return { ok: false, kind: 'drm', message: REFUSALS.drm };
  }

  const containerBytes = getEntry(files, 'META-INF/container.xml');
  if (!containerBytes) return { ok: false, kind: 'unreadable', message: REFUSALS.unreadable };
  const containerDoc = parseXml(Parser, strFromU8(containerBytes));
  const rootfile = findFirst(containerDoc, 'rootfile');
  const opfPath = resolveZipPath('', attr(rootfile || {}, 'full-path'));
  const opfBytes = opfPath ? getEntry(files, opfPath) : null;
  if (!opfBytes) return { ok: false, kind: 'unreadable', message: REFUSALS.unreadable };

  const baseDir = opfPath.includes('/') ? opfPath.replace(/[^/]+$/, '') : '';
  const opfDoc = parseXml(Parser, strFromU8(opfBytes));

  const title = (findFirst(opfDoc, 'title')?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const author = (findFirst(opfDoc, 'creator')?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const rawLang = (findFirst(opfDoc, 'language')?.textContent ?? '').trim().toLowerCase();
  const language = rawLang.split(/[-_]/)[0] || '';

  const manifest = new Map();
  for (const item of findAll(opfDoc, 'item')) {
    const id = attr(item, 'id');
    if (id) {
      manifest.set(id, {
        href: attr(item, 'href'),
        type: attr(item, 'media-type').toLowerCase(),
        props: attr(item, 'properties').toLowerCase().split(/\s+/).filter(Boolean),
      });
    }
  }

  const spine = [];
  for (const ref of findAll(opfDoc, 'itemref')) {
    if (attr(ref, 'linear').toLowerCase() === 'no') continue;
    const item = manifest.get(attr(ref, 'idref'));
    if (!item) continue;
    if (item.props.includes('nav')) continue; // skip EPUB 3 navigation document
    if (item.type && !item.type.includes('html') && !item.type.includes('xml')) continue;
    if (/\.ncx$/i.test(item.href)) continue;
    spine.push(item);
  }
  if (!spine.length) return { ok: false, kind: 'empty', message: REFUSALS.empty };

  onOpen(spine.length);

  const tocByPath = extractTocByPath(files, manifest, baseDir, Parser);
  const chapterTexts = [];
  const chapters = [];
  let skippedChapters = 0;
  for (let i = 0; i < spine.length; i++) {
    if (isCancelled()) return { ok: false, kind: 'cancelled', message: '' };
    const item = spine[i];
    const path = resolveZipPath(baseDir, item.href);
    const entry = getEntry(files, path);
    if (entry) {
      const doc = parseChapter(Parser, strFromU8(entry), item.type);
      const blocks = htmlToBlocks(doc, { chapter: i + 1 });
      const text = repairForApp(listeningText(blocks, DEFAULT_SETTINGS)).trim();
      if (text) {
        const words = countWords(text);
        const nonChapter = isNonChapterDoc(doc);
        const rawHeading = blocks.find((b) => b.type === 'heading')?.text || '';
        let heading = '';
        if (rawHeading && !nonChapter && !NON_CHAPTER_TITLE.test(rawHeading)) {
          heading = rawHeading;
        } else if (!rawHeading && !nonChapter) {
          const tocTitle = tocByPath.get(path.toLowerCase()) || '';
          if (tocTitle && !NON_CHAPTER_TITLE.test(tocTitle) && (words >= MIN_TOC_CHAPTER_WORDS || text.toLowerCase().includes(tocTitle.toLowerCase()))) {
            heading = tocTitle;
          }
        }
        chapters.push({ index: chapters.length + 1, title: heading, words });
        chapterTexts.push(text);
      }
    } else if (skippedEntries.has(path.toLowerCase())) {
      skippedChapters++;
    }
    onChapter(i + 1, spine.length);
    // Yield periodically so big books never freeze the browser UI.
    if ((i + 1) % 4 === 0 && i + 1 < spine.length) await yieldTick();
  }

  if (isCancelled()) return { ok: false, kind: 'cancelled', message: '' };
  if (!chapterTexts.length) {
    if (skippedChapters > 0) return { ok: false, kind: 'unreadable', message: 'This EPUB is too large to open in this browser.' };
    return { ok: false, kind: 'empty', message: REFUSALS.empty };
  }

  // Prepend book title & author when not already spoken by the opening lines.
  const opening = chapterTexts[0].slice(0, 200).toLowerCase();
  const head = [];
  if (title && !opening.includes(title.toLowerCase())) head.push(headingSentence(title));
  if (author && !opening.includes(author.toLowerCase())) head.push(`By ${author.replace(/\.$/, '')}.`);

  const text = [...head, ...chapterTexts].join('\n\n');
  // Record each chapter's normalized position (0..1) over non-whitespace chars
  // (matching ux.js detectChapters' exact unit so whitespace-heavy front matter
  // never skews chapter jump targets).
  const headNonWs = head.reduce((sum, s) => sum + nonWsLength(s), 0);
  const chapterNonWs = chapterTexts.map(nonWsLength);
  const totalNonWs = headNonWs + chapterNonWs.reduce((a, b) => a + b, 0);
  let accNonWs = headNonWs;
  for (let k = 0; k < chapters.length; k++) {
    chapters[k].ratio = totalNonWs ? accNonWs / totalNonWs : 0;
    accNonWs += chapterNonWs[k];
  }
  const words = countWords(text);
  const minutes = Math.max(1, Math.round(words / WPM));

  const warnings = [];
  if (skippedChapters > 0) {
    warnings.push(
      skippedChapters === 1
        ? '1 chapter of this EPUB was too large to read and was skipped.'
        : `${skippedChapters} chapters of this EPUB were too large to read and were skipped.`,
    );
  }
  if (language && !VOICE_LANGUAGES.has(language)) {
    const name = LANGUAGE_NAMES[language] || language.toUpperCase();
    warnings.push(`This book seems to be in ${name}. Hearshot’s voices speak English, German and Spanish, so they will mispronounce it.`);
  }

  return { ok: true, text, title, author, language, chapters, words, minutes, warnings };
}
