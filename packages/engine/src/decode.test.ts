import { describe, expect, it, vi } from 'vitest';
import { MAX_AUDIO_BYTES } from '@whatsapp-transcribe/core';
import { decodeToMono16k } from './decode.js';

interface FakeDecoded {
  readonly channels: Float32Array[];
  readonly sampleRate: number;
}

/**
 * Minimal `OfflineAudioContext` stand-in: the first context (length 1) decodes,
 * the second one downmixes and returns exactly the requested length.
 */
function fakeContexts(decoded: FakeDecoded | (() => never)) {
  const calls: Array<{ channels: number; length: number; sampleRate: number }> = [];
  const factory = (channels: number, length: number, sampleRate: number): OfflineAudioContext => {
    calls.push({ channels, length, sampleRate });
    if (length === 1) {
      return {
        decodeAudioData: async () => {
          if (typeof decoded === 'function') decoded();
          const buffer = decoded as FakeDecoded;
          return {
            length: buffer.channels[0]?.length ?? 0,
            duration: (buffer.channels[0]?.length ?? 0) / buffer.sampleRate,
            sampleRate: buffer.sampleRate,
            numberOfChannels: buffer.channels.length,
            getChannelData: (index: number) => buffer.channels[index],
          };
        },
      } as unknown as OfflineAudioContext;
    }
    let source: AudioBuffer | null = null;
    return {
      createBufferSource: () => ({
        set buffer(value: AudioBuffer) {
          source = value;
        },
        connect: vi.fn(),
        start: vi.fn(),
      }),
      destination: {},
      startRendering: async () => {
        // Mirror the mono mixdown rule: average every channel of the buffer
        // that `decodeToMono16k` handed to the source node.
        const mix = new Float32Array(length);
        const buffer = source;
        if (buffer !== null) {
          for (let index = 0; index < buffer.numberOfChannels; index += 1) {
            const channel = buffer.getChannelData(index);
            for (let i = 0; i < length && i < channel.length; i += 1) {
              mix[i] = (mix[i] ?? 0) + (channel[i] ?? 0) / buffer.numberOfChannels;
            }
          }
        }
        return {
          length,
          duration: length / sampleRate,
          getChannelData: () => mix,
        };
      },
    } as unknown as OfflineAudioContext;
  };
  return { factory, calls };
}

function blob(bytes: Uint8Array | number, type = 'audio/ogg; codecs=opus'): Blob {
  if (typeof bytes === 'number') {
    return {
      size: bytes,
      type,
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Blob;
  }
  // TS 5.7 types `Uint8Array` as `Uint8Array<ArrayBufferLike>`, which is no
  // longer assignable to `BlobPart` even though it is valid at runtime.
  return new Blob([bytes as unknown as BlobPart], { type });
}

describe('decodeToMono16k', () => {
  it('downmixes stereo and returns the requested length at 16 kHz', async () => {
    const left = new Float32Array(8_000).fill(0.5);
    const right = new Float32Array(8_000).fill(-0.5);
    const { factory, calls } = fakeContexts({ channels: [left, right], sampleRate: 16_000 });

    const result = await decodeToMono16k(blob(new Uint8Array(128)), { contextFactory: factory });

    expect(result.sampleRate).toBe(16_000);
    expect(result.samples).toHaveLength(8_000);
    expect(result.durationMs).toBe(500);
    expect(result.samples[0]).toBe(0);
    expect(calls).toEqual([
      { channels: 1, length: 1, sampleRate: 16_000 },
      { channels: 1, length: 8_000, sampleRate: 16_000 },
    ]);
  });

  it('honours a custom target sample rate', async () => {
    const mono = new Float32Array(48_000).fill(0.25);
    const { factory } = fakeContexts({ channels: [mono], sampleRate: 48_000 });

    const result = await decodeToMono16k(blob(new Uint8Array(64)), {
      targetSampleRate: 16_000,
      contextFactory: factory,
    });

    expect(result.sampleRate).toBe(16_000);
    expect(result.samples).toHaveLength(16_000);
    expect(result.durationMs).toBe(1_000);
  });

  it('rejects empty, oversized and clearly non-audio blobs', async () => {
    await expect(decodeToMono16k(blob(0))).rejects.toMatchObject({ code: 'unsupported_audio' });
    await expect(decodeToMono16k(blob(MAX_AUDIO_BYTES + 1))).rejects.toMatchObject({
      code: 'unsupported_audio',
    });
    await expect(decodeToMono16k(blob(10, 'image/png'))).rejects.toMatchObject({
      code: 'unsupported_audio',
    });
  });

  it('maps a decoder failure to audio_decode_failed', async () => {
    const { factory } = fakeContexts(() => {
      throw new Error('EncodingError');
    });
    await expect(
      decodeToMono16k(blob(new Uint8Array(64)), { contextFactory: factory }),
    ).rejects.toMatchObject({ code: 'audio_decode_failed' });
  });

  it('does not start decoding when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { factory, calls } = fakeContexts({ channels: [new Float32Array(1)], sampleRate: 16_000 });
    await expect(
      decodeToMono16k(blob(new Uint8Array(64)), { signal: controller.signal, contextFactory: factory }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(calls).toHaveLength(0);
  });
});