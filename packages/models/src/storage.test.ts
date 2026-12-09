import { describe, expect, it } from 'vitest';
import { AppError } from '@whatsapp-transcribe/core';
import { createOpfsFileSystem, joinKey, splitKey } from './storage.js';

describe('splitKey', () => {
  it('splits safe nested paths', () => {
    expect(splitKey('')).toEqual([]);
    expect(splitKey('models/whisper-tiny/data')).toEqual(['models', 'whisper-tiny', 'data']);
    expect(splitKey('a.b_c-d/Q8_0.gguf')).toEqual(['a.b_c-d', 'Q8_0.gguf']);
  });

  it.each(['..', '../x', 'a/../b', '.', 'a/./b', 'a//b', 'a/', '/a', 'a b', 'a\\b', 'a%2fb'])(
    'rejects traversal or unsafe key %s',
    (key) => {
      expect(() => splitKey(key)).toThrow(AppError);
    },
  );

  it('joins non-empty parts', () => {
    expect(joinKey('a', 'b', 'c')).toBe('a/b/c');
    expect(joinKey('', 'a', '', 'b')).toBe('a/b');
  });

  it('rejects an unsafe OPFS root name at construction', () => {
    expect(() => createOpfsFileSystem('../models')).toThrow(AppError);
    expect(() => createOpfsFileSystem('a/b')).toThrow(AppError);
  });
});