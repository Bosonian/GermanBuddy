// Always-visible header button/pill for activating and checking Studio voice.

const VARIANT_CLASSES = ['is-off', 'is-ready', 'is-starting', 'is-error', 'is-idle'];

/** Strips surrounding whitespace and accidental quotes from a pasted Studio link. */
export function cleanStudioLink(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^["']|["']$/g, '');
}

/** Returns a clear, specific status message when a Studio link is empty or invalid. */
export function studioUnsetMessage(raw, parseLink) {
  const cleaned = cleanStudioLink(raw);
  if (!cleaned) return 'Paste your studio link (https://…#key) to use the studio voice.';
  if (parseLink(cleaned)) return 'This link is missing the #key part at the end. Copy the full link (https://…#key) from your studio helper.';
  return 'That doesn’t look like a valid studio link. It should start with https:// and end with #key.';
}

/**
 * Computes the label, visual state variant, pressed state, tooltip, and intended
 * click action for the header Studio voice button.
 */
export function studioButtonState({ on, state, note = '', made = 0, total = 0 }) {
  if (!on) {
    return {
      text: 'Studio voice',
      variant: 'off',
      pressed: false,
      title: 'Activate Studio voice',
      action: 'activate',
    };
  }
  const trouble = state === 'error' || (state === 'ready' && Boolean(note));
  if (trouble) {
    return {
      text: 'Studio · Retry',
      variant: 'error',
      pressed: true,
      title: 'Retry Studio voice connection',
      action: 'retry',
    };
  }
  if (state === 'ready') {
    return {
      text: made ? `Studio · ${made}/${total}` : 'Studio · Ready',
      variant: 'ready',
      pressed: true,
      title: 'Open Studio voice settings',
      action: 'settings',
    };
  }
  if (state === 'starting') {
    return {
      text: 'Studio · Starting…',
      variant: 'starting',
      pressed: true,
      title: 'Open Studio voice settings',
      action: 'settings',
    };
  }
  if (state === 'unset') {
    return {
      text: 'Studio · Set link',
      variant: 'idle',
      pressed: true,
      title: 'Paste your studio link in Settings',
      action: 'link',
    };
  }
  return {
    text: 'Studio · Idle',
    variant: 'idle',
    pressed: true,
    title: 'Start Studio voice',
    action: 'retry',
  };
}

/**
 * Updates the header Studio button's visibility, ARIA pressed attribute,
 * variant classes, tooltip, and text label.
 */
export function syncStudioButton(button, textEl, info) {
  const view = studioButtonState(info);
  button.hidden = false;
  button.setAttribute('aria-pressed', String(view.pressed));
  button.title = view.title;
  const activeClass = `is-${view.variant}`;
  for (const cls of VARIANT_CLASSES) {
    button.classList.toggle(cls, cls === activeClass);
  }
  if (textEl && textEl.textContent !== view.text) {
    textEl.textContent = view.text;
  }
  return view;
}

/**
 * Handles clicks on the header Studio button:
 * - Off -> activates Studio voice; opens Settings at link field if no link is set yet.
 * - Error / idle / ready with note -> retries connection without opening Settings.
 * - Unset / starting / ready -> opens Settings at the appropriate field.
 */
export function handleStudioButtonClick({ on, studio, activate, openSettings }) {
  if (!on) {
    activate();
    if (studio.state === 'unset') {
      openSettings('link');
      return 'activate-and-link';
    }
    return 'activated';
  }
  if (studio.state === 'error' || studio.state === 'idle' || (studio.state === 'ready' && studio.note)) {
    studio.retry();
    return 'retry';
  }
  const target = studio.state === 'unset' ? 'link' : 'toggle';
  openSettings(target);
  return target === 'link' ? 'open-link' : 'open-settings';
}
