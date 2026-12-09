import type { ExportDocument } from '../export';
import { formatTimestamp } from '../export';
import { buildSubtitleCues } from './timeline';
import { sortRecords } from './shared';

export function serializeSrt(document: ExportDocument): string {
  const cues = buildSubtitleCues(sortRecords(document.records));
  if (cues.length === 0) return '';

  const blocks = cues.map((cue, index) => {
    const start = formatTimestamp(cue.startMs, ',');
    const end = formatTimestamp(cue.endMs, ',');
    return `${index + 1}\n${start} --> ${end}\n${cue.text}`;
  });

  return `${blocks.join('\n\n')}\n`;
}