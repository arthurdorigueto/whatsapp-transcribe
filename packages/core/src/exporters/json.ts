import type { ExportDocument } from '../export';
import { sortRecords } from './shared';
import type { SerializerOptions } from './shared';

/**
 * Version of the JSON payload. Bump it only for a breaking change; additive
 * fields keep the same version.
 */
export const JSON_EXPORT_VERSION = 1;

/** Stable identifier of the JSON shape, for consumers that sniff the file. */
export const JSON_EXPORT_SCHEMA = 'whatsapp-transcribe/transcripts';

/**
 * Complete, versioned dump: every field of every `TranscriptRecord` is kept
 * (segments and words included), plus the document metadata.
 */
export function serializeJson(document: ExportDocument, options?: SerializerOptions): string {
  const records = sortRecords(document.records, options?.order);
  const payload = {
    schema: JSON_EXPORT_SCHEMA,
    version: JSON_EXPORT_VERSION,
    generatedAt: document.generatedAt,
    chatTitle: document.chatTitle,
    modelName: document.modelName,
    recordCount: records.length,
    records,
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}