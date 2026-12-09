import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Sha256, sha256Hex } from './sha256.js';

describe('Sha256', () => {
  it.each([
    ['empty', '', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [
      '448-bit NIST message',
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    ],
  ])('matches the NIST vector for %s', (_label, input, expected) => {
    expect(sha256Hex(new TextEncoder().encode(input))).toBe(expected);
  });

  it('hashes data split at awkward boundaries exactly like one-shot hashing', () => {
    const data = randomBytes(5000);
    const oneShot = createHash('sha256').update(data).digest('hex');

    for (const splits of [[0, 1, 63, 64, 65], [1, 127, 128, 129], [3, 55, 56, 57, 119, 120]]) {
      const hasher = new Sha256();
      let offset = 0;
      for (const end of splits) {
        hasher.update(new Uint8Array(data.subarray(offset, end)));
        offset = end;
      }
      hasher.update(new Uint8Array(data.subarray(offset)));
      expect(hasher.hexDigest()).toBe(oneShot);
    }
  });

  it('matches Node for many random lengths', () => {
    for (let length = 0; length <= 300; length += 1) {
      const data = randomBytes(length);
      expect(sha256Hex(new Uint8Array(data))).toBe(
        createHash('sha256').update(data).digest('hex'),
      );
    }
  });

  it('handles a multi-block message', () => {
    const data = randomBytes(1_000_000);
    expect(sha256Hex(new Uint8Array(data))).toBe(createHash('sha256').update(data).digest('hex'));
  });

  it('rejects reuse after digest', () => {
    const hasher = new Sha256().update(new Uint8Array([1]));
    hasher.digest();
    expect(() => hasher.update(new Uint8Array([2]))).toThrow(/update\(\) after digest/);
    expect(() => hasher.digest()).toThrow(/digest\(\) called twice/);
  });
});