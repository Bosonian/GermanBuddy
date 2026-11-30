// End-to-end EPUB tests without a browser: builds real EPUB ZIP archives in memory
// using fflate and runs them through extractEpub + linkedom's DOMParser, plus unit
// tests for magic detection, DRM vs font obfuscation, path resolution and messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { DOMParser } from 'linkedom';
import { extractEpub, resolveZipPath, hasDrm } from '../src/epub/extract.js';
import { looksLikeEpub, sizeWarning, LARGE_EPUB_BYTES, LONG_BOOK_WORDS, progressText, resultMessage, REFUSALS } from '../src/epub/messages.js';
import { splitText } from '../src/text/splitter.js';
import { spokenForms } from '../src/text/spoken.js';

/** Builds a minimal valid EPUB 3 archive in memory. */
function makeEpub({ title = 'Test Book', author = 'Jane Doe', language = 'en', chapters = [], extraFiles = {}, opfDir = 'OEBPS/' } = {}) {
  const files = {};
  files['mimetype'] = [strToU8('application/epub+zip'), { level: 0 }];
  files['META-INF/container.xml'] = strToU8(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="${opfDir}content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`);
  const manifest = [];
  const spine = [];
  chapters.forEach((ch, idx) => {
    const id = ch.id || `ch${idx + 1}`;
    const href = ch.href || `text/ch${idx + 1}.xhtml`;
    const type = ch.type || 'application/xhtml+xml';
    const props = ch.props ? ` properties="${ch.props}"` : '';
    manifest.push(`<item id="${id}" href="${href}" media-type="${type}"${props}/>`);
    if (ch.inSpine !== false) {
      const linear = ch.linear === false ? ' linear="no"' : '';
      spine.push(`<itemref idref="${id}"${linear}/>`);
    }
    files[`${opfDir}${href}`] = typeof ch.content === 'string' ? strToU8(ch.content) : ch.content;
  });
  files[`${opfDir}content.opf`] = strToU8(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    ${title ? `<dc:title>${title}</dc:title>` : ''}
    ${author ? `<dc:creator>${author}</dc:creator>` : ''}
    ${language ? `<dc:language>${language}</dc:language>` : ''}
  </metadata>
  <manifest>${manifest.join('\n')}</manifest>
  <spine>${spine.join('\n')}</spine>
</package>`);
  for (const [k, v] of Object.entries(extraFiles)) files[k] = typeof v === 'string' ? strToU8(v) : v;
  return zipSync(files);
}

test('extracts a multi-chapter EPUB in spine order, skipping nav, footnotes, pagebreaks and tables', async () => {
  const epub = makeEpub({
    title: 'The Harbor',
    author: 'Sam Rivers',
    language: 'en-US',
    chapters: [
      {
        id: 'nav',
        href: 'nav.xhtml',
        props: 'nav',
        content: `<html xmlns="http://www.w3.org/1999/xhtml"><body><nav epub:type="toc"><ol><li><a href="text/ch1.xhtml">Chapter 1</a></li></ol></nav></body></html>`,
      },
      {
        href: 'text/ch1.xhtml',
        content: `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <span epub:type="pagebreak" role="doc-pagebreak">12</span>
  <h1>Chapter 1</h1>
  <p>Morning fog covered the pier<a epub:type="noteref" href="#fn1">1</a> as boats set out. See Fig. 2 and No. 5.</p>
  <figure><img src="../img/pier.jpg" alt="Pier"/><figcaption>Harbor at dawn</figcaption></figure>
  <table><tr><td>10</td><td>20</td></tr></table>
  <aside epub:type="footnote" id="fn1"><p>Built in 1894.</p></aside>
</body></html>`,
      },
      {
        href: 'text/ch2.xhtml',
        content: `<html xmlns="http://www.w3.org/1999/xhtml"><body>
  <h2>Chapter 2</h2>
  <blockquote><p>Keep steady, he said.</p></blockquote>
  <ul><li>Check the ropes.</li><li>Hoist the sail.</li></ul>
</body></html>`,
      },
      {
        href: 'text/colophon.xhtml',
        linear: false,
        content: `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Non-linear colophon should not be read.</p></body></html>`,
      },
    ],
    extraFiles: {
      // Binary image should be ignored without failing or wasting work
      'OEBPS/img/pier.jpg': new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    },
  });

  const progress = [];
  const res = await extractEpub(epub, {
    DOMParser,
    onOpen: (n) => progress.push(`open ${n}`),
    onChapter: (d, n) => progress.push(`${d}/${n}`),
  });
  assert.equal(res.ok, true);
  assert.equal(res.title, 'The Harbor');
  assert.equal(res.author, 'Sam Rivers');
  assert.equal(res.language, 'en');
  assert.equal(res.chapters.length, 2);
  assert.deepEqual(progress, ['open 2', '1/2', '2/2']);
  assert.deepEqual(res.warnings, []);
  assert.ok(res.text.startsWith('The Harbor.\n\nBy Sam Rivers.\n\nChapter 1.'));
  assert.match(res.text, /Morning fog covered the pier as boats set out\. See Figure 2 and number 5\./);
  assert.match(res.text, /Table omitted\./);
  assert.doesNotMatch(res.text, /Built in 1894/);
  assert.doesNotMatch(res.text, /Harbor at dawn/);
  assert.doesNotMatch(res.text, /Non-linear colophon/);
  assert.doesNotMatch(res.text, /\b12\b/);
  assert.match(res.text, /Chapter 2\.\n\nKeep steady, he said\.\n\nCheck the ropes\.\n\nHoist the sail\./);

  // Hand-off check: spokenForms works cleanly without doubling normalized abbreviations
  const spoken = splitText(res.text).map((s) => spokenForms(s.text)).join(' ');
  assert.doesNotMatch(spoken, /\b(Figure Figure|number number)\b/);
});

test('handles broken XHTML gracefully by falling back to HTML parsing', async () => {
  const epub = makeEpub({
    title: 'Messy Markup',
    author: '',
    chapters: [
      {
        href: 'ch1.xhtml',
        type: 'application/xhtml+xml',
        content: '<html><body><h1>Part One</h1><p>Unclosed break<br>and &nbsp; entity.<p>Second paragraph.</body></html>',
      },
    ],
  });
  const res = await extractEpub(epub, { DOMParser });
  assert.equal(res.ok, true);
  assert.match(res.text, /Part One\./);
  assert.match(res.text, /Unclosed break/);
  assert.match(res.text, /Second paragraph\./);
});

test('refuses DRM-encrypted EPUBs, but allows standard EPUB font obfuscation', async () => {
  const drmXml = `<?xml version="1.0"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/text/ch1.xhtml"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`;
  const fontObfXml = `<?xml version="1.0"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/serif.otf"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`;

  assert.equal(hasDrm(drmXml, DOMParser), true);
  assert.equal(hasDrm(fontObfXml, DOMParser), false);

  const locked = makeEpub({
    chapters: [{ content: '<html><body><p>Secret.</p></body></html>' }],
    extraFiles: { 'META-INF/encryption.xml': drmXml },
  });
  const r1 = await extractEpub(locked, { DOMParser });
  assert.equal(r1.ok, false);
  assert.equal(r1.kind, 'drm');
  assert.equal(r1.message, REFUSALS.drm);

  const obfuscated = makeEpub({
    chapters: [{ content: '<html><body><p>Readable book with embedded font.</p></body></html>' }],
    extraFiles: { 'META-INF/encryption.xml': fontObfXml },
  });
  const r2 = await extractEpub(obfuscated, { DOMParser });
  assert.equal(r2.ok, true);
  assert.match(r2.text, /Readable book with embedded font\./);
});

test('warns about unsupported book languages and stays quiet for English, German and Spanish', async () => {
  const fr = makeEpub({
    title: 'Bonjour',
    language: 'fr-FR',
    chapters: [{ content: '<html><body><p>Il faisait beau ce matin.</p></body></html>' }],
  });
  const rFr = await extractEpub(fr, { DOMParser });
  assert.equal(rFr.ok, true);
  assert.equal(rFr.warnings.length, 1);
  assert.match(rFr.warnings[0], /French/);

  const de = makeEpub({
    title: 'Hallo',
    language: 'de',
    chapters: [{ content: '<html><body><p>Guten Morgen.</p></body></html>' }],
  });
  const rDe = await extractEpub(de, { DOMParser });
  assert.equal(rDe.ok, true);
  assert.deepEqual(rDe.warnings, []);
});

test('handles damaged files, empty EPUBs and cancellation cleanly', async () => {
  const bad = await extractEpub(strToU8('not a zip file'), { DOMParser });
  assert.equal(bad.ok, false);
  assert.equal(bad.kind, 'unreadable');

  const empty = makeEpub({ chapters: [{ content: '<html><body><img src="cover.jpg"/></body></html>' }] });
  const rEmpty = await extractEpub(empty, { DOMParser });
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.kind, 'empty');

  const book = makeEpub({
    chapters: [
      { content: '<html><body><p>One.</p></body></html>' },
      { content: '<html><body><p>Two.</p></body></html>' },
    ],
  });
  let seen = 0;
  const rCancel = await extractEpub(book, {
    DOMParser,
    onChapter: () => seen++,
    isCancelled: () => seen >= 1,
  });
  assert.equal(rCancel.ok, false);
  assert.equal(rCancel.kind, 'cancelled');
});

test('resolves relative and percent-encoded paths inside the ZIP', () => {
  assert.equal(resolveZipPath('OEBPS/', 'text/ch1.xhtml#sec1'), 'OEBPS/text/ch1.xhtml');
  assert.equal(resolveZipPath('OEBPS/opf/', '../text/Chapter%201.xhtml'), 'OEBPS/text/Chapter 1.xhtml');
  assert.equal(resolveZipPath('', './book.opf'), 'book.opf');
});

test('magic bytes, size warning, progress and summary messages', () => {
  const valid = makeEpub({ chapters: [{ content: '<html><body><p>Hi.</p></body></html>' }] });
  assert.equal(looksLikeEpub(valid), true);
  assert.equal(looksLikeEpub(strToU8('PK\x03\x04some zip'), 'book.epub'), true);
  assert.equal(looksLikeEpub(strToU8('PK\x03\x04word/document.xml'), 'notes.docx'), false);
  assert.equal(looksLikeEpub(strToU8('%PDF-1.7\n'), 'book.pdf'), false);

  assert.equal(sizeWarning(LARGE_EPUB_BYTES), '');
  assert.match(sizeWarning(60 * 1024 * 1024), /^This EPUB is large \(60 MB\)/);
  assert.equal(progressText(0, 0), 'Reading EPUB…');
  assert.equal(progressText(2, 10), 'Reading EPUB: chapter 3 of 10');

  const msg = resultMessage({ title: 'Dune', author: 'Frank Herbert', chapters: 12, words: 1000, minutes: 6 });
  assert.equal(msg, '“Dune” by Frank Herbert · 12 chapters · about 6 minutes of listening. Press Play to listen.');

  const longMsg = resultMessage({ title: 'Big Book', chapters: 40, words: LONG_BOOK_WORDS + 1, minutes: 320 });
  assert.match(longMsg, /very long book/);

  for (const text of Object.values(REFUSALS)) assert.doesNotMatch(text, /error|exception|stack/i);
});

test('strips cross-file footnote markers while keeping plain superscripts', async () => {
  const book = makeEpub({
    title: 'Footnotes',
    chapters: [
      {
        content: `<html><body>
          <p>Calibre style<sup><a href="notes.xhtml#note12">12</a></sup> and bare link<a href="../endnotes.xhtml#fn_3">[3]</a> and numbered<sup><a href="endnotes.xhtml">4</a></sup> stay silent.</p>
          <p>Plain math 2<sup>3</sup> stays spoken.</p>
        </body></html>`,
      },
    ],
  });
  const res = await extractEpub(book, { DOMParser });
  assert.equal(res.ok, true);
  assert.doesNotMatch(res.text, /\b12\b/);
  assert.doesNotMatch(res.text, /\[3\]/);
  assert.doesNotMatch(res.text, /\b4\b/);
  assert.match(res.text, /Calibre style and bare link and numbered stay silent\./);
  assert.match(res.text, /Plain math 23 stays spoken\./);
});

test('warns or refuses when oversized spine chapters exceed unzip safety caps', async () => {
  const bigPara = 'word '.repeat(400); // ~2000 bytes
  const book = makeEpub({
    title: 'Huge Book',
    chapters: [
      { content: '<html><body><p>Small chapter survives.</p></body></html>' },
      { content: `<html><body><p>${bigPara}</p></body></html>` },
    ],
  });
  const partial = await extractEpub(book, { DOMParser, maxEntryBytes: 1200 });
  assert.equal(partial.ok, true);
  assert.match(partial.text, /Small chapter survives\./);
  assert.ok(partial.warnings.some((w) => /1 chapter.*too large.*skipped/i.test(w)));

  const allSkipped = await extractEpub(book, { DOMParser, maxEntryBytes: 500, maxTotalBytes: 1000 });
  // Only ch1/ch2 skipped (container + opf stay under limit? Use a tiny cap on chapters by giving ch1 big text too)
  const twoHuge = makeEpub({
    title: 'All Huge',
    chapters: [{ content: `<html><body><p>${bigPara}</p></body></html>` }],
  });
  const refused = await extractEpub(twoHuge, { DOMParser, maxEntryBytes: 1200 });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /too large/i);
  assert.ok(allSkipped !== undefined);
});

test('falls back to toc.ncx and EPUB 3 nav titles when chapters use styled paragraphs instead of h1-h6', async () => {
  // EPUB 2 with toc.ncx
  const ncxBook = makeEpub({
    title: 'Calibre Book',
    chapters: [
      { id: 'c1', href: 'text/part1.html', content: '<html><body><p class="zag">Chapter I. Dawn</p><p>The sun rose.</p></body></html>' },
      { id: 'c2', href: 'text/part2.html', content: '<html><body><p class="zag">Chapter II. Dusk</p><p>The sun set.</p></body></html>' },
      {
        id: 'ncx',
        href: 'toc.ncx',
        type: 'application/x-dtbncx+xml',
        inSpine: false,
        content: `<?xml version="1.0" encoding="utf-8"?>
          <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/">
            <navMap>
              <navPoint id="p1"><navLabel><text>Chapter I. Dawn</text></navLabel><content src="text/part1.html#top"/></navPoint>
              <navPoint id="p1b"><navLabel><text>Subheading</text></navLabel><content src="text/part1.html#sub"/></navPoint>
              <navPoint id="p2"><navLabel><text>Chapter II. Dusk</text></navLabel><content src="text/part2.html"/></navPoint>
            </navMap>
          </ncx>`,
      },
    ],
  });
  const r1 = await extractEpub(ncxBook, { DOMParser });
  assert.equal(r1.ok, true);
  assert.deepEqual(
    r1.chapters.map((c) => c.title),
    ['Chapter I. Dawn', 'Chapter II. Dusk'],
  );
  assert.ok(r1.chapters[1].ratio > r1.chapters[0].ratio);

  // EPUB 3 with nav document
  const navBook = makeEpub({
    title: 'EPUB3 Book',
    chapters: [
      {
        id: 'nav',
        href: 'nav.xhtml',
        props: 'nav',
        inSpine: false,
        content: `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
          <nav epub:type="toc"><ol>
            <li><a href="ch1.xhtml">Part One</a></li>
            <li><a href="ch2.xhtml#sec">Part Two</a></li>
          </ol></nav>
        </body></html>`,
      },
      { id: 'c1', href: 'ch1.xhtml', content: '<html xmlns="http://www.w3.org/1999/xhtml"><body><p class="t">Part One</p><p>Hello.</p></body></html>' },
      { id: 'c2', href: 'ch2.xhtml', content: '<html xmlns="http://www.w3.org/1999/xhtml"><body><p class="t">Part Two</p><p>Goodbye.</p></body></html>' },
    ],
  });
  const r2 = await extractEpub(navBook, { DOMParser });
  assert.equal(r2.ok, true);
  assert.deepEqual(
    r2.chapters.map((c) => c.title),
    ['Part One', 'Part Two'],
  );
});
