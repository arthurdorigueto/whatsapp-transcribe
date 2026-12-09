import type { ExportDocument } from '../export';
import { formatTimestamp } from '../export';
import { buildSubtitleCues } from './timeline';
import {
  commonLanguage,
  escapeVtt,
  formatLocalDateTime,
  groupRecords,
  sortRecords,
} from './shared';

/** Replaces `-->` and blank lines so a header line cannot end the NOTE block. */
function noteLine(value: string): string {
  return escapeVtt(value).replace(/\n/g, ' ');
}

export function serializeVtt(document: ExportDocument): string {
  const records = sortRecords(document.records);
  const groups = groupRecords(document, records);
  const lines: string[] = ['WEBVTT', 'Kind: captions'];

  const language = commonLanguage(records);
  if (language !== null) lines.push(`Language: ${escapeVtt(language)}`);

  const note: string[] = [];
  const generatedAt = formatLocalDateTime(document.generatedAt);
  if (generatedAt !== null) note.push(`Exportado em ${generatedAt}`);
  const modelName = document.modelName?.trim();
  if (modelName) note.push(`Modelo: ${modelName}`);
  if (groups.length === 1 && groups[0]) {
    note.push(`Conversa: ${groups[0].title}`);
  }
  if (note.length > 0) {
    lines.push('', 'NOTE', ...note.map(noteLine));
  }

  const cues = buildSubtitleCues(records);
  if (cues.length > 0) {
    lines.push('');
    for (const cue of cues) {
      const start = formatTimestamp(cue.startMs, '.');
      const end = formatTimestamp(cue.endMs, '.');
      lines.push(`${start} --> ${end}`, escapeVtt(cue.text), '');
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  }

  return `${lines.join('\n')}\n`;
}