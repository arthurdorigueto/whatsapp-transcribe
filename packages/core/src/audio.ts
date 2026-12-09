/**
 * Audio contract.
 *
 * WhatsApp voice notes are OGG/Opus (or MP4/AAC on some clients). Every encoded
 * payload must become 16 kHz, mono, Float32 PCM before it reaches the engine.
 * The decoder lives in `@whatsapp-transcribe/engine` (it needs WebAudio or
 * WebCodecs) and the transport lives in {@link ./transport/chunking.ts}.
 */

export const TARGET_SAMPLE_RATE = 16_000;
export const TARGET_CHANNELS = 1;

/**
 * Raw bytes per transport frame. Base64 inflates this to ~87 KiB per message,
 * comfortably below extension message limits while keeping the number of
 * round-trips small for multi-minute voice notes.
 */
export const AUDIO_CHUNK_BYTES = 64 * 1024;

/** Hard cap for one voice note. WhatsApp caps recordings at 15 minutes of Opus. */
export const MAX_AUDIO_BYTES = 64 * 1024 * 1024;

/** Base MIME types we accept from WhatsApp and browsers (parameters ignored). */
export const SUPPORTED_AUDIO_MIME_TYPES: readonly string[] = [
  'audio/ogg',
  'audio/webm',
  'audio/mp4',
  'audio/aac',
  'audio/mpeg',
];

export interface PcmAudio {
  readonly sampleRate: typeof TARGET_SAMPLE_RATE;
  readonly channels: typeof TARGET_CHANNELS;
  /** Normalized `[-1, 1]` samples, `samples.length / channels` frames. */
  readonly samples: Float32Array;
}

export interface EncodedAudio {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

/** Implemented in `@whatsapp-transcribe/engine`. */
export interface AudioDecoder {
  decode(audio: EncodedAudio): Promise<PcmAudio>;
}

export function isSupportedAudioMimeType(mimeType: string): boolean {
  const base = baseMimeType(mimeType);
  return SUPPORTED_AUDIO_MIME_TYPES.includes(base);
}

/** `"audio/ogg; codecs=opus"` -> `"audio/ogg"`. Returns an empty string for empty input. */
export function baseMimeType(mimeType: string): string {
  const [base] = mimeType.toLowerCase().split(';', 1);
  return (base ?? '').trim();
}