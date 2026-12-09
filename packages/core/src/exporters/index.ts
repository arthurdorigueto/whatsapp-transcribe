/**
 * Transcript serializers.
 *
 * Owned by the **export** agent: everything under `src/exporters/` may be
 * changed there, `../export.ts` (the contract) only with a `refactor(core):`
 * commit.
 *
 * Rules for the implementation:
 *  - pure functions of `ExportDocument`, no DOM, no engine, no network, no
 *    `Date.now()` (the timestamp is already in the document);
 *  - one `Exporter` per entry of `EXPORT_FORMATS` (`txt`, `srt`, `vtt`, `json`,
 *    `md`), `format`/`extension`/`mimeType` filled in;
 *  - senders and times from `TranscriptRecord` (`senderName`, `sentAt`,
 *    `outgoing`) must be used in the human-readable formats, and omitted
 *    gracefully when `null`;
 *  - `srt`/`vtt` use `formatTimestamp` and one cue per `TranscriptSegment`,
 *    falling back to one cue for the whole record when the model has none.
 */

import { AppError } from '../errors';
import type { ExportFormat, Exporter, ExporterFactory } from '../export';
import { EXPORT_FORMATS, exportMimeType } from '../export';
import { serializeJson } from './json';
import { serializeMd } from './md';
import { serializeSrt } from './srt';
import type { RecordOrder } from './shared';
import { serializeTxt } from './txt';
import { serializeVtt } from './vtt';

export type { RecordOrder, SerializerOptions } from './shared';
export { sortRecords } from './shared';

function exporter(format: ExportFormat, serialize: Exporter['serialize']): Exporter {
  return {
    format,
    extension: format,
    mimeType: exportMimeType(format),
    serialize,
  };
}

const EXPORTERS: Readonly<Record<ExportFormat, Exporter>> = {
  txt: exporter('txt', serializeTxt),
  md: exporter('md', serializeMd),
  json: exporter('json', serializeJson),
  srt: exporter('srt', serializeSrt),
  vtt: exporter('vtt', serializeVtt),
};

export const createExporter: ExporterFactory = (format: ExportFormat): Exporter => {
  const found: Exporter | undefined = EXPORTERS[format];
  if (found === undefined) {
    throw new AppError('invalid_request', `Unsupported export format "${String(format)}"`, {
      details: { format, supported: EXPORT_FORMATS },
    });
  }
  return found;
};

/**
 * Human-readable formats honour `order`; `srt`/`vtt` are a timeline and must
 * stay chronological, so the option is ignored for them.
 */
const ORDERED_SERIALIZERS: Readonly<Record<ExportFormat, (options?: { order?: RecordOrder }) => Exporter['serialize']>> = {
  txt: (options) => (document) => serializeTxt(document, options),
  md: (options) => (document) => serializeMd(document, options),
  json: (options) => (document) => serializeJson(document, options),
  srt: () => (document) => serializeSrt(document),
  vtt: () => (document) => serializeVtt(document),
};

/**
 * Same exports as {@link createExporter}, but the caller chooses whether the
 * records are written oldest-first (`chronological`) or newest-first
 * (`reverse`), so a copy/download matches what the transcripts page shows.
 */
export function createOrderedExporter(format: ExportFormat, order: RecordOrder): Exporter {
  const base = createExporter(format);
  return { ...base, serialize: ORDERED_SERIALIZERS[format]({ order }) };
}