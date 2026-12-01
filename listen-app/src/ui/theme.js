// Theme switcher helper for Hearshot: cycles auto -> light -> dark.

export const THEMES = ['auto', 'light', 'dark'];

const META = {
  auto: { text: 'Auto', title: 'Theme: Auto (follow system)' },
  light: { text: 'Light', title: 'Theme: Light' },
  dark: { text: 'Dark', title: 'Theme: Dark' },
};

/** Returns a valid theme string, falling back to 'auto'. */
export function normalizeTheme(value) {
  return THEMES.includes(value) ? value : 'auto';
}

/** Returns the next theme in the auto -> light -> dark -> auto cycle. */
export function nextTheme(current) {
  const idx = THEMES.indexOf(normalizeTheme(current));
  return THEMES[(idx + 1) % THEMES.length];
}

/** Returns short label and tooltip text for a theme value. */
export function themeLabel(theme) {
  return META[normalizeTheme(theme)];
}

/** Applies the theme to documentElement and updates the header toggle button. */
export function applyTheme(rootEl, buttonEl, theme) {
  const mode = normalizeTheme(theme);
  const { text, title } = themeLabel(mode);
  if (rootEl) {
    if (mode === 'auto') rootEl.removeAttribute('data-theme');
    else rootEl.setAttribute('data-theme', mode);
  }
  if (buttonEl) {
    buttonEl.setAttribute('data-theme', mode);
    buttonEl.setAttribute('aria-label', title);
    buttonEl.title = title;
    const textEl = buttonEl.querySelector?.('.theme-label');
    if (textEl && textEl.textContent !== text) textEl.textContent = text;
  }
  return mode;
}
