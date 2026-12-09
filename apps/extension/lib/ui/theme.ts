/**
 * Theme preference (auto / light / dark). This is a purely local UI preference,
 * not part of the `Settings` contract shared with the background.
 */

export type ThemePreference = 'auto' | 'light' | 'dark';

const STORAGE_KEY = 'wts:ui-theme';

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'auto' || value === 'light' || value === 'dark';
}

export function loadThemePreference(storage: Pick<Storage, 'getItem'> | null = safeStorage()): ThemePreference {
  try {
    const value = storage?.getItem(STORAGE_KEY);
    return isThemePreference(value) ? value : 'auto';
  } catch {
    return 'auto';
  }
}

export function saveThemePreference(
  preference: ThemePreference,
  storage: Pick<Storage, 'setItem'> | null = safeStorage(),
): void {
  try {
    storage?.setItem(STORAGE_KEY, preference);
  } catch {
    // Private mode may refuse storage; the theme stays for this document only.
  }
}

/** Applies the preference to `<html data-theme="...">`; `auto` removes it. */
export function applyTheme(preference: ThemePreference, root: HTMLElement = document.documentElement): void {
  if (preference === 'auto') root.removeAttribute('data-theme');
  else root.dataset.theme = preference;
}

export function nextTheme(preference: ThemePreference): ThemePreference {
  if (preference === 'auto') return 'light';
  if (preference === 'light') return 'dark';
  return 'auto';
}

const THEME_GLYPHS = { auto: '◐', light: '☀', dark: '☾' } as const;
const THEME_NAMES = { auto: 'automático', light: 'claro', dark: 'escuro' } as const;

/**
 * The button is icon-only (the header has no room for words). It shows the
 * theme currently in use, never the one a click would switch to; the words live
 * in `themeButtonTitle`, used as the tooltip and the accessible name.
 */
export function themeButtonLabel(preference: ThemePreference): string {
  return THEME_GLYPHS[preference];
}

export function themeButtonTitle(preference: ThemePreference): string {
  return `Tema: ${THEME_NAMES[preference]}`;
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}