import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, TranscriptRecord } from '@whatsapp-transcribe/core';
import {
  errorMessage,
  exportFormatLabel,
  groupScope,
  groupTranscripts,
  matchesQuery,
  modelLanguageSummary,
  modelRisk,
  normalizeSearch,
  pickRecommended,
  searchTranscriptGroups,
  selectTranscripts,
  senderKey,
  senderLabel,
  settingsLanguages,
  sortTranscripts,
  visibleModels,
} from './format';

function model(partial: Partial<ModelDescriptor> & Pick<ModelDescriptor, 'id' | 'name'>): ModelDescriptor {
  return {
    family: 'whisper',
    role: 'asr',
    languages: ['pt'],
    capabilities: {
      streaming: true,
      translate: false,
      languageDetection: true,
      timestamps: true,
      diarize: false,
    },
    defaultQuant: 'Q4_K_M',
    sizeBytes: 100 * 1024 * 1024,
    license: 'mit',
    ...partial,
  };
}

function record(partial: Partial<TranscriptRecord> & Pick<TranscriptRecord, 'id' | 'chatId' | 'text'>): TranscriptRecord {
  return {
    chatTitle: 'Conversa',
    messageId: 'm1',
    senderName: 'Marina',
    sentAt: '2026-12-08T10:00:00.000Z',
    outgoing: false,
    createdAt: '2026-12-08T10:01:00.000Z',
    segments: [],
    language: 'pt',
    durationMs: 1000,
    inferenceMs: 100,
    modelId: 'model-a',
    ...partial,
  };
}

describe('search helpers', () => {
  it('strips accents and case', () => {
    expect(normalizeSearch('Transcrição ÁGUA')).toBe('transcricao agua');
  });

  it('requires every token to match', () => {
    expect(matchesQuery(['Reunião de equipe', 'Marina'], 'reuniao marina')).toBe(true);
    expect(matchesQuery(['Reunião de equipe'], 'marina')).toBe(false);
    expect(matchesQuery(['qualquer'], '')).toBe(true);
  });
});

describe('modelRisk', () => {
  it('separates small, risky and impossible models', () => {
    expect(modelRisk(400 * 1024 ** 2)).toBe('ok');
    expect(modelRisk(1.7 * 1024 ** 3)).toBe('risky');
    expect(modelRisk(4 * 1024 ** 3)).toBe('unsupported');
    expect(modelRisk(0)).toBe('ok');
  });
});

describe('visibleModels', () => {
  const small = model({ id: 'small', name: 'Small PT', sizeBytes: 400 * 1024 ** 2 });
  const tiny = model({ id: 'tiny', name: 'Tiny EN', languages: ['en'], sizeBytes: 70 * 1024 ** 2 });
  const active = model({ id: 'active', name: 'Active', sizeBytes: 900 * 1024 ** 2 });
  const big = model({ id: 'big', name: 'Big', languages: ['pt', 'en'], sizeBytes: 2 * 1024 ** 3 });
  const all = [big, tiny, small, active];

  it('puts the active model first, then recommended ones in catalog order', () => {
    const result = visibleModels(all, {
      query: '',
      language: 'all',
      installedIds: [],
      activeId: 'active',
    });
    expect(result.map((entry) => entry.id)).toEqual(['active', 'small', 'big', 'tiny']);
  });

  it('keeps the catalog order among recommended models, not the smallest first', () => {
    const nano = model({ id: 'nano', name: 'Nano PT', sizeBytes: 503 * 1024 ** 2 });
    const base = model({ id: 'base', name: 'Base PT', sizeBytes: 81 * 1024 ** 2 });
    const result = visibleModels([nano, base], {
      query: '',
      language: 'pt',
      installedIds: [],
      activeId: null,
    });
    expect(result.map((entry) => entry.id)).toEqual(['nano', 'base']);
  });

  it('filters by language and search', () => {
    const Portuguese = visibleModels(all, {
      query: 'small',
      language: 'pt',
      installedIds: [],
      activeId: null,
    });
    expect(Portuguese.map((entry) => entry.id)).toEqual(['small']);
  });

  it('matches the name without accents', () => {
    const entry = model({ id: 'x', name: 'Whisper Pequeno (Português)' });
    const result = visibleModels([entry], {
      query: 'portugues',
      language: 'all',
      installedIds: [],
      activeId: null,
    });
    expect(result).toHaveLength(1);
  });
});

describe('transcript grouping', () => {
  const first = record({ id: '1', chatId: 'a', text: 'primeira', sentAt: '2026-12-01T10:00:00.000Z' });
  const later = record({ id: '2', chatId: 'a', text: 'segunda', sentAt: '2026-12-02T10:00:00.000Z' });
  const other = record({
    id: '3',
    chatId: 'b',
    text: 'outra conversa',
    chatTitle: 'Família',
    sentAt: '2026-12-03T10:00:00.000Z',
  });

  it('groups by chat, newest first by default', () => {
    const groups = groupTranscripts([later, other, first]);
    expect(groups.map((group) => group.chatId)).toEqual(['b', 'a']);
    expect(groups[1]?.records.map((entry) => entry.id)).toEqual(['2', '1']);
    expect(groups[1]?.title).toBe('Conversa');
    expect(groups[1]?.kind).toBe('chat');
    expect(groups[1]?.senderKey).toBeNull();
  });

  it('groups by chat, oldest first when asked', () => {
    const groups = groupTranscripts([later, other, first], { order: 'oldest' });
    expect(groups.map((group) => group.chatId)).toEqual(['a', 'b']);
    expect(groups[0]?.records.map((entry) => entry.id)).toEqual(['1', '2']);
  });

  it('groups by sender, with Você for the user and the number of conversations', () => {
    const mine = record({
      id: '4',
      chatId: 'a',
      text: 'minha',
      outgoing: true,
      senderName: null,
      sentAt: '2026-12-01T09:00:00.000Z',
    });
    const fromMarinaInB = record({
      id: '5',
      chatId: 'b',
      text: 'oi',
      senderName: 'Marina',
      chatTitle: 'Família',
      sentAt: '2026-12-04T10:00:00.000Z',
    });
    const groups = groupTranscripts([first, mine, fromMarinaInB], { by: 'sender' });
    const [marinaGroup, youGroup] = groups;

    expect(groups.map((group) => group.title)).toEqual(['Marina', 'Você']);
    expect(marinaGroup?.records.map((entry) => entry.id)).toEqual(['5', '1']);
    expect(marinaGroup?.subtitle).toBe('2 conversas');
    expect(marinaGroup?.senderKey).toBe('marina');
    expect(youGroup?.chatId).toBeNull();
    expect(marinaGroup ? groupScope(marinaGroup) : null).toEqual({ senderKey: 'marina' });
    expect(youGroup ? groupScope(youGroup) : null).toEqual({ senderKey: 'you' });
  });

  it('derives a stable sender key regardless of case, accents and null names', () => {
    expect(senderKey(record({ id: '6', chatId: 'a', text: '', senderName: 'MARINA' }))).toBe('marina');
    expect(senderKey(record({ id: '7', chatId: 'a', text: '', senderName: 'João' }))).toBe('joao');
    expect(senderKey(record({ id: '8', chatId: 'a', text: '', senderName: null }))).toBe('unknown');
    expect(senderKey(record({ id: '9', chatId: 'a', text: '', outgoing: true }))).toBe('you');
  });

  it('searches within the group', () => {
    const groups = groupTranscripts([later, other, first]);
    expect(searchTranscriptGroups(groups, 'segunda').map((group) => group.chatId)).toEqual(['a']);
    expect(searchTranscriptGroups(groups, 'familia').map((group) => group.chatId)).toEqual(['b']);
    expect(searchTranscriptGroups(groups, 'nada')).toEqual([]);
  });

  it('labels outgoing and unnamed senders', () => {
    expect(senderLabel(record({ id: '4', chatId: 'a', text: '', outgoing: true }))).toBe('Você');
    expect(senderLabel(record({ id: '5', chatId: 'a', text: '', senderName: null }))).toBe(
      'Participante',
    );
  });
});

describe('transcript selection and order', () => {
  const a1 = record({ id: 'a1', chatId: 'a', text: 'um', sentAt: '2026-12-01T10:00:00.000Z' });
  const a2 = record({ id: 'a2', chatId: 'a', text: 'dois', sentAt: '2026-12-03T10:00:00.000Z' });
  const b1 = record({ id: 'b1', chatId: 'b', text: 'três', senderName: 'João', sentAt: '2026-12-02T10:00:00.000Z' });

  it('sorts newest first or oldest first without mutating the input', () => {
    const input = [a1, b1, a2];
    expect(sortTranscripts(input, 'newest').map((entry) => entry.id)).toEqual(['a2', 'b1', 'a1']);
    expect(sortTranscripts(input, 'oldest').map((entry) => entry.id)).toEqual(['a1', 'b1', 'a2']);
    expect(input.map((entry) => entry.id)).toEqual(['a1', 'b1', 'a2']);
  });

  it('selects by conversation or by sender', () => {
    const all = [a1, a2, b1];
    expect(selectTranscripts(all).map((entry) => entry.id)).toEqual(['a1', 'a2', 'b1']);
    expect(selectTranscripts(all, { chatId: 'a' }).map((entry) => entry.id)).toEqual(['a1', 'a2']);
    expect(selectTranscripts(all, { senderKey: 'joao' }).map((entry) => entry.id)).toEqual(['b1']);
    expect(selectTranscripts(all, { chatId: 'zzz' })).toEqual([]);
  });
});

describe('pickRecommended', () => {
  it('prefers the catalog recommendation', () => {
    const models = [
      model({ id: 'small', name: 'Small' }),
      model({ id: 'cohere-transcribe-2.0-nano', name: 'Cohere Transcribe 2 Nano' }),
    ];
    expect(pickRecommended(models)?.id).toBe('cohere-transcribe-2.0-nano');
  });

  it('falls back to a Portuguese model that fits the browser, then to anything', () => {
    const ptSmall = model({ id: 'pt-small', name: 'PT Small' });
    const huge = model({ id: 'huge', name: 'Huge', sizeBytes: 4 * 1024 ** 3 });
    expect(pickRecommended([huge, ptSmall])?.id).toBe('pt-small');
    expect(pickRecommended([huge])?.id).toBe('huge');
    expect(pickRecommended([])).toBeNull();
  });
});

describe('labels', () => {
  it('maps error codes to Portuguese and falls back to the message', () => {
    expect(errorMessage({ code: 'timeout', message: 'raw' })).toContain('demorou');
    expect(errorMessage({ code: 'transcription_failed', message: 'modelo falhou' })).toBe(
      'A transcrição falhou.',
    );
    expect(errorMessage(null)).toBe('Erro desconhecido.');
  });

  it('labels every export format', () => {
    expect(exportFormatLabel('txt')).toBe('Texto (.txt)');
    expect(exportFormatLabel('srt')).toBe('Legendas SRT (.srt)');
    expect(exportFormatLabel('vtt')).toBe('Legendas WebVTT (.vtt)');
    expect(exportFormatLabel('json')).toBe('JSON (.json)');
    expect(exportFormatLabel('md')).toBe('Markdown (.md)');
  });
});

describe('settingsLanguages', () => {
  it('always offers Portuguese first', () => {
    const languages = settingsLanguages([], [model({ id: 'a', name: 'A', languages: ['en', 'fr'] })]);
    expect(languages[0]).toBe('pt');
    expect(languages).toContain('en');
  });
});

describe('modelLanguageSummary', () => {
  const base = {
    id: 'm',
    name: 'M',
    family: 'f',
    role: 'asr' as const,
    capabilities: { streaming: false, translate: false, languageDetection: false, timestamps: false, diarize: false },
    defaultQuant: 'Q8_0',
    sizeBytes: 1,
    license: null,
  };

  it('puts Portuguese first when the model speaks it', () => {
    expect(modelLanguageSummary({ ...base, languages: ['en', 'fr', 'pt', 'de', 'es'] })).toBe(
      'Português, Inglês, Francês, Alemão +1',
    );
  });

  it('keeps the catalog order when there is no Portuguese', () => {
    expect(modelLanguageSummary({ ...base, languages: ['en', 'fr'] })).toBe('Inglês, Francês');
  });

  it('collapses very long lists but still names Portuguese', () => {
    const many = Array.from({ length: 30 }, (_, index) => `x${index}`);
    expect(modelLanguageSummary({ ...base, languages: [...many, 'pt'] })).toBe('Português e mais 30 idiomas');
    expect(modelLanguageSummary({ ...base, languages: many })).toBe('30 idiomas');
  });
});
