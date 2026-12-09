import { describe, expect, it } from 'vitest';
import type { ExportDocument } from '../export';
import type { TranscriptRecord } from '../types';
import { createExporter, createOrderedExporter, sortRecords } from './index';

/**
 * The transcripts page lets the user pick "mais recentes primeiro"; copies and
 * downloads must follow that choice, while the subtitle formats stay in
 * chronological order because their timestamps are cumulative.
 */
function record(id: string, sentAt: string, overrides: Partial<TranscriptRecord> = {}): TranscriptRecord {
  return {
    id,
    chatId: 'chat-1',
    chatTitle: 'Equipe',
    messageId: `msg-${id}`,
    senderName: 'Maria',
    sentAt,
    outgoing: false,
    createdAt: sentAt,
    text: `Texto ${id}`,
    segments: [],
    language: 'pt',
    durationMs: 1_000,
    inferenceMs: 100,
    modelId: 'whisper-small',
    ...overrides,
  };
}

const OLD = record('old', '2026-12-01T10:00:00.000Z');
const MIDDLE = record('middle', '2026-12-02T10:00:00.000Z');
const NEW = record('new', '2026-12-03T10:00:00.000Z');

function document(records: readonly TranscriptRecord[]): ExportDocument {
  return {
    chatTitle: 'Equipe',
    generatedAt: '2026-12-09T20:00:00.000Z',
    modelName: 'Whisper Small',
    records,
  };
}

describe('sortRecords order option', () => {
  it('keeps the archival oldest-first order by default', () => {
    expect(sortRecords([NEW, OLD, MIDDLE]).map((item) => item.id)).toEqual(['old', 'middle', 'new']);
    expect(sortRecords([NEW, OLD, MIDDLE], 'chronological').map((item) => item.id)).toEqual([
      'old',
      'middle',
      'new',
    ]);
  });

  it('reverses to newest-first without mutating the input', () => {
    const input = [NEW, OLD, MIDDLE];
    expect(sortRecords(input, 'reverse').map((item) => item.id)).toEqual(['new', 'middle', 'old']);
    expect(input.map((item) => item.id)).toEqual(['new', 'old', 'middle']);
  });
});

describe('createOrderedExporter', () => {
  it('matches createExporter when the order is chronological', () => {
    const documentWithRecords = document([NEW, OLD]);
    expect(createOrderedExporter('txt', 'chronological').serialize(documentWithRecords)).toBe(
      createExporter('txt').serialize(documentWithRecords),
    );
  });

  it('carries the format metadata of the base exporter', () => {
    const exporter = createOrderedExporter('md', 'reverse');
    expect(exporter.format).toBe('md');
    expect(exporter.extension).toBe('md');
    expect(exporter.mimeType).toBe(createExporter('md').mimeType);
  });

  it('writes txt and md newest first when reversed', () => {
    const documentWithRecords = document([OLD, MIDDLE, NEW]);

    const reversedTxt = createOrderedExporter('txt', 'reverse').serialize(documentWithRecords);
    expect(reversedTxt.indexOf('Texto new')).toBeLessThan(reversedTxt.indexOf('Texto old'));

    const chronologicalTxt = createOrderedExporter('txt', 'chronological').serialize(documentWithRecords);
    expect(chronologicalTxt.indexOf('Texto old')).toBeLessThan(chronologicalTxt.indexOf('Texto new'));

    const reversedMd = createOrderedExporter('md', 'reverse').serialize(documentWithRecords);
    expect(reversedMd.indexOf('Texto new')).toBeLessThan(reversedMd.indexOf('Texto old'));
  });

  it('keeps the JSON payload reversed in the records array only', () => {
    const payload = JSON.parse(
      createOrderedExporter('json', 'reverse').serialize(document([OLD, MIDDLE, NEW])),
    ) as { recordCount: number; records: { id: string }[] };
    expect(payload.recordCount).toBe(3);
    expect(payload.records.map((item) => item.id)).toEqual(['new', 'middle', 'old']);
  });

  it('leaves subtitle timelines chronological, whatever the order', () => {
    const cues = createOrderedExporter('srt', 'reverse').serialize(document([MIDDLE, OLD]));
    expect(cues.indexOf('Texto old')).toBeLessThan(cues.indexOf('Texto middle'));
    expect(cues).toContain('00:00:00,000');
  });

  it('still rejects an unknown format', () => {
    expect(() => createOrderedExporter('pdf' as never, 'reverse')).toThrow(/Unsupported export format/);
  });
});