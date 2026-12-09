import { describe, expect, it } from 'vitest';
import { baseMimeType, isSupportedAudioMimeType } from './audio';
import {
  DEFAULT_DUMP_MAX_VOICE_MESSAGES,
  MAX_DUMP_VOICE_MESSAGES,
  clampDumpMaxVoiceMessages,
  dumpFraction,
} from './contracts/dump';
import { PAGE_PORT_NAME } from './contracts/page-rpc';
import { UI_PORT_NAME } from './contracts/ui-rpc';
import { INFERENCE_PORT_NAME } from './contracts/inference-rpc';
import {
  ALLOWED_NETWORK_ORIGINS,
  CATALOG_ORIGINS,
  CATALOG_REFRESH_URL,
  MODEL_DOWNLOAD_ORIGINS,
} from './contracts/models';
import { AppError, deserializeError, serializeError } from './errors';
import { exportFileName, formatTimestamp, exportMimeType } from './export';
import { DEFAULT_SETTINGS, withDefaultSettings } from './settings';

describe('audio', () => {
  it('matches MIME types while ignoring parameters', () => {
    expect(isSupportedAudioMimeType('audio/ogg')).toBe(true);
    expect(isSupportedAudioMimeType('audio/ogg; codecs=opus')).toBe(true);
    expect(isSupportedAudioMimeType('AUDIO/WEBM;codecs=opus')).toBe(true);
    expect(isSupportedAudioMimeType('audio/flac')).toBe(false);
    expect(isSupportedAudioMimeType('')).toBe(false);
    expect(baseMimeType('audio/ogg; codecs=opus')).toBe('audio/ogg');
  });
});

describe('errors', () => {
  it('serializes AppError with code and details', () => {
    const error = new AppError('checksum_mismatch', 'bad hash', { details: { expected: 'aa' } });
    expect(serializeError(error)).toEqual({
      code: 'checksum_mismatch',
      message: 'bad hash',
      details: { expected: 'aa' },
    });
  });

  it('maps unknown values to internal errors', () => {
    expect(serializeError('boom')).toEqual({ code: 'internal', message: 'boom' });
    expect(serializeError(undefined)).toEqual({ code: 'internal', message: 'Unknown error' });
  });

  it('revives a serialized error', () => {
    const revived = deserializeError({ code: 'timeout', message: 'slow' });
    expect(revived).toBeInstanceOf(AppError);
    expect(revived.code).toBe('timeout');
  });
});

describe('export helpers', () => {
  it('formats timestamps for SRT and VTT', () => {
    expect(formatTimestamp(0)).toBe('00:00:00,000');
    expect(formatTimestamp(3_723_456)).toBe('01:02:03,456');
    expect(formatTimestamp(3_723_456, '.')).toBe('01:02:03.456');
    expect(formatTimestamp(-5)).toBe('00:00:00,000');
  });

  it('builds stable file names', () => {
    expect(exportFileName('srt', '2026-12-09T10:00:00.000Z')).toBe('whatsapp-transcricoes-2026-12-09.srt');
    expect(exportMimeType('json')).toContain('application/json');
  });
});

describe('settings', () => {
  it('fills defaults without dropping overrides', () => {
    expect(withDefaultSettings({ modelId: 'whisper-tiny' })).toEqual({
      ...DEFAULT_SETTINGS,
      modelId: 'whisper-tiny',
    });
    expect(withDefaultSettings(null)).toEqual(DEFAULT_SETTINGS);
  });
});

describe('network origins', () => {
  it('only allows Hugging Face for weights and jsDelivr for the catalog', () => {
    expect(MODEL_DOWNLOAD_ORIGINS).toEqual(['https://huggingface.co/*', 'https://*.hf.co/*']);
    expect(CATALOG_ORIGINS).toEqual(['https://cdn.jsdelivr.net/*']);
    expect(ALLOWED_NETWORK_ORIGINS).toEqual([...MODEL_DOWNLOAD_ORIGINS, ...CATALOG_ORIGINS]);
    expect(CATALOG_REFRESH_URL).toBe(
      'https://cdn.jsdelivr.net/npm/@handy-computer/models@latest/catalog.json',
    );
  });

  it('never reaches Handy\'s own paid mirror', () => {
    expect(ALLOWED_NETWORK_ORIGINS.join(' ')).not.toContain('handy.computer');
  });
});

describe('dump contract', () => {
  const base = {
    dumpId: 'd1',
    chatId: '5511999999999@c.us',
    chatTitle: 'Ada',
    state: 'running' as const,
    voiceMessagesFound: 4,
    processed: 1,
    transcribed: 1,
    failed: 0,
    startedAt: '2026-12-09T10:00:00.000Z',
    finishedAt: null,
  };

  it('clamps the requested limit into the allowed range', () => {
    expect(clampDumpMaxVoiceMessages(undefined)).toBe(DEFAULT_DUMP_MAX_VOICE_MESSAGES);
    expect(clampDumpMaxVoiceMessages(0)).toBe(1);
    expect(clampDumpMaxVoiceMessages(12.7)).toBe(12);
    expect(clampDumpMaxVoiceMessages(Number.NaN)).toBe(DEFAULT_DUMP_MAX_VOICE_MESSAGES);
    expect(clampDumpMaxVoiceMessages(MAX_DUMP_VOICE_MESSAGES * 2)).toBe(MAX_DUMP_VOICE_MESSAGES);
  });

  it('reports progress as a fraction once something is found', () => {
    expect(dumpFraction(base)).toBe(0.25);
    expect(dumpFraction({ ...base, voiceMessagesFound: 0, processed: 0 })).toBeNull();
    expect(dumpFraction({ ...base, voiceMessagesFound: 2, processed: 5 })).toBe(1);
  });
});

describe('port names', () => {
  it('keeps the three hops apart', () => {
    expect(new Set([PAGE_PORT_NAME, INFERENCE_PORT_NAME, UI_PORT_NAME]).size).toBe(3);
  });
});