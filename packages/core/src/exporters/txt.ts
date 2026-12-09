import type { ExportDocument } from '../export';
import type { TranscriptRecord } from '../types';
import {
  EMPTY_TEXT,
  formatDuration,
  formatLocalDateTime,
  groupRecords,
  normalizeText,
  senderLabel,
  sortRecords,
} from './shared';
import type { SerializerOptions } from './shared';

/** `[09/12/2026 14:32] Maria (0:42)` */
function recordHeading(record: TranscriptRecord): string {
  const when = formatLocalDateTime(record.sentAt) ?? 'horário desconhecido';
  const duration = formatDuration(record.durationMs);
  const suffix = duration === null ? '' : ` (${duration})`;
  return `[${when}] ${senderLabel(record)}${suffix}`;
}

export function serializeTxt(document: ExportDocument, options?: SerializerOptions): string {
  const records = sortRecords(document.records, options?.order);
  const groups = groupRecords(document, records);
  const lines: string[] = ['Transcrições do WhatsApp'];

  if (groups.length === 1) {
    lines.push(`Conversa: ${groups[0]?.title}`);
  }
  const generatedAt = formatLocalDateTime(document.generatedAt);
  if (generatedAt !== null) lines.push(`Gerado em: ${generatedAt}`);
  const modelName = document.modelName?.trim();
  if (modelName) lines.push(`Modelo: ${modelName}`);

  for (const group of groups) {
    lines.push('');
    if (groups.length > 1) {
      lines.push('----------------------------------------');
      lines.push(`Conversa: ${group.title}`);
      lines.push('----------------------------------------');
      lines.push('');
    }

    group.records.forEach((record, index) => {
      if (index > 0) lines.push('');
      lines.push(recordHeading(record));
      lines.push(normalizeText(record.text) || EMPTY_TEXT);
    });
  }

  return `${lines.join('\n')}\n`;
}