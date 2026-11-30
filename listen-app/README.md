# Hearshot

Hearshot reads text aloud. Paste anything into the box, press Play, and a natural
voice reads it to you. The voice (Kokoro, an open-source model) runs entirely
inside your browser: your text never leaves your device, and nothing needs a
server or an account. (The exception is "Read a link", below: your own helper
server fetches the page for you.)

## What it does

- Reads pasted text aloud with a natural flow: neighbouring sentences of a
  paragraph are spoken by the voice model in one go (up to about 480 sound
  symbols, roughly 4 to 6 sentences), so they sound like one connected
  thought instead of a string of separate announcements. The pause after each
  sentence is set on purpose: a little longer after longer sentences, varied
  slightly, and longer between paragraphs.
- Preparation starts as soon as you stop typing or pasting. The opening
  sentence (and any sentence you jump to that is not ready yet) is made on its
  own in the quickest way (as earlier versions did), so the voice starts just as fast; it
  is re-made in full quality in the background for the download and for
  listening again. (A long first sentence is split at an early comma.) After
  that the pieces grow as large as this device can prepare before the audio
  already waiting runs out, and never smaller than a group that prepares
  at least as fast as it plays: every piece costs extra work for the
  silence the voice model makes at its start and end (about 1.3 s on a 4-core
  laptop), so a slow device does better with fewer,
  larger pieces. Long texts keep playing while the rest is prepared.
- **Spoken forms.** Money, times, dates and some abbreviations are read the
  way a person says them, while the text on screen stays exactly as written:
  "€2.5 million" as "2.5 million euros" (not "euros 2.5 million"), "a $5
  bill" as "a 5 dollar bill", "19:30" as "nineteen thirty", "2026-11-12" as
  "November 12th, 2026", "1 March" as "the 1st of March", "$5M" as "5
  million dollars", "Nov. 12", "St. Paul" (but "123 Main St." as a street),
  "No. 5", "5 km", "20°C", "½", "1914–1918". A date is only completed where
  it clearly is one ("In May 20 people died" stays as written). What the voice model
  already reads well ("$4.50", "37.8%", "1,250", "7:43 a.m.", "12th") is left
  to it. A date such as 03/04/2025 is read the American way with American
  voices and the British way with British ones. Always on.
- **Expressive reading** (Settings, on by default, remembered). Quoted speech
  is read the way the text around it describes it, by rules from the research
  prototype (`research/expressive-kokoro`) whose results were chosen by ear:
  Only speech counts as a quote: words in quote marks that end like spoken
  words (with , . ! ? … or a dash), so a title ("War and Peace"), a term or
  scare quotes ("the so-called “experts”") are read as plain narration. The
  cue must be close: in the last 8 words before the quote or the first 6
  after it ("…,” she whispered."), not in narration that goes on about
  something else ("…,” who shouted at the press"). The rules prefer to miss
  a cue (the line is simply read plainly) over a wrong one.
  - "she whispered, …" or "murmured": a breathy, slightly slower voice;
  - "shouted", "yelled", or a run of capitals ending in ! or ?! ("Wait…
    WHAT?!", not "OK?"): a raised voice (a little higher, firmer, louder and brighter);
  - "deliberately slowing", "slowly", "drawled": 15% slower;
  - "her voice trembling": a little breath added to the line;
  - a quote with no such words carries on the slow or whispered delivery of
    the same speaker's previous quote.
  Narration is never styled, and small cues (laughing, sighing, softly, a
  plain "!") are left out on purpose: the change they make is too small to be
  worth breaking up the sentence. Where the delivery changes inside a
  sentence ("Consider this," he said), the whole sentence is made once per
  delivery and the parts are cut together at the voice's own pause, so the
  intonation does not restart. German and Spanish quotes ("Das kann doch
  nicht wahr sein.", "¡Cuidado!") and German or Spanish names inside English
  ("Dr. Müller", "Zürich", "El Niño") are read with German or Spanish sounds.
  A quote counts as German or Spanish only with a clearly German or Spanish
  word in it (or ¡ ¿), so "No way!", "Die, die!" or "La Bamba" stay English,
  and narration is never switched as a whole. With
  nothing to direct (ordinary prose) the reading is exactly what it is with
  the setting off. Off: everything is read as plain narration (spoken forms
  still apply).
- 28 English voices (American and British, female and male). Default: Heart.
  Changing the voice never interrupts the reading: the sentence you are
  hearing finishes, and the new voice takes over at the next sentence that
  is ready in it, normally the next or the one after ("switching to
  George…" shows meanwhile). Changing the voice several times quickly only
  makes the last choice.
- Tempo from 0.5× to 2.5× without making the voice sound higher or lower.
  Changes apply instantly, even mid-sentence. At fast tempos (about 1.5× and
  above) the voice is also prepared at a faster speed in the background, which
  needs less work, so fast listening keeps up on slower devices.
- While you wait for the voice to start (after Play, after jumping to a
  sentence that is not ready, or when playback has to catch up), a ring
  around the Play button fills as an estimate of the wait, from how fast this
  device made speech so far (remembered from earlier visits). It is about 90%
  full when the sound is expected; if it takes longer it keeps creeping and
  says "Still preparing…". While the voice model itself starts, an arc
  circles instead. Quick repeated taps on Play count as one tap, so they
  cannot flip between play and pause; a tap after a short break cancels the
  wait. Pasted text is prepared at once (typed text after a 0.6 s pause).
- Play / pause, stop, previous / next sentence. The sentence being read is
  highlighted, following the sound exactly (the voice model reports when each
  sentence starts); click any sentence to jump there.
  Keyboard: Space = play/pause, ← / → = previous / next sentence.
- Download the whole reading as one WAV audio file once it has all been
  prepared in the current voice. The file is always one voice and one speed:
  at tempos below about 1.5× it is normal speed; at faster tempos it is made at
  about 1.6× or 1.9× speed (the file name and the note under the button say
  which). After a voice or tempo change, the download waits until everything
  has been re-prepared.
- The status line next to the title shows which engine is in use and how fast this
  device prepares speech compared with playing it, e.g. "Standard mode
  (WebAssembly) · preparing 1.7× faster than playback". If a device is slower
  than playback, Hearshot says so once and gathers a few seconds of lead after
  running out, instead of stopping at every sentence.
- Settings (below the text) has the "Expressive reading" switch (changing
  it never stops the sound: sentences whose delivery changes are re-made from
  the next one on, as after a voice change) and lets you choose the voice
  engine: Automatic,
  Graphics chip (WebGPU, only offered where the browser has it), Graphics
  chip with a smaller model (fp16, experimental, half the download) or
  Standard (WebAssembly). Useful to compare them on a phone.
- Remembers your voice, tempo, expressive setting and engine choice.
- On phones the player is a single row; "Heart · 1.00×" opens voice, tempo and
  download.

## Opening a PDF

"Open PDF" above the text box (or dropping a PDF onto the text box) puts the
PDF's readable text into the text box, where it can still be edited before
pressing Play. The PDF is read on the device and never leaves it.

- What is read: headings, paragraphs and list items. Tables and equations are
  announced with one word ("Table omitted.", "Equation."). Left out: running
  heads, page numbers, footnotes, captions, references and contents pages.
- Progress shows as "Reading PDF: page N of M" with a Cancel button. Opening
  another PDF cancels the one being read. The text box is filled once the
  whole PDF has been read; if it already holds text, Hearshot asks first.
- Pages that are pictures of text (scans) cannot be read yet and are skipped,
  and Hearshot says how many; blank pages are left out without a word. It also says when the reading order of some pages
  may be wrong. Password-locked PDFs and other files are refused with a plain
  message. Above 50 MB Hearshot warns that a phone may struggle, but still
  tries.
- The PDF reader (LiteParse, Apache 2.0, about 5.8 MB, or 2.7 MB compressed)
  and Hearshot's PDF code are downloaded only the first time a PDF is opened.
- `src/pdf/` holds copies of `research/pdf-pipeline/lib/` (`hearshot-doc.js`,
  `pdf-layer.js`, `geometry.js`, `listen.js`); change them there first, then
  copy them again. The research layer's clean-up ("Fig. 4" as "Figure 4",
  "link to example.org" for a web address, citation markers removed) is what
  the text box shows; money, times, dates and units are still turned into
  spoken words only on the way to the voice, as for pasted text
  (`src/pdf/handoff.js` explains the split).

## Opening an EPUB

"Open EPUB" above the text box (or dropping an `.epub` file onto the text box)
puts a DRM-free EPUB book's readable text into the text box, where it can still
be edited before pressing Play. The book is read on the device and never leaves it.

- What is read: book title, author, headings, paragraphs, blockquotes and list
  items, in the book's reading order (spine). Tables and equations are announced
  with one word ("Table omitted.", "Equation."). Left out: tables of contents
  (`nav`), footnotes/endnotes, footnote markers, page-break numbers, captions,
  scripts and styles.
- Images, fonts, audio and video inside the EPUB are skipped without being
  decompressed, keeping illustrated books fast and light on memory.
- DRM-locked EPUBs are refused with a plain message; standard EPUB font
  obfuscation is allowed.
- Progress shows as "Reading EPUB: chapter N of M" with a Cancel button. Only
  one source (PDF, EPUB or link) runs at a time; if the text box already holds
  text, Hearshot asks first.
- The EPUB reader and `fflate` (MIT, ~8 KB gzipped) are downloaded only the
  first time an EPUB is opened or dropped.

## Reading a link

"Read a link" above the text box opens a small field: paste the address of a
web page (an article, a blog post) and press Read or Enter. Pasting nothing but
a web address into the text box itself also offers "Read the page". The
article's text goes into the text box, where it can still be edited; if the
box already holds text, Hearshot asks first, as for a PDF. A line then says the
title, the site and about how many minutes it takes to listen to.

- How it works: a browser may not fetch other websites itself, so your own
  helper server (the one in your studio link) fetches the page, and Hearshot
  picks the article out of it on this device: no menus, adverts, captions,
  footnotes or "read more" links. The helper and the website both see that
  request; the helper keeps no copy of the page.
- It needs the studio link in Settings (with or without the "Studio voice"
  switch on). Without one, Hearshot says so and offers to open Settings.
- What fails: pages behind a paywall or a login (and posts on sites such as X,
  Facebook or Instagram), pages that are built by scripts after they load,
  videos and podcasts, Google Docs. A link to a PDF is not read: download the
  PDF and use Open PDF. When only a little text is found, Hearshot says so.
- The fallback always works: open the page in your browser, select the text,
  copy it and paste it into the box.
- Progress shows as "Fetching the page…", then "Finding the article…", with a
  Cancel button. Only one source works at a time: reading a link stops a PDF
  being read, and the other way round.
- The link code and its article finder (Readability, Apache 2.0) are
  downloaded only when the field is first opened or a link is read.

## Running it on your computer

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
cd listen-app
npm install      # once
npm run dev      # then open the address it prints, e.g. http://localhost:5173
```

The first time, the app asks to download the voice model (about 177 MB in
standard mode; about 326 MB in graphics-chip mode, or 163 MB for its smaller
experimental model). It is saved by the browser, so later visits start in a
second or two. Several can be saved side by side.

This version uses a different copy of the Kokoro model than earlier versions
(`Kokoro-82M-v1.0-ONNX-timestamped`: the same voice, plus timings for every
sound). Someone who used an earlier version downloads it once more; as soon
as the new one works, Hearshot deletes the old model files from the browser
to free the space and says so.

Other commands:

```bash
npm test         # checks the splitter, spoken forms, the director, the grouping and cutting rules, the speed rules
npm run build    # makes a finished site in dist/
npm run preview  # serves dist/ at http://localhost:4173 to try the finished site
```

For testing, `?debug` adds the size of the last prepared piece to the status
line and exposes the reader and engine to the browser console; `&threads=2`
(fewer processor cores) or `&slowdown=1.5` (every piece takes 1.5 times as
long) imitate a slower device, and `&dtype=fp32` forces a model file.

## Putting it online

**Vercel (the main host, hearshot.app).** Import the repository in Vercel and
set the project's **Root Directory** to `listen-app`. `vercel.json` sets the
build (`npm run build`, output `dist/`) and sends the two headers below on
every page.

Any other static host works too, with two things to know:

- The site must be served over **https** (or from localhost). On a plain
  `http://` address browsers refuse to save the model, so it downloads again on
  every visit.
- The host should send these two headers (Vercel via `vercel.json`, and the dev
  and preview servers, already do): `Cross-Origin-Opener-Policy: same-origin`
  and `Cross-Origin-Embedder-Policy: require-corp`. They let the voice use
  several CPU cores. Without them it still works but on one core, which
  measured about 2.5 times slower (slower than real time, so playback
  stutters). For hosts that cannot send headers, the page loads a small helper
  (`public/coi-serviceworker.js`, MIT licensed) that achieves the same thing;
  it reloads the page once on the very first visit.

**Preview builds beside the main one.** Build with
`VITE_KEEP_OLD_MODEL=1 npm run build` to stop the preview from deleting the
voice model files of earlier versions, so a main version on the same site
that still uses them does not have to download them again.

**GitHub Pages (previous host, being retired).** `npm run build:pages` writes
the finished site into the `docs/` folder at the top of the repository, which
GitHub Pages can serve ("Deploy from a branch", `/docs` folder).

## Privacy

No analytics, no tracking. The only network requests are the one-time model and
voice downloads from Hugging Face (huggingface.co and its file servers).
Everything else, including the speech engine itself, is served by the app.
Reading a link is the one choice that sends something out: the link's address
goes to your own helper server, which fetches the page from the website (see
"Reading a link").

## Known limits

- **Speed depends on the device.** In standard mode the voice is computed on
  the CPU. On a modest 4-core laptop it was measured at about 1.7 times faster
  than it is spoken at normal tempo (about 1.5 times at 2× tempo). On slower
  devices playback may pause ("preparing…") while generation catches up;
  preparation continues while paused, so pausing for a moment builds a lead.
- **Shorter silences mean less time to prepare.** The new way of reading
  keeps the pauses between sentences to their designed length (0.3 to 0.55 s;
  earlier versions left about 0.9 s), so the same text is read about 13%
  faster. The work to prepare it is the same as before, so on a device that
  only just keeps up, there is a little less slack. On a slow device the first
  one or two sentences may be made in the quick plain way to keep the first
  wait short.
- **Graphics chip: shorter pieces.** On the graphics chip one piece occupies
  the chip until it is done, which can make the phone's own animations (for
  example the app switcher) stutter. So pieces there are at most about 180
  sound symbols (2 or 3 sentences, roughly 12 s of speech), shorter while the
  page is hidden and just after it comes back, with a short break between
  pieces. To try other sizes on a phone, add `?gpucap=120` (or another
  number) to the address.
- **In the background**, phones freeze a hidden page after about a minute
  unless sound is playing, so preparation only continues while it plays. When
  the page comes back, Hearshot carries on by itself.
- **Graphics-chip mode (WebGPU) is untested on real devices**, including the
  smaller fp16 model. It has only been built, not measured: our test browser
  has no graphics chip. On phones it may well be slower than standard mode;
  compare under Settings (the status line shows the speed). If it fails to
  start, or keeps producing broken (silent or garbled) audio, Hearshot
  switches itself to standard mode and says so; that switch may need the
  standard model's one-time download.
- **Voice changes take a little while to complete.** The new voice is heard
  from the next sentence that has been re-made in it. If a large piece was
  being prepared at the moment of the change, it is finished first (it cannot
  be interrupted), so on a slow device the old voice can carry on for a few
  sentences. On a device that prepares more slowly than it plays, the old
  voice can also come back for a sentence after the new one has started
  (Hearshot never leaves a silence while it has something to play). The
  download needs everything re-made.
- **Fast tempos:** Kokoro's own speed setting is not exact, so prepared-fast
  sentences are played at a rate measured on average (±6% per sentence); the
  difference is not noticeable as a tempo change. Moving the tempo across 1.5×
  or 1.9× re-prepares the text in the background (only after the slider has
  rested for a second).
- **Memory:** prepared audio is kept in memory for the download, roughly 3 MB
  per minute of speech (a 5,000-word text is about 35 minutes ≈ 100 MB).
- **Very long sentences** are split into pieces of at most 200 characters (at
  a semicolon, dash or comma where possible). Pieces of one sentence are
  normally spoken in one go, so the split cannot be heard; only where a
  prepared piece has to end is there a short pause.
- **English only** for now, apart from German and Spanish quotes and names
  inside English text. These are read by simple spelling rules, good for
  short phrases and names, not for long passages; the voice also lacks a few
  German sounds ("ü" is close but not exact). Other languages (French
  "café", for example) are read with English rules. Very unusual text (long
  tables of numbers, code) may be read oddly.
- **What the voice cannot express.** Kokoro has no control for emotion, so
  expressive reading only moves the voice a little: breathier, firmer, higher,
  slower or faster, louder. It cannot laugh, sigh, cry or truly shout, cannot
  make a question rise at the end on request, and cannot stress a single word
  (capitals or stress marks change nothing; this was tested). A "whisper" is a
  breathy voice, not a real whisper. Those cues in the text are therefore
  left out rather than imitated badly.
- **Expressive sentences cost a little more.** A sentence whose delivery
  changes inside it is made once per delivery (usually twice), and styled
  sentences are made in their own, smaller pieces, so a dialogue-heavy text
  takes somewhat longer to prepare in full than plain prose. The first sound
  comes just as fast: the opening sentence (or one you jump to that is not
  ready) is made at once in one go; if its delivery changes inside it, the
  quick version uses the delivery of its longest part, and the full version
  follows in the background.
- **Phones:** expect the page to need to stay open in the foreground; browsers
  usually slow or stop background tabs, so reading may stop when the screen
  locks.

## How the code is organised

| File | What it does |
| --- | --- |
| `index.html` | The page layout. |
| `src/main.js` | Connects the page's buttons, text box and settings to the reader and engine. |
| `src/styles.css` | Look and feel, light and dark, phone layout. |
| `src/text/splitter.js` | Splits text into sentences (handles "Mr.", "U.S.", 3.5, quotes, "Wait… what?!" inside a quote, paragraphs, over-long sentences); splits a long opening sentence. |
| `src/text/spoken.js` | Spoken forms: money, times, dates, abbreviations, units, fractions, as said aloud. |
| `src/director/director.js` | The director: which sentences (or parts of one) are whispered, raised, slower, German or Spanish, from quotes and the words around them. |
| `src/director/styles.js` | Turns a delivery into a style offset, a speed and louder or brighter sound. |
| `src/director/directions.js` | The two style directions (breathy, higher), 2 KB, measured in the research prototype. |
| `src/director/foreign.js` | German and Spanish sound rules (from the prototype), and finding such words inside English. |
| `src/flow/plan.js` | Which sentences go into the next model call: grouping within a paragraph and delivery, size limits, starting small and growing, the two-word look-ahead and its "voice row". |
| `src/flow/assemble.js` | Cuts one model call into its sentences at the exact boundaries, throws the look-ahead away, sets the designed pauses; splices a sentence whose delivery changes inside it. |
| `src/flow/signal.js` | Small sound helpers: finding quiet stretches, trimming edges, fades, room tone, limiter, louder and brighter. |
| `src/reader/reader.js` | Prepares ahead of time, plays the prepared pieces in order, highlight, tempo, skip, voice changes without gaps, download. |
| `src/reader/schedule.js` | Tempo-to-speed steps and preparation-speed measurements. |
| `src/reader/audio.js` | 16-bit audio and WAV files. |
| `src/engine/device.js` | Mobile vs. desktop engine defaults (Standard WebAssembly and capped CPU threads on phones, WebGPU on desktop). |
| `src/engine/kokoro-engine.js` | The voice engine as the rest of the app sees it: engine modes, falling back from the graphics chip, removing the old model. |
| `src/engine/kokoro.worker.js` | Runs the Kokoro model plus sentence cutting, pauses and 16-bit audio assembly in a background thread. |
| `src/engine/phonemes.js` | Turns text into the sound symbols the model reads (a copy of kokoro-js's own rules). |
| `src/engine/check-audio.js` | Spots broken model output (silent, not-a-number, absurd length). |
| `src/ui/wait.js` | How the waiting ring moves (never backwards, never full before the sound) and the rule for repeated taps. |
| `src/ui/ring.js` | Draws the waiting ring around the Play button. |
| `src/ui/ux.js` | Listening time remaining, scrub bar math, chapter/heading detection, and sleep timer. |
| `src/ui/session.js` | Auto-saves the active text and sentence position in IndexedDB so reloads can resume where you left off. |
| `src/voices.js` | The list of voices and their plain-English names. |
| `src/studio/` | "Studio voice" (Colab Pro): mood rules (`moods.js`), helper polling & adaptive look-ahead (`studio.js`), and persistent IndexedDB audio cache (`cache.js`). |
| `src/pdf/` | "Open PDF": the button's logic (`open-pdf.js`, loaded only when used), the background thread (`pdf.worker.js`), text for the text box (`handoff.js`), the messages (`messages.js`), and the copied research layer. |
| `src/epub/` | "Open EPUB" (loaded only when used): ZIP/OPF/XHTML extraction (`extract.js`), UI wiring (`open-epub.js`), and plain-English messages (`messages.js`). Reuses `src/pdf/listen.js` and `src/pdf/handoff.js`. |
| `src/link/` | "Read a link" (loaded only when used): sorting the address (`classify.js`), asking the helper to fetch the page (`fetch-page.js`), picking out the article (`extract.js`), all three in one call (`index.js`). The field and its messages are in `main.js`. |
| `tests/` | Tests for the splitter, spoken forms, the director (on the stress paragraph and on plain prose), the call planning and cutting, the speed rules, the broken-audio check and the waiting ring. |
| `vercel.json` | Build settings and headers for Vercel. |

Planned additions slot in without touching the reader: new **sources** (PDFs
in `src/pdf/` and web links in `src/link/` are the first two; then a saved library) only need to
produce text and call `splitText` and `reader.load`; a second **voice engine**
(for example a server-hosted one) only needs the same `probe / load / generate`
functions described at the top of `kokoro-engine.js`.

The way sentences are grouped, cut and paused follows the research prototype
in `research/expressive-kokoro` (its "D4" rendering, chosen by ear), and so
do the director's rules, the style directions and the splicing of a sentence
whose delivery changes (its render that the owner chose by ear). Each model
call carries its own delivery: a style offset to the voice's style vector,
a speed and a language.

Voices: Kokoro (open source, Apache 2.0), via the `kokoro-js` library; the
`Kokoro-82M-v1.0-ONNX-timestamped` model files (Apache 2.0) from Hugging Face.
