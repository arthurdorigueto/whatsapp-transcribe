/**
 * Audio decoding for the inference host.
 *
 * WhatsApp Web voice notes are `audio/ogg; codecs=opus` (sometimes webm/opus).
 * The engine wants 16 kHz mono Float32. WebAudio does both the codec and the
 * resampling: `decodeAudioData` decodes to the context rate, then a one-channel
 * `OfflineAudioContext` downmixes and fixes the exact length. This runs in the
 * offscreen document / background page (a service worker has no WebAudio).
 */

import {
  AppError,
  MAX_AUDIO_BYTES,
  TARGET_SAMPLE_RATE,
  baseMimeType,
} from '@whatsapp-transcribe/core';

export interface DecodedAudio {
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly durationMs: number;
}

export interface DecodeOptions {
  readonly targetSampleRate?: number;
  readonly signal?: AbortSignal;
  /** Test seam: injects a fake `OfflineAudioContext`. */
  readonly contextFactory?: (
    channels: number,
    length: number,
    sampleRate: number,
  ) => OfflineAudioContext;
}

const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 96_000;

export async function decodeToMono16k(
  blob: Blob,
  options: DecodeOptions = {},
): Promise<DecodedAudio> {
  const targetRate = options.targetSampleRate ?? TARGET_SAMPLE_RATE;
  if (!Number.isFinite(targetRate) || targetRate < MIN_SAMPLE_RATE || targetRate > MAX_SAMPLE_RATE) {
    throw new AppError('invalid_request', `Unsupported target sample rate: ${targetRate}`);
  }
  throwIfAborted(options.signal);

  if (blob.size === 0) {
    throw new AppError('unsupported_audio', 'O áudio da mensagem está vazio.');
  }
  if (blob.size > MAX_AUDIO_BYTES) {
    throw new AppError(
      'unsupported_audio',
      'O áudio da mensagem é grande demais para ser transcrito neste dispositivo.',
    );
  }
  // WhatsApp sometimes reports `application/octet-stream`; only reject MIME
  // types that are clearly not audio and let the decoder judge the rest.
  const mime = blob.type ? baseMimeType(blob.type) : '';
  if (mime && !mime.startsWith('audio/') && /^(image|text|font)\//.test(mime)) {
    throw new AppError('unsupported_audio', 'O arquivo da mensagem não é um áudio.');
  }

  let bytes: ArrayBuffer;
  try {
    bytes = await blob.arrayBuffer();
  } catch (error) {
    throw new AppError(
      'audio_decode_failed',
      'Não foi possível ler o áudio da mensagem. Tente novamente.',
      { cause: error },
    );
  }
  throwIfAborted(options.signal);

  const factory = options.contextFactory ?? defaultContextFactory();
  let decoded: AudioBuffer;
  try {
    // A 1-frame context is enough for decoding; the spec resamples the result
    // to the context's sample rate.
    decoded = await factory(1, 1, targetRate).decodeAudioData(bytes);
  } catch (error) {
    throw new AppError(
      'audio_decode_failed',
      'Não foi possível decodificar o áudio da mensagem. O formato pode não ser suportado ' +
        'por este navegador.',
      { cause: error },
    );
  }
  throwIfAborted(options.signal);

  if (decoded.length === 0) {
    throw new AppError('unsupported_audio', 'O áudio da mensagem está vazio.');
  }

  const targetLength = Math.max(1, Math.ceil(decoded.duration * targetRate));
  let samples: Float32Array;
  try {
    // Destination is mono: WebAudio downmixes stereo (and any other layout)
    // with the standard mixing rules, then resamples to `targetRate`.
    const render = factory(1, targetLength, targetRate);
    const source = render.createBufferSource();
    source.buffer = decoded;
    source.connect(render.destination);
    source.start(0);
    const rendered = await render.startRendering();
    const channel = rendered.getChannelData(0);
    samples =
      channel.length === targetLength
        ? channel
        : channel.length > targetLength
          ? channel.subarray(0, targetLength)
          : channel;
  } catch (error) {
    throw new AppError(
      'audio_decode_failed',
      'Não foi possível converter o áudio da mensagem para 16 kHz.',
      { cause: error },
    );
  }
  throwIfAborted(options.signal);

  if (samples.length === 0) {
    throw new AppError('unsupported_audio', 'O áudio da mensagem está vazio.');
  }

  return {
    samples,
    sampleRate: targetRate,
    durationMs: (samples.length / targetRate) * 1000,
  };
}

function defaultContextFactory(): NonNullable<DecodeOptions['contextFactory']> {
  return (channels, length, sampleRate) => {
    const Ctor = (globalThis as { OfflineAudioContext?: typeof OfflineAudioContext })
      .OfflineAudioContext;
    if (!Ctor) {
      throw new AppError(
        'audio_decode_failed',
        'Este navegador não oferece decodificação de áudio neste contexto.',
      );
    }
    return new Ctor(channels, length, sampleRate);
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new AppError('cancelled', 'A decodificação do áudio foi cancelada.');
  }
}