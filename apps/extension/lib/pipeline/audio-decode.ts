/**
 * Audio decoding for the inference host.
 *
 * `@whatsapp-transcribe/engine` owns `decodeToMono16k`; until that lands, the
 * host falls back to a plain WebAudio decode so the pipeline is testable end to
 * end. Both produce 16 kHz mono `Float32Array`, which is all the engine
 * contract asks for.
 */

import { AppError, TARGET_SAMPLE_RATE } from '@whatsapp-transcribe/core';
import { decodeToMono16k } from '@whatsapp-transcribe/engine';

export interface DecodedAudio {
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly durationMs: number;
}

export type AudioDecodeFn = (blob: Blob) => Promise<DecodedAudio>;

export const decodeAudio: AudioDecodeFn = async (blob) => {
  try {
    const decoded = await decodeToMono16k(blob);
    return {
      samples: decoded.samples,
      sampleRate: decoded.sampleRate,
      durationMs: decoded.durationMs,
    };
  } catch (error) {
    if (error instanceof AppError && error.code === 'not_implemented') {
      return decodeWithWebAudio(blob);
    }
    throw error;
  }
};

/**
 * Decode + resample with `OfflineAudioContext` (no playback, no user gesture).
 * Channel mixing to mono happens when the source is connected to a 1-channel
 * destination.
 */
export async function decodeWithWebAudio(blob: Blob): Promise<DecodedAudio> {
  let encoded: ArrayBuffer;
  try {
    encoded = await blob.arrayBuffer();
  } catch (error) {
    throw new AppError('audio_decode_failed', 'Could not read the audio bytes', { cause: error });
  }

  try {
    const context = new OfflineAudioContext(1, 1, TARGET_SAMPLE_RATE);
    const buffer = await context.decodeAudioData(encoded);
    const frames = Math.max(1, Math.ceil(buffer.duration * TARGET_SAMPLE_RATE));
    const resampleContext = new OfflineAudioContext(1, frames, TARGET_SAMPLE_RATE);
    const source = resampleContext.createBufferSource();
    source.buffer = buffer;
    source.connect(resampleContext.destination);
    source.start();
    const rendered = await resampleContext.startRendering();
    return {
      samples: rendered.getChannelData(0),
      sampleRate: TARGET_SAMPLE_RATE,
      durationMs: Math.round(buffer.duration * 1000),
    };
  } catch (error) {
    throw new AppError('audio_decode_failed', 'The audio could not be decoded', { cause: error });
  }
}
