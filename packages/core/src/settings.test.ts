import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTO_TRANSCRIBE_WINDOW_HOURS,
  DEFAULT_SETTINGS,
  MAX_AUTO_TRANSCRIBE_WINDOW_HOURS,
  MIN_AUTO_TRANSCRIBE_WINDOW_HOURS,
  SETTINGS_KEY,
  isAutoTranscribe,
  normalizeAutoTranscribe,
  normalizeWindowHours,
  withDefaultSettings,
} from './settings';

describe('settings defaults', () => {
  it('starts automatic on the last day, newest first and grouped by conversation', () => {
    const settings = withDefaultSettings(undefined);
    expect(settings).toEqual(DEFAULT_SETTINGS);
    expect(isAutoTranscribe(settings.autoTranscribe)).toBe(true);
    expect(settings.autoTranscribeWindowHours).toBe(DEFAULT_AUTO_TRANSCRIBE_WINDOW_HOURS);
    expect(DEFAULT_AUTO_TRANSCRIBE_WINDOW_HOURS).toBe(24);
    expect(settings.autoTranscribeAllChats).toBe(true);
    expect(settings.transcriptsOrder).toBe('newest');
    expect(settings.transcriptsGroupBy).toBe('chat');
    expect(SETTINGS_KEY).toBe('wts:settings');
  });

  it('migrates the old boolean: true meant automatic, false meant manual', () => {
    expect(withDefaultSettings({ autoTranscribe: true as never }).autoTranscribe).toBe('auto');
    expect(withDefaultSettings({ autoTranscribe: false as never }).autoTranscribe).toBe('manual');
    expect(normalizeAutoTranscribe(false)).toBe('manual');
    expect(normalizeAutoTranscribe(true)).toBe('auto');
  });

  it('keeps manual and auto as stored', () => {
    expect(normalizeAutoTranscribe('manual')).toBe('manual');
    expect(normalizeAutoTranscribe('auto')).toBe('auto');
  });

  it('migrates the window/visible spellings of an intermediate build to auto', () => {
    expect(normalizeAutoTranscribe('window')).toBe('auto');
    expect(normalizeAutoTranscribe('visible')).toBe('auto');
    expect(withDefaultSettings({ autoTranscribe: 'window' as never }).autoTranscribe).toBe('auto');
    expect(withDefaultSettings({ autoTranscribe: 'visible' as never }).autoTranscribe).toBe('auto');
  });

  it('falls back to the default (auto) for anything else', () => {
    expect(DEFAULT_SETTINGS.autoTranscribe).toBe('auto');
    expect(normalizeAutoTranscribe('recent')).toBe('auto');
    expect(normalizeAutoTranscribe(undefined)).toBe('auto');
    expect(normalizeAutoTranscribe(1)).toBe('auto');
  });

  it('treats only manual as not automatic', () => {
    expect(isAutoTranscribe('manual')).toBe(false);
    expect(isAutoTranscribe('auto')).toBe(true);
  });
});

describe('automatic window', () => {
  it('defaults to a day when the stored value is missing or invalid', () => {
    expect(withDefaultSettings({}).autoTranscribeWindowHours).toBe(24);
    expect(normalizeWindowHours(undefined)).toBe(24);
    expect(normalizeWindowHours(Number.NaN)).toBe(24);
    expect(normalizeWindowHours('48')).toBe(24);
  });

  it('clamps to the supported range and rounds fractions', () => {
    expect(normalizeWindowHours(0)).toBe(MIN_AUTO_TRANSCRIBE_WINDOW_HOURS);
    expect(normalizeWindowHours(-5)).toBe(MIN_AUTO_TRANSCRIBE_WINDOW_HOURS);
    expect(normalizeWindowHours(5_000)).toBe(MAX_AUTO_TRANSCRIBE_WINDOW_HOURS);
    expect(normalizeWindowHours(6.4)).toBe(6);
    expect(withDefaultSettings({ autoTranscribeWindowHours: 0 }).autoTranscribeWindowHours).toBe(1);
  });
});

describe('stored values', () => {
  it('drops unknown order/grouping values', () => {
    const settings = withDefaultSettings({
      transcriptsOrder: 'shuffled' as never,
      transcriptsGroupBy: 'mood' as never,
    });
    expect(settings.transcriptsOrder).toBe('newest');
    expect(settings.transcriptsGroupBy).toBe('chat');
  });

  it('turns all conversations on by default but keeps a stored choice as stored', () => {
    expect(withDefaultSettings({}).autoTranscribeAllChats).toBe(true);
    expect(withDefaultSettings(null).autoTranscribeAllChats).toBe(true);
    expect(withDefaultSettings({ autoTranscribeAllChats: false }).autoTranscribeAllChats).toBe(false);
    expect(withDefaultSettings({ autoTranscribeAllChats: true }).autoTranscribeAllChats).toBe(true);
    // Settings saved by an older build, without the field, get the new default.
    expect(withDefaultSettings({ autoTranscribe: 'manual', keepHistory: false }).autoTranscribeAllChats).toBe(true);
    // Junk is not a stored choice.
    expect(withDefaultSettings({ autoTranscribeAllChats: 'no' as never }).autoTranscribeAllChats).toBe(true);
  });

  it('keeps valid stored values and ignores unknown keys', () => {
    const settings = withDefaultSettings({
      modelId: 'cohere-transcribe-2.0-nano',
      sourceLanguage: 'pt',
      autoTranscribe: 'manual',
      autoTranscribeWindowHours: 8,
      autoTranscribeAllChats: true,
      exportFormat: 'md',
      keepHistory: false,
      transcriptsOrder: 'oldest',
      transcriptsGroupBy: 'sender',
      somethingElse: 'ignored',
    } as never);
    expect(settings).toEqual({
      modelId: 'cohere-transcribe-2.0-nano',
      sourceLanguage: 'pt',
      autoTranscribe: 'manual',
      autoTranscribeWindowHours: 8,
      autoTranscribeAllChats: true,
      exportFormat: 'md',
      keepHistory: false,
      transcriptsOrder: 'oldest',
      transcriptsGroupBy: 'sender',
    });
  });

  it('treats an empty model id as no selection', () => {
    expect(withDefaultSettings({ modelId: '' }).modelId).toBeNull();
  });
});