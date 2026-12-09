import { afterAll, describe, expect, it } from 'vitest';
import type { ExportDocument } from '../export';
import { EXPORT_FORMATS } from '../export';
import { AppError } from '../errors';
import type { TranscriptRecord } from '../types';
import { createExporter } from './index';
import {
  escapeMarkdown,
  formatDuration,
  formatLocalDateTime,
  senderLabel,
} from './shared';
import { buildSubtitleCues } from './timeline';

/**
 * Local-time tests pin the zone instead of trusting the machine: every
 * expectation below is the same on a laptop in São Paulo, London or Tokyo.
 */
const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = 'America/Sao_Paulo';
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

const BASE_RECORD: TranscriptRecord = {
  id: 'rec-1',
  chatId: 'chat-familia',
  chatTitle: 'Família',
  messageId: 'msg-1',
  senderName: 'Maria',
  sentAt: '2026-12-09T17:32:00.000Z',
  outgoing: false,
  createdAt: '2026-12-09T17:33:00.000Z',
  text: 'Oi, tudo bem?',
  segments: [],
  language: 'pt',
  durationMs: 42_000,
  inferenceMs: 900,
  modelId: 'whisper-small',
};

function record(overrides: Partial<TranscriptRecord> = {}): TranscriptRecord {
  return { ...BASE_RECORD, ...overrides };
}

function document(records: readonly TranscriptRecord[], overrides: Partial<ExportDocument> = {}): ExportDocument {
  return {
    chatTitle: 'Família',
    generatedAt: '2026-12-09T20:00:00.000Z',
    modelName: 'Whisper Small',
    records,
    ...overrides,
  };
}

function text(records: readonly TranscriptRecord[], overrides: Partial<ExportDocument> = {}): string {
  return createExporter('txt').serialize(document(records, overrides));
}

function markdown(records: readonly TranscriptRecord[], overrides: Partial<ExportDocument> = {}): string {
  return createExporter('md').serialize(document(records, overrides));
}

function srt(records: readonly TranscriptRecord[]): string {
  return createExporter('srt').serialize(document(records));
}

function vtt(records: readonly TranscriptRecord[]): string {
  return createExporter('vtt').serialize(document(records));
}

describe('exporter factory', () => {
  it('creates one exporter per supported format with metadata filled in', () => {
    for (const format of EXPORT_FORMATS) {
      const exporter = createExporter(format);
      expect(exporter.format).toBe(format);
      expect(exporter.extension).toBe(format);
      expect(exporter.mimeType).toContain('charset=utf-8');
      expect(typeof exporter.serialize(document([]))).toBe('string');
    }
  });

  it('rejects an unknown format with a typed error', () => {
    expect(() => createExporter('pdf' as never)).toThrowError(AppError);
    try {
      createExporter('pdf' as never);
    } catch (error) {
      expect((error as AppError).code).toBe('invalid_request');
      expect((error as AppError).details).toMatchObject({ format: 'pdf' });
    }
  });
});

describe('shared helpers', () => {
  it('formats dates in local time and in an explicit time zone', () => {
    const iso = '2026-12-09T17:05:00.000Z';
    expect(formatLocalDateTime(iso)).toBe('09/12/2026 14:05');
    expect(formatLocalDateTime(iso, 'America/Sao_Paulo')).toBe('09/12/2026 14:05');
    expect(formatLocalDateTime(iso, 'Asia/Tokyo')).toBe('10/12/2026 02:05');
    expect(formatLocalDateTime(iso, 'UTC')).toBe('09/12/2026 17:05');
    expect(formatLocalDateTime(null)).toBeNull();
    expect(formatLocalDateTime('not a date')).toBeNull();
  });

  it('formats durations as m:ss or h:mm:ss', () => {
    expect(formatDuration(42_000)).toBe('0:42');
    expect(formatDuration(59_600)).toBe('1:00');
    expect(formatDuration(3_723_000)).toBe('1:02:03');
    expect(formatDuration(0)).toBeNull();
    expect(formatDuration(-10)).toBeNull();
    expect(formatDuration(Number.NaN)).toBeNull();
  });

  it('labels outgoing and unknown senders in Portuguese', () => {
    expect(senderLabel(record())).toBe('Maria');
    expect(senderLabel(record({ outgoing: true }))).toBe('Você');
    expect(senderLabel(record({ senderName: null }))).toBe('Remetente desconhecido');
    expect(senderLabel(record({ senderName: '  ' }))).toBe('Remetente desconhecido');
  });

  it('escapes every Markdown construct that could change the layout', () => {
    const escaped = escapeMarkdown(
      ['# título', '**negrito** e _itálico_', '`código` [link](https://x)', '#', '> citação', '- item', '1. item', '---', '| coluna |'].join('\n'),
    );
    expect(escaped.split('\n')).toEqual([
      '\\# título',
      '\\*\\*negrito\\*\\* e \\_itálico\\_',
      '\\`código\\` \\[link\\](https://x)',
      '\\#',
      '\\> citação',
      '\\- item',
      '1\\. item',
      '\\---',
      '\\| coluna \\|',
    ]);
  });

  it('leaves harmless text such as an arrow alone', () => {
    expect(escapeMarkdown('a --> b')).toBe('a --> b');
  });
});

describe('txt exporter', () => {
  it('writes a readable single-chat transcript in Portuguese', () => {
    const output = text([
      record(),
      record({
        id: 'rec-2',
        messageId: 'msg-2',
        outgoing: true,
        senderName: 'Rafael Costa',
        sentAt: '2026-12-09T17:35:00.000Z',
        durationMs: 12_000,
        text: 'Tudo ótimo 👋',
      }),
    ]);

    expect(output).toBe(
      [
        'Transcrições do WhatsApp',
        'Conversa: Família',
        'Gerado em: 09/12/2026 17:00',
        'Modelo: Whisper Small',
        '',
        '[09/12/2026 14:32] Maria (0:42)',
        'Oi, tudo bem?',
        '',
        '[09/12/2026 14:35] Você (0:12)',
        'Tudo ótimo 👋',
        '',
      ].join('\n'),
    );
  });

  it('sorts by sentAt, keeps undated records last and groups conversations', () => {
    const output = text(
      [
        record({ id: 'b2', chatId: 'chat-trabalho', chatTitle: 'Trabalho', messageId: 'm-b2', sentAt: '2026-12-09T17:36:00.000Z', text: 'Segundo do trabalho' }),
        record({ id: 'a2', messageId: 'm-a2', sentAt: '2026-12-09T17:34:00.000Z', text: 'Segundo da família' }),
        record({ id: 'a0', messageId: 'm-a0', sentAt: null, createdAt: '2026-11-01T10:00:00.000Z', text: 'Sem data' }),
        record({ id: 'a1', messageId: 'm-a1', sentAt: '2026-12-09T17:30:00.000Z', text: 'Primeiro da família' }),
        record({ id: 'b1', chatId: 'chat-trabalho', chatTitle: 'Trabalho', messageId: 'm-b1', sentAt: '2026-12-09T17:31:00.000Z', text: 'Primeiro do trabalho' }),
      ],
      { chatTitle: null },
    );

    expect(output.indexOf('Conversa: Família')).toBeLessThan(output.indexOf('Conversa: Trabalho'));
    expect(output.indexOf('Primeiro da família')).toBeLessThan(output.indexOf('Segundo da família'));
    expect(output.indexOf('Segundo da família')).toBeLessThan(output.indexOf('Sem data'));
    expect(output.indexOf('Primeiro do trabalho')).toBeLessThan(output.indexOf('Segundo do trabalho'));
  });

  it('handles a missing sender, time and duration, and empty text', () => {
    const output = text([
      record({
        senderName: null,
        sentAt: null,
        durationMs: 0,
        text: '   ',
      }),
    ]);

    expect(output).toContain('[horário desconhecido] Remetente desconhecido');
    expect(output).not.toContain('()');
    expect(output).toContain('(sem texto transcrito)');
  });

  it('keeps emoji and multi-line text intact', () => {
    const output = text([record({ text: 'Família ❤️\nsegunda linha 🎙️' })]);
    expect(output).toContain('Família ❤️\nsegunda linha 🎙️');
  });
});

describe('md exporter', () => {
  it('writes headings, metadata and an escaped body', () => {
    const output = markdown([
      record({
        text: ['# não é título', '**negrito** e _itálico_', '- não é lista', '1. não é lista', '---'].join('\n'),
      }),
    ]);

    expect(output.startsWith('# Transcrições do WhatsApp\n')).toBe(true);
    expect(output).toContain('- **Conversa:** Família');
    expect(output).toContain('- **Gerado em:** 09/12/2026 17:00');
    expect(output).toContain('- **Modelo:** Whisper Small');
    expect(output).toContain('### Maria — 09/12/2026 14:32 (0:42)');
    expect(output).toContain('\\# não é título');
    expect(output).toContain('\\*\\*negrito\\*\\*');
    expect(output).toContain('\\- não é lista');
    expect(output).toContain('1\\. não é lista');
    expect(output).toContain('\\---');
  });

  it('groups conversations with level-2 headings when there is more than one', () => {
    const output = markdown(
      [
        record({ id: 'a', messageId: 'a', text: 'Família' }),
        record({ id: 'b', chatId: 'chat-trabalho', chatTitle: 'Trabalho', messageId: 'b', text: 'Trabalho' }),
      ],
      { chatTitle: null },
    );

    expect(output).toContain('## Família');
    expect(output).toContain('## Trabalho');
    expect(output).not.toContain('- **Conversa:**');
  });

  it('uses the placeholder for empty transcripts and removes indentation', () => {
    expect(markdown([record({ text: '' })])).toContain('(sem texto transcrito)');
    expect(markdown([record({ text: '    não é código' })])).toContain('\nnão é código\n');
  });
});

describe('json exporter', () => {
  it('is complete and versioned', () => {
    const input = record({
      segments: [{ text: 'Oi', startMs: 0, endMs: 500, words: [{ text: 'Oi', startMs: 0, endMs: 500 }] }],
      text: 'Oi 👋',
    });
    const output = createExporter('json').serialize(document([input]));
    const parsed = JSON.parse(output) as Record<string, unknown>;

    expect(parsed.schema).toBe('whatsapp-transcribe/transcripts');
    expect(parsed.version).toBe(1);
    expect(parsed.generatedAt).toBe('2026-12-09T20:00:00.000Z');
    expect(parsed.chatTitle).toBe('Família');
    expect(parsed.modelName).toBe('Whisper Small');
    expect(parsed.recordCount).toBe(1);
    expect(parsed.records).toEqual([JSON.parse(JSON.stringify(input))]);
    expect(output.endsWith('\n')).toBe(true);
  });

  it('sorts records chronologically', () => {
    const output = createExporter('json').serialize(
      document([
        record({ id: 'later', messageId: 'later', sentAt: '2026-12-09T18:00:00.000Z' }),
        record({ id: 'earlier', messageId: 'earlier', sentAt: '2026-12-09T17:00:00.000Z' }),
      ]),
    );
    const parsed = JSON.parse(output) as { records: { id: string }[] };
    expect(parsed.records.map((entry) => entry.id)).toEqual(['earlier', 'later']);
  });
});

describe('srt exporter', () => {
  it('builds a cumulative timeline with a sender prefix', () => {
    const output = srt([
      record({ durationMs: 2_000, text: 'Primeira' }),
      record({
        id: 'rec-2',
        messageId: 'msg-2',
        outgoing: true,
        sentAt: '2026-12-09T17:40:00.000Z',
        durationMs: 3_000,
        text: 'Segunda',
      }),
    ]);

    expect(output).toBe(
      [
        '1',
        '00:00:00,000 --> 00:00:02,000',
        'Maria: Primeira',
        '',
        '2',
        '00:00:02,500 --> 00:00:05,500',
        'Você: Segunda',
        '',
      ].join('\n'),
    );
  });

  it('emits one cue per segment, keeping relative offsets', () => {
    const output = srt([
      record({
        durationMs: 5_000,
        text: 'Oi Tudo bem?',
        segments: [
          { text: 'Oi', startMs: 0, endMs: 1_000 },
          { text: 'Tudo bem?', startMs: 1_000, endMs: 2_500 },
        ],
      }),
    ]);

    expect(output).toBe(
      [
        '1',
        '00:00:00,000 --> 00:00:01,000',
        'Maria: Oi',
        '',
        '2',
        '00:00:01,000 --> 00:00:02,500',
        'Maria: Tudo bem?',
        '',
      ].join('\n'),
    );
  });

  it('neutralises arrow-like text and sender names, and skips empty transcripts', () => {
    const output = srt([
      record({ senderName: 'a --> b', text: 'ele falou --> isso' }),
      record({ id: 'empty', messageId: 'empty', durationMs: 1_000, text: '   ' }),
    ]);

    expect(output).toContain('a → b: ele falou → isso');
    expect(output).not.toContain('falou --> isso');
    expect(output.match(/-->/g)).toHaveLength(1);
  });
});

describe('vtt exporter', () => {
  it('writes a valid header, NOTE metadata and escaped cues', () => {
    const output = vtt([record({ durationMs: 2_000, text: 'Olá & <b>bem</b>' })]);

    expect(output.startsWith('WEBVTT\n')).toBe(true);
    expect(output).toContain('Kind: captions');
    expect(output).toContain('Language: pt');
    expect(output).toContain('NOTE\nExportado em 09/12/2026 17:00\nModelo: Whisper Small\nConversa: Família');
    expect(output).toContain('00:00:00.000 --> 00:00:02.000');
    expect(output).toContain('Maria: Olá &amp; &lt;b&gt;bem&lt;/b&gt;');
    expect(output.includes('-->')).toBe(true);
  });

  it('never lets record text terminate a cue', () => {
    const output = vtt([record({ text: 'antes --> depois\n\noutra linha' })]);
    const cueLines = output.split('\n').filter((line) => line.includes('-->'));
    expect(cueLines).toHaveLength(1);
    expect(output).toContain('antes → depois\noutra linha');
  });

  it('omits the language when records disagree', () => {
    const output = vtt([
      record({ language: 'pt' }),
      record({ id: 'en', messageId: 'en', language: 'en' }),
    ]);
    expect(output).not.toContain('Language:');
  });
});

describe('subtitle timeline', () => {
  it('advances by the record duration, not by the wall clock', () => {
    const cues = buildSubtitleCues([
      record({ durationMs: 1_000 }),
      record({ id: 'second', messageId: 'second', sentAt: '2026-12-10T10:00:00.000Z', durationMs: 1_000 }),
    ]);

    expect(cues.map((cue) => [cue.startMs, cue.endMs])).toEqual([
      [0, 1_000],
      [1_500, 2_500],
    ]);
  });

  it('falls back to two seconds when the duration is unknown', () => {
    const cues = buildSubtitleCues([record({ durationMs: 0, segments: [], text: 'Oi' })]);
    expect(cues[0]).toMatchObject({ startMs: 0, endMs: 2_000 });
  });
});