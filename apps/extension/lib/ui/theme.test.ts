import { describe, expect, it } from 'vitest';
import {
  isThemePreference,
  loadThemePreference,
  nextTheme,
  saveThemePreference,
  themeButtonLabel,
  themeButtonTitle,
} from './theme';

function memoryStorage(initial: string | null = null) {
  let value = initial;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      value = next;
    },
    current: () => value,
  };
}

describe('theme preference', () => {
  it('validates values', () => {
    expect(isThemePreference('auto')).toBe(true);
    expect(isThemePreference('light')).toBe(true);
    expect(isThemePreference('dark')).toBe(true);
    expect(isThemePreference('system')).toBe(false);
  });

  it('cycles auto -> light -> dark -> auto', () => {
    expect(nextTheme('auto')).toBe('light');
    expect(nextTheme('light')).toBe('dark');
    expect(nextTheme('dark')).toBe('auto');
  });

  it('is icon-only (no visible word) and names the theme in use in its title', () => {
    for (const preference of ['auto', 'light', 'dark'] as const) {
      expect(themeButtonLabel(preference)).toMatch(/^\S$/u);
    }
    expect(themeButtonTitle('auto')).toBe('Tema: automático');
    expect(themeButtonTitle('light')).toBe('Tema: claro');
    expect(themeButtonTitle('dark')).toBe('Tema: escuro');
  });

  it('round-trips through storage and ignores junk', () => {
    const storage = memoryStorage();
    saveThemePreference('dark', storage);
    expect(loadThemePreference(storage)).toBe('dark');
    storage.setItem('k', 'sepia');
    expect(loadThemePreference(storage)).toBe('auto');
    expect(loadThemePreference(null)).toBe('auto');
  });
});
