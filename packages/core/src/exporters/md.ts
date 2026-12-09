import type { ExportDocument } from '../export';
import type { TranscriptRecord } from '../types';
import {
  EMPTY_TEXT,
  escapeMarkdown,
  formatDuration,
  formatLocalDateTime,
  groupRecords,
  normalizeText,
  senderLabel,
  sortRecords,
} from './shared';
import type { SerializerOptions } from './shared';

function recordHeading(record: TranscriptRecord): string {
  const when = formatLocalDateTime(record.sentAt) ?? 'horário desconhecido';
  const duration = formatDuration(record.durationMs);
  const suffix = duration === null ? '' : ` (${duration})`;
  return `### ${escapeMarkdown(senderLabel(record))} — ${when}${suffix}`;
}

export function serializeMd(document: ExportDocument, options?: SerializerOptions): string {
  const records = sortRecords(document.records, options?.order);
  const groups = groupRecords(document, records);
  const lines: string[] = ['# Transcrições do WhatsApp', ''];

  if (groups.length === 1) {
    lines.push(`- **Conversa:** ${escapeMarkdown(groups[0]?.title ?? '')}`);
  }
  const generatedAt = formatLocalDateTime(document.generatedAt);
  if (generatedAt !== null) lines.push(`- **Gerado em:** ${generatedAt}`);
  const modelName = document.modelName?.trim();
  if (modelName) lines.push(`- **Modelo:** ${escapeMarkdown(modelName)}`);

  for (const group of groups) {
    if (groups.length > 1) {
      lines.push('', `## ${escapeMarkdown(group.title)}`);
    }

    for (const record of group.records) {
      // Speech has no meaningful indentation; trimming it also keeps a line of
      // four spaces from turning into a Markdown code block.
      const body = normalizeText(record.text)
        .split('\n')
        .map((line) => line.trimStart())
        .join('\n');
      lines.push('', recordHeading(record));
      lines.push(escapeMarkdown(body || EMPTY_TEXT));
    }
  }

  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return `${lines.join('\n')}\n`;
}