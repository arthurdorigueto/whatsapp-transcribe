import { describe, expect, it } from 'vitest';
import {
  BRIDGE_SOURCE,
  BRIDGE_VERSION,
  parseAudioReadParams,
  parseBlobCaptureParams,
  parseChatsListParams,
  parseEnvelope,
  parseMessagesListParams,
} from './protocol';

const base = { s: BRIDGE_SOURCE, v: BRIDGE_VERSION, id: 'page-1', kind: 'req' } as const;

describe('bridge protocol validation', () => {
  it('accepts a well formed request from the other world', () => {
    expect(
      parseEnvelope({ ...base, from: 'page', method: 'ping', params: {} }),
    ).toMatchObject({ kind: 'req', method: 'ping' });
  });

  it('drops foreign, stale and malformed envelopes', () => {
    expect(parseEnvelope(null)).toBeNull();
    expect(parseEnvelope({ ...base, s: 'evil', from: 'page', method: 'ping' })).toBeNull();
    expect(parseEnvelope({ ...base, v: 99, from: 'page', method: 'ping' })).toBeNull();
    expect(parseEnvelope({ ...base, from: 'popup', method: 'ping' })).toBeNull();
    expect(parseEnvelope({ ...base, from: 'page', method: 'eval' })).toBeNull();
    expect(parseEnvelope({ ...base, from: 'page', method: 'ping', id: '../../x' })).toBeNull();
  });

  it('validates and clamps parameters before a handler sees them', () => {
    expect(parseMessagesListParams({ chatId: '123@c.us', maxMessages: 999_999 })).toMatchObject({
      chatId: '123@c.us',
      maxMessages: 10_000,
    });
    expect(() => parseMessagesListParams({ maxMessages: -1 })).toThrow(/maxMessages/);
    expect(() => parseMessagesListParams({ maxMessages: '10' })).toThrow(/maxMessages/);
    expect(parseAudioReadParams({ messageId: 'ABC', timeoutMs: 1 })).toMatchObject({ timeoutMs: 1_000 });
    expect(() => parseAudioReadParams({ messageId: '<script>' })).toThrow(/messageId/);
    expect(parseBlobCaptureParams({ dataId: 'ABC', timeoutMs: 99_999 })).toMatchObject({ timeoutMs: 30_000 });
    expect(() => parseBlobCaptureParams({})).toThrow(/dataId/);
  });

  it('validates the chat list and windowed message parameters', () => {
    expect(parseChatsListParams(undefined)).toEqual({});
    expect(parseChatsListParams({ sinceMs: 5.9, limit: 99_999 })).toEqual({ sinceMs: 5, limit: 2_000 });
    expect(() => parseChatsListParams({ sinceMs: -1 })).toThrow(/sinceMs/);
    expect(() => parseChatsListParams({ limit: 0 })).toThrow(/limit/);
    expect(parseMessagesListParams({ chatId: '1@c.us', sinceMs: 10, localOnly: true })).toMatchObject({
      sinceMs: 10,
      localOnly: true,
    });
    expect(() => parseMessagesListParams({ localOnly: 'yes' })).toThrow(/localOnly/);
  });
});
