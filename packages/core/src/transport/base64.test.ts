import { describe, expect, it } from 'vitest';
import { AppError } from '../errors';
import { base64ToBytes, base64Length, bytesToBase64 } from './base64';

describe('base64', () => {
  it('round-trips every length from 0 to 32 bytes', () => {
    for (let length = 0; length <= 32; length += 1) {
      const input = new Uint8Array(length);
      for (let index = 0; index < length; index += 1) input[index] = (index * 37 + length) % 256;
      expect(base64ToBytes(bytesToBase64(input))).toEqual(input);
    }
  });

  it('round-trips random-looking binary data larger than one chunk', () => {
    const input = new Uint8Array(200_000);
    for (let index = 0; index < input.length; index += 1) input[index] = (index * 131 + 17) % 256;
    expect(base64ToBytes(bytesToBase64(input))).toEqual(input);
  });

  it('matches the platform encoder', () => {
    const input = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(bytesToBase64(input)).toBe(Buffer.from(input).toString('base64'));
  });

  it('ignores whitespace and is tolerant of padding', () => {
    expect(base64ToBytes('aGVs\nbG8=')).toEqual(new TextEncoder().encode('hello'));
    expect(base64ToBytes('')).toEqual(new Uint8Array(0));
  });

  it('rejects malformed payloads', () => {
    expect(() => base64ToBytes('abc')).toThrow(AppError);
    expect(() => base64ToBytes('ab$d')).toThrow(/unexpected character/);
  });

  it('predicts the encoded length', () => {
    expect(base64Length(0)).toBe(0);
    expect(base64Length(1)).toBe(4);
    expect(base64Length(3)).toBe(4);
    expect(base64Length(4)).toBe(8);
  });
});