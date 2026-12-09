import { describe, expect, it } from 'vitest';
import { AppError } from '../errors';
import { AudioUploadAssembler, encodeAudioChunks } from './chunking';

const sample = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) bytes[index] = (index * 7) % 256;
  return bytes;
};

describe('encodeAudioChunks', () => {
  it('splits into frames and marks the total', () => {
    const encoded = encodeAudioChunks(sample(10), 4);
    expect(encoded.totalChunks).toBe(3);
    expect(encoded.chunks.map((chunk) => chunk.index)).toEqual([0, 1, 2]);
    expect(encoded.chunks.every((chunk) => chunk.totalChunks === 3)).toBe(true);
  });

  it('emits one empty frame for empty audio', () => {
    const encoded = encodeAudioChunks(new Uint8Array(0), 4);
    expect(encoded.totalChunks).toBe(1);
    expect(encoded.chunks).toHaveLength(1);
  });

  it('rejects invalid chunk sizes', () => {
    expect(() => encodeAudioChunks(sample(1), 0)).toThrow(AppError);
    expect(() => encodeAudioChunks(sample(1), 1.5)).toThrow(AppError);
  });
});

describe('AudioUploadAssembler', () => {
  const roundTrip = (bytes: Uint8Array, chunkSize: number) => {
    const encoded = encodeAudioChunks(bytes, chunkSize);
    const assembler = new AudioUploadAssembler({
      byteLength: bytes.length,
      totalChunks: encoded.totalChunks,
    });
    for (const chunk of encoded.chunks) assembler.add(chunk);
    return assembler.finish();
  };

  it('reassembles the original bytes', () => {
    expect(roundTrip(sample(10), 4)).toEqual(sample(10));
    expect(roundTrip(new Uint8Array(0), 4)).toEqual(new Uint8Array(0));
  });

  it('accepts out-of-order frames', () => {
    const encoded = encodeAudioChunks(sample(10), 4);
    const assembler = new AudioUploadAssembler({ byteLength: 10, totalChunks: 3 });
    assembler.add(encoded.chunks[2]!);
    assembler.add(encoded.chunks[0]!);
    assembler.add(encoded.chunks[1]!);
    expect(assembler.finish()).toEqual(sample(10));
  });

  it('requires every frame before finishing', () => {
    const encoded = encodeAudioChunks(sample(10), 4);
    const assembler = new AudioUploadAssembler({ byteLength: 10, totalChunks: 3 });
    assembler.add(encoded.chunks[0]!);
    expect(() => assembler.finish()).toThrow(/Incomplete upload/);
  });

  it('rejects duplicate and out-of-range frames', () => {
    const encoded = encodeAudioChunks(sample(10), 4);
    const assembler = new AudioUploadAssembler({ byteLength: 10, totalChunks: 3 });
    assembler.add(encoded.chunks[0]!);
    expect(() => assembler.add(encoded.chunks[0]!)).toThrow(/already received/);
    expect(() => assembler.add({ index: 9, totalChunks: 3, dataBase64: '' })).toThrow(/out of range/);
  });

  it('rejects frames that exceed the declared size', () => {
    const assembler = new AudioUploadAssembler({ byteLength: 2, totalChunks: 1 });
    expect(() =>
      assembler.add({ index: 0, totalChunks: 1, dataBase64: Buffer.from('abc').toString('base64') }),
    ).toThrow(/exceeds/);
  });
});