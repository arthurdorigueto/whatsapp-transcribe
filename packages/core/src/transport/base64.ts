/**
 * Base64 codec used by every extension-messaging hop.
 *
 * Chrome and Firefox serialize `runtime` messages as JSON, so `ArrayBuffer`
 * and `Uint8Array` do not survive; base64 strings do. Implemented by hand
 * (instead of `btoa`/`Buffer`) so it behaves identically in the page, workers,
 * the offscreen document and Node tests.
 */

import { AppError } from '../errors';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const ENCODE: readonly string[] = ALPHABET.split('');

const DECODE = (() => {
  const table = new Uint8Array(128).fill(255);
  for (let i = 0; i < ALPHABET.length; i += 1) {
    table[ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let index = 0;

  for (; index + 2 < bytes.length; index += 3) {
    const a = bytes[index]!;
    const b = bytes[index + 1]!;
    const c = bytes[index + 2]!;
    const triple = (a << 16) | (b << 8) | c;
    parts.push(
      ENCODE[(triple >> 18) & 0x3f]!,
      ENCODE[(triple >> 12) & 0x3f]!,
      ENCODE[(triple >> 6) & 0x3f]!,
      ENCODE[triple & 0x3f]!,
    );
  }

  const remaining = bytes.length - index;
  if (remaining === 1) {
    const a = bytes[index]!;
    const triple = a << 16;
    parts.push(ENCODE[(triple >> 18) & 0x3f]!, ENCODE[(triple >> 12) & 0x3f]!, '==');
  } else if (remaining === 2) {
    const a = bytes[index]!;
    const b = bytes[index + 1]!;
    const triple = (a << 16) | (b << 8);
    parts.push(
      ENCODE[(triple >> 18) & 0x3f]!,
      ENCODE[(triple >> 12) & 0x3f]!,
      ENCODE[(triple >> 6) & 0x3f]!,
      '=',
    );
  }

  return parts.join('');
}

export function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/[\s\r\n]+/g, '');
  if (clean.length % 4 !== 0) {
    throw new AppError('invalid_request', 'Invalid base64 payload: length is not a multiple of 4');
  }

  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;

  const bytes = new Uint8Array((clean.length / 4) * 3 - padding);
  let out = 0;

  for (let index = 0; index < clean.length; index += 4) {
    const c0 = decodeChar(clean, index);
    const c1 = decodeChar(clean, index + 1);
    const c2 = clean[index + 2] === '=' ? 0 : decodeChar(clean, index + 2);
    const c3 = clean[index + 3] === '=' ? 0 : decodeChar(clean, index + 3);

    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (out < bytes.length) bytes[out++] = (triple >> 16) & 0xff;
    if (out < bytes.length) bytes[out++] = (triple >> 8) & 0xff;
    if (out < bytes.length) bytes[out++] = triple & 0xff;
  }

  return bytes;
}

function decodeChar(value: string, index: number): number {
  const code = value.charCodeAt(index);
  const decoded = code < 128 ? DECODE[code]! : 255;
  if (decoded === 255) {
    throw new AppError('invalid_request', `Invalid base64 payload: unexpected character at ${index}`);
  }
  return decoded;
}

/** Approximate encoded size, useful to budget uploads before encoding. */
export function base64Length(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}