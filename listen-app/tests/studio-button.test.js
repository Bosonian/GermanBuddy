// Tests for the revamped Hearshot UI:
// - Always-visible header Studio voice button (index.html + src/ui/studio-button.js + Studio)
// - Connect button, link cleanup & helpful unset validation (cleanStudioLink, studioUnsetMessage)
// - Theme switcher (src/ui/theme.js)
// - Revamped header, Settings panel section ordering, Show/Hide link toggle, PWA manifest/icons, and boot-order TDZ safety
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import { Studio, parseLink } from '../src/studio/studio.js';
import {
  cleanStudioLink,
  studioUnsetMessage,
  studioButtonState,
  syncStudioButton,
  handleStudioButtonClick,
} from '../src/ui/studio-button.js';
import { THEMES, normalizeTheme, nextTheme, themeLabel, applyTheme } from '../src/ui/theme.js';

const INDEX_HTML = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const MAIN_JS = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
const MANIFEST_JSON = JSON.parse(readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));

const settle = async (n = 25) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function makeWav(samples = 240) {
  const b = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(b);
  v.setUint32(0, 0x52494646);
  v.setUint32(4, 36 + samples * 2, true);
  v.setUint32(8, 0x57415645);
  v.setUint32(12, 0x666d7420);
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 24000, true);
  v.setUint32(28, 48000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  v.setUint32(36, 0x64617461);
  v.setUint32(40, samples * 2, true);
  return b;
}

class FakeReader extends EventTarget {
  constructor(texts = ['One.', 'Two.']) {
    super();
    this.state = 'idle';
    this.voice = 'af_heart';
    this.sentences = texts.map((text) => ({ text }));
    this.segments = [];
    this.current = 0;
    this.epoch = 1;
    this.studioVoice = null;
    this.studioCount = 0;
  }
  setStudioVoice(v) {
    this.studioVoice = v;
  }
  deliveries() {
    return this.sentences.map((s) => ({ parts: [{ text: s.text, lang: 'en' }] }));
  }
  isFresh(i) {
    return Boolean(this.segments[i]);
  }
  signature(i) {
    return `sig${i}`;
  }
  adopt(index, _pcm, { voice } = {}) {
    this.segments[index] = { clip: { studio: voice } };
    this.studioCount = this.segments.filter(Boolean).length;
    return true;
  }
}

function mountHeaderStudioDom({ savedLink = '', fetchImpl } = {}) {
  const { document, Event } = parseHTML(INDEX_HTML);
  const pill = document.getElementById('studio-pill');
  const pillText = document.getElementById('studio-pill-text');
  const prefs = document.querySelector('details.prefs');
  const settingsButton = document.getElementById('settings-button');
  const themeButton = document.getElementById('theme-button');
  const studioCheckbox = document.getElementById('studio');
  const studioSetup = document.getElementById('studio-setup');
  const studioLink = document.getElementById('studio-link');
  const studioLinkToggle = document.getElementById('studio-link-toggle');
  const studioConnect = document.getElementById('studio-connect');
  const studioStatus = document.getElementById('studio-status');
  studioCheckbox.checked = false;
  prefs.open = false;

  const storage = new Map();
  if (savedLink) {
    storage.set('listen.studioLink', savedLink);
    studioLink.value = savedLink;
  }

  let focused = null;
  for (const el of [studioLink, studioCheckbox]) {
    el.focus = () => {
      focused = el;
    };
    el.scrollIntoView = () => {};
  }

  const reader = new FakeReader(['Sentence one.', 'Sentence two.']);
  const studio = new Studio(reader, { fetch: fetchImpl, cache: null });

  function updateUi() {
    const on = studioCheckbox.checked;
    studioSetup.hidden = !on;
    studioStatus.hidden = !on;
    if (studio.state === 'unset' && !studio.note) {
      studioStatus.textContent = studioUnsetMessage(studioLink.value, parseLink);
    }
    syncStudioButton(pill, pillText, {
      on,
      state: studio.state,
      note: studio.note,
      made: reader.studioCount,
      total: reader.sentences.length,
    });
  }

  function syncSettingsBtn() {
    const open = Boolean(prefs.open);
    settingsButton.setAttribute('aria-expanded', String(open));
    settingsButton.classList.toggle('is-active', open);
  }

  function configure(warm = false) {
    const parsed = parseLink(studioLink.value);
    studio.configure({ on: studioCheckbox.checked, url: parsed?.url, key: parsed?.key, warm });
    updateUi();
  }

  function warmOrRetry({ retryError = false } = {}) {
    const warmBefore = studio.warmUps;
    configure(true);
    if (studio.warmUps === warmBefore && studioCheckbox.checked && (studio.state === 'idle' || (retryError && studio.state === 'error'))) {
      studio.retry();
    }
  }

  let lastLink = cleanStudioLink(studioLink.value);
  function applyLink({ force = false } = {}) {
    const val = cleanStudioLink(studioLink.value);
    if (!force && val === lastLink) return;
    lastLink = val;
    studioLink.value = val;
    storage.set('listen.studioLink', val);
    if (force && val) {
      studioCheckbox.checked = true;
      storage.set('listen.studio', 'on');
    }
    if (force) warmOrRetry({ retryError: true });
    else configure(true);
  }

  studioCheckbox.addEventListener('change', () => {
    storage.set('listen.studio', studioCheckbox.checked ? 'on' : 'off');
    warmOrRetry();
  });
  studioLink.addEventListener('change', () => applyLink());
  studioLink.addEventListener('input', (event) => {
    const cleaned = cleanStudioLink(studioLink.value);
    if (event.inputType === 'insertFromPaste' || !cleaned) applyLink();
  });
  studioConnect.addEventListener('click', () => applyLink({ force: true }));
  studioLinkToggle.addEventListener('click', () => {
    const show = studioLink.type === 'password';
    studioLink.type = show ? 'text' : 'password';
    studioLinkToggle.textContent = show ? 'Hide' : 'Show';
    studioLinkToggle.setAttribute('aria-pressed', String(show));
    studioLinkToggle.setAttribute('aria-label', show ? 'Hide studio link' : 'Show studio link');
  });
  settingsButton.addEventListener('click', () => {
    prefs.open = !prefs.open;
    syncSettingsBtn();
  });
  studio.addEventListener('change', updateUi);

  pill.addEventListener('click', () => {
    handleStudioButtonClick({
      on: studioCheckbox.checked,
      studio,
      activate: () => {
        studioCheckbox.checked = true;
        storage.set('listen.studio', 'on');
        warmOrRetry();
      },
      openSettings: (target) => {
        prefs.open = true;
        syncSettingsBtn();
        const focusEl = target === 'link' ? studioLink : studioCheckbox;
        focusEl?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        focusEl?.focus?.();
      },
    });
  });

  configure(true);

  return {
    document,
    pill,
    pillText,
    prefs,
    settingsButton,
    themeButton,
    studioCheckbox,
    studioSetup,
    studioLink,
    studioLinkToggle,
    studioConnect,
    studioStatus,
    storage,
    studio,
    getFocused: () => focused,
    clearFocused: () => {
      focused = null;
    },
    triggerClick: () => pill.dispatchEvent(new Event('click')),
    triggerChange: () => {
      studioCheckbox.checked = true;
      studioCheckbox.dispatchEvent(new Event('change'));
    },
    triggerUncheck: () => {
      studioCheckbox.checked = false;
      studioCheckbox.dispatchEvent(new Event('change'));
    },
    pasteLink: (value) => {
      studioLink.value = value;
      const ev = new Event('input');
      ev.inputType = 'insertFromPaste';
      studioLink.dispatchEvent(ev);
    },
    clickConnect: () => studioConnect.dispatchEvent(new Event('click')),
    clickToggleVisibility: () => studioLinkToggle.dispatchEvent(new Event('click')),
    cleanup: () => studio.configure({ on: false }),
  };
}

test('revamped index.html exposes header controls, Studio-first Settings, Connect button, and valid PWA manifest/icons', () => {
  const { document } = parseHTML(INDEX_HTML);
  const topActions = document.querySelector('header.top .top-actions');
  assert.ok(topActions, 'header.top .top-actions exists');

  const pill = topActions.querySelector('#studio-pill');
  const pillText = document.getElementById('studio-pill-text');
  assert.ok(pill, '#studio-pill exists inside header.top .top-actions');
  assert.equal(pill.hidden, false, '#studio-pill is visible immediately on load');
  assert.equal(pill.hasAttribute('hidden'), false);
  assert.equal(pill.getAttribute('aria-pressed'), 'false');
  assert.equal(pill.classList.contains('is-off'), true);
  assert.equal(pillText.textContent.trim(), 'Studio voice');

  assert.ok(topActions.querySelector('#install-button'), '#install-button exists');
  assert.ok(topActions.querySelector('#theme-button'), '#theme-button exists');
  assert.ok(topActions.querySelector('#settings-button'), '#settings-button exists');

  const prefs = document.querySelector('details#prefs-panel.prefs');
  assert.ok(prefs, 'details#prefs-panel.prefs exists');
  assert.ok(INDEX_HTML.indexOf('id="studio"') < INDEX_HTML.indexOf('id="expressive"'), 'Studio section precedes Voice & playback section');
  assert.ok(document.getElementById('studio-link-toggle'), '#studio-link-toggle exists');
  assert.ok(document.getElementById('studio-connect'), '#studio-connect exists');

  const manifestLink = document.querySelector('link[rel="manifest"]');
  assert.equal(manifestLink?.getAttribute('href'), 'manifest.webmanifest');
  assert.equal(MANIFEST_JSON.display, 'standalone');
  for (const icon of MANIFEST_JSON.icons) {
    assert.ok(existsSync(new URL(`../public/${icon.src}`, import.meta.url)), `public/${icon.src} exists`);
  }
});

test('main.js declares progress/scrub state before calling configureStudio(true) to avoid TDZ crash when Studio is pre-enabled', () => {
  const scrubbingDecl = MAIN_JS.indexOf('let scrubbing =');
  const lastAriaDecl = MAIN_JS.indexOf('let lastAriaPct =');
  const firstBootConfigure = MAIN_JS.indexOf('configureStudio(true); // the page opened');
  assert.ok(scrubbingDecl > 0 && lastAriaDecl > 0 && firstBootConfigure > 0);
  assert.ok(firstBootConfigure > scrubbingDecl, 'configureStudio(true) at boot runs after let scrubbing');
  assert.ok(firstBootConfigure > lastAriaDecl, 'configureStudio(true) at boot runs after let lastAriaPct');
});

test('cleanStudioLink and studioUnsetMessage handle whitespace, quotes, missing #key, and invalid URLs cleanly', () => {
  assert.equal(cleanStudioLink('  "https://helper.example/#k"  '), 'https://helper.example/#k');
  assert.match(studioUnsetMessage('', parseLink), /Paste your studio link/);
  assert.match(studioUnsetMessage('https://helper.example', parseLink), /missing the #key part/i);
  assert.match(studioUnsetMessage('http://not-https.example/#k', parseLink), /start with https:\/\/ and end with #key/i);
});

test('theme helper cycles cleanly and sets/clears data-theme on root', () => {
  assert.deepEqual(THEMES, ['auto', 'light', 'dark']);
  assert.equal(normalizeTheme('unknown'), 'auto');
  assert.equal(nextTheme('auto'), 'light');
  assert.equal(nextTheme('light'), 'dark');
  assert.equal(nextTheme('dark'), 'auto');
  assert.equal(themeLabel('dark').text, 'Dark');

  const { document } = parseHTML(INDEX_HTML);
  const btn = document.getElementById('theme-button');
  assert.equal(applyTheme(document.documentElement, btn, 'light'), 'light');
  assert.equal(document.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(btn.getAttribute('data-theme'), 'light');
  assert.equal(btn.querySelector('.theme-label').textContent, 'Light');

  assert.equal(applyTheme(document.documentElement, btn, 'dark'), 'dark');
  assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(btn.querySelector('.theme-label').textContent, 'Dark');

  assert.equal(applyTheme(document.documentElement, btn, 'auto'), 'auto');
  assert.equal(document.documentElement.hasAttribute('data-theme'), false);
  assert.equal(btn.querySelector('.theme-label').textContent, 'Auto');
});

test('studioButtonState produces exact labels, variants, and actions across all states', () => {
  assert.deepEqual(studioButtonState({ on: false, state: 'off' }), {
    text: 'Studio voice',
    variant: 'off',
    pressed: false,
    title: 'Activate Studio voice',
    action: 'activate',
  });
  assert.deepEqual(studioButtonState({ on: true, state: 'unset' }), {
    text: 'Studio · Set link',
    variant: 'idle',
    pressed: true,
    title: 'Paste your studio link in Settings',
    action: 'link',
  });
  assert.deepEqual(studioButtonState({ on: true, state: 'idle' }), {
    text: 'Studio · Idle',
    variant: 'idle',
    pressed: true,
    title: 'Start Studio voice',
    action: 'retry',
  });
  assert.deepEqual(studioButtonState({ on: true, state: 'starting' }), {
    text: 'Studio · Starting…',
    variant: 'starting',
    pressed: true,
    title: 'Open Studio voice settings',
    action: 'settings',
  });
  assert.deepEqual(studioButtonState({ on: true, state: 'ready', made: 0, total: 10 }), {
    text: 'Studio · Ready',
    variant: 'ready',
    pressed: true,
    title: 'Open Studio voice settings',
    action: 'settings',
  });
  assert.deepEqual(studioButtonState({ on: true, state: 'ready', made: 4, total: 10 }), {
    text: 'Studio · 4/10',
    variant: 'ready',
    pressed: true,
    title: 'Open Studio voice settings',
    action: 'settings',
  });
  assert.deepEqual(studioButtonState({ on: true, state: 'error' }), {
    text: 'Studio · Retry',
    variant: 'error',
    pressed: true,
    title: 'Retry Studio voice connection',
    action: 'retry',
  });
  assert.deepEqual(studioButtonState({ on: true, state: 'ready', note: 'Cannot reach helper' }), {
    text: 'Studio · Retry',
    variant: 'error',
    pressed: true,
    title: 'Retry Studio voice connection',
    action: 'retry',
  });
});

test('clicking Studio voice when off without saved link activates, opens Settings at link field, toggles Show/Hide, and Connect / paste starts Starting -> Ready', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ready = false;
  const calls = [];
  const dom = mountHeaderStudioDom({
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(`${init.method} ${path}`);
      if (path === '/start') return { status: 200, json: async () => ({ state: 'starting' }) };
      if (path === '/status') return { status: 200, json: async () => ({ state: ready ? 'ready' : 'starting' }) };
      if (path === '/line') return { status: 200, json: async () => ({}), arrayBuffer: async () => makeWav() };
      return { status: 404, json: async () => ({}) };
    },
  });

  try {
    assert.equal(dom.pill.hidden, false);
    assert.equal(dom.pillText.textContent, 'Studio voice');
    assert.equal(dom.pill.getAttribute('aria-pressed'), 'false');

    // Tap button when OFF and unset -> activates toggle, reveals link setup, opens prefs, focuses studioLink
    dom.triggerClick();
    assert.equal(dom.studioCheckbox.checked, true);
    assert.equal(dom.storage.get('listen.studio'), 'on');
    assert.equal(dom.studioSetup.hidden, false);
    assert.equal(dom.prefs.open, true);
    assert.equal(dom.settingsButton.getAttribute('aria-expanded'), 'true');
    assert.equal(dom.getFocused(), dom.studioLink);
    assert.equal(dom.pillText.textContent, 'Studio · Set link');
    assert.equal(dom.pill.getAttribute('aria-pressed'), 'true');
    assert.equal(calls.length, 0);

    // Pasting or clicking Connect with quoted link strips quotes and starts Starting… then Ready
    dom.studioLink.value = ' "https://helper.example/#secret" ';
    dom.clickConnect();
    await settle();
    assert.equal(dom.studioLink.value, 'https://helper.example/#secret');
    assert.equal(calls[0], 'POST /start');
    assert.equal(dom.pillText.textContent, 'Studio · Starting…');
    assert.equal(dom.pill.classList.contains('is-starting'), true);

    // Show / Hide toggle reveals and re-masks the studio link
    dom.clickToggleVisibility();
    assert.equal(dom.studioLink.type, 'text');
    assert.equal(dom.studioLinkToggle.textContent, 'Hide');
    dom.clickToggleVisibility();
    assert.equal(dom.studioLink.type, 'password');
    assert.equal(dom.studioLinkToggle.textContent, 'Show');

    ready = true;
    t.mock.timers.tick(3000);
    await settle();
    assert.equal(dom.studio.state, 'ready');
    assert.equal(dom.pillText.textContent, 'Studio · 2/2');
    assert.equal(dom.pill.classList.contains('is-ready'), true);
  } finally {
    dom.cleanup();
  }
});

test('clicking Studio voice when off WITH saved link one-tap activates without opening Settings, then opens Settings / turns off cleanly', async () => {
  const calls = [];
  const dom = mountHeaderStudioDom({
    savedLink: 'https://helper.example/#savedkey',
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(`${init.method} ${path}`);
      if (path === '/line') return { status: 200, json: async () => ({}), arrayBuffer: async () => makeWav() };
      return { status: 200, json: async () => ({ state: 'ready' }) };
    },
  });

  try {
    assert.equal(dom.studioCheckbox.checked, false);
    assert.equal(dom.pillText.textContent, 'Studio voice');

    // 1. One-tap activate with saved link -> does NOT open Settings, warms up Studio immediately
    dom.triggerClick();
    assert.equal(dom.studioCheckbox.checked, true);
    assert.equal(dom.prefs.open, false);
    assert.equal(dom.getFocused(), null);
    await settle();
    assert.equal(calls[0], 'POST /start');
    assert.equal(dom.pillText.textContent, 'Studio · 2/2');
    assert.equal(dom.pill.classList.contains('is-ready'), true);

    // 2. Click while ready -> opens Settings and focuses #studio toggle
    dom.triggerClick();
    assert.equal(dom.prefs.open, true);
    assert.equal(dom.getFocused(), dom.studioCheckbox);

    // 3. Uncheck #studio -> returns header button to visible "Studio voice" off state
    dom.triggerUncheck();
    assert.equal(dom.pill.hidden, false);
    assert.equal(dom.pillText.textContent, 'Studio voice');
    assert.equal(dom.pill.getAttribute('aria-pressed'), 'false');
    assert.equal(dom.pill.classList.contains('is-off'), true);
  } finally {
    dom.cleanup();
  }
});

test('clicking Studio · Retry retries connection without opening Settings and recovers to Ready', async () => {
  let failStart = true;
  const dom = mountHeaderStudioDom({
    savedLink: 'https://helper.example/#retrykey',
    fetchImpl: async (url) => {
      if (failStart) throw new TypeError('network down');
      if (new URL(url).pathname === '/line') return { status: 200, json: async () => ({}), arrayBuffer: async () => makeWav() };
      return { status: 200, json: async () => ({ state: 'ready' }) };
    },
  });

  try {
    dom.triggerClick();
    await settle();
    assert.equal(dom.studio.state, 'error');
    assert.equal(dom.pillText.textContent, 'Studio · Retry');
    assert.equal(dom.pill.classList.contains('is-error'), true);
    assert.equal(dom.prefs.open, false);

    failStart = false;
    dom.triggerClick();
    await settle();
    assert.equal(dom.prefs.open, false, 'retrying from header button does not open Settings');
    assert.equal(dom.studio.state, 'ready');
    assert.equal(dom.pillText.textContent, 'Studio · 2/2');
    assert.equal(dom.pill.classList.contains('is-ready'), true);
  } finally {
    dom.cleanup();
  }
});

test('clicking Studio button while ON and unset opens Settings and focuses link field', () => {
  const dom = mountHeaderStudioDom();
  try {
    dom.triggerChange();
    dom.prefs.open = false;
    dom.clearFocused();

    assert.equal(dom.studio.state, 'unset');
    assert.equal(dom.pillText.textContent, 'Studio · Set link');

    dom.triggerClick();
    assert.equal(dom.prefs.open, true);
    assert.equal(dom.getFocused(), dom.studioLink);
  } finally {
    dom.cleanup();
  }
});

test('clicking Studio button while ON and starting opens Settings and focuses toggle', async () => {
  const dom = mountHeaderStudioDom({
    savedLink: 'https://helper.example/#k',
    fetchImpl: async () => ({ status: 200, json: async () => ({ state: 'starting' }) }),
  });
  try {
    dom.triggerClick();
    await settle();
    assert.equal(dom.studio.state, 'starting');
    assert.equal(dom.pillText.textContent, 'Studio · Starting…');

    dom.prefs.open = false;
    dom.clearFocused();
    dom.triggerClick();
    assert.equal(dom.prefs.open, true);
    assert.equal(dom.getFocused(), dom.studioCheckbox);
  } finally {
    dom.cleanup();
  }
});
