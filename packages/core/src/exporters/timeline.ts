/**
 * Subtitle timeline.
 *
 * Each voice note is an independent clip: the serializer concatenates them in
 * chronological order with {@link CLIP_GAP_MS} of silence in between, so the
 * resulting `.srt`/`.vtt` plays as one continuous transcript even though the
 * original messages were sent minutes apart. Within a record the model's
 * segments keep their relative offsets; a record without segments becomes one
 * cue spanning its duration.
 */

import type { TranscriptRecord } from '../types';
import {
  CLIP_GAP_MS,
  DEFAULT_CLIP_MS,
  MIN_CUE_MS,
  cueText,
  isEmptyText,
  senderLabel,
  sortRecords,
  validDuration,
} from './shared';

export interface SubtitleCue {
  readonly startMs: number;
  readonly endMs: number;
  /** Already includes the `Sender: ` prefix. */
  readonly text: string;
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** Builds the cumulative cue list shared by the SRT and VTT serializers. */
export function buildSubtitleCues(records: readonly TranscriptRecord[]): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  let cursor = 0;

  for (const record of sortRecords(records)) {
    const sender = cueText(senderLabel(record));
    const duration = validDuration(record.durationMs);
    const segments = record.segments.filter((segment) => !isEmptyText(segment.text));
    let clipSpan = 0;

    if (segments.length > 0) {
      for (const segment of segments) {
        const relativeStart = Math.max(0, finiteOr(segment.startMs, 0));
        const relativeEnd = Math.max(
          relativeStart + MIN_CUE_MS,
          finiteOr(segment.endMs, relativeStart + MIN_CUE_MS),
        );
        const startMs = cursor + relativeStart;
        const endMs = cursor + relativeEnd;
        cues.push({
          startMs,
          endMs,
          text: `${sender}: ${cueText(segment.text)}`,
        });
        clipSpan = Math.max(clipSpan, relativeEnd);
      }
    } else {
      const text = cueText(record.text);
      if (text.length > 0) {
        const span = duration ?? DEFAULT_CLIP_MS;
        cues.push({ startMs: cursor, endMs: cursor + span, text: `${sender}: ${text}` });
        clipSpan = Math.max(clipSpan, span);
      }
    }

    if (duration !== null) clipSpan = Math.max(clipSpan, duration);
    cursor += clipSpan + CLIP_GAP_MS;
  }

  return cues;
}