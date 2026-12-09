import { describe, expect, it } from 'vitest';
import { AppError } from '@whatsapp-transcribe/core';
import { loadBundledCatalog } from './bundled-catalog.js';
import { parseCatalog, SUPPORTED_CATALOG_SCHEMA } from './catalog/schema.js';

function minimalCatalog(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: SUPPORTED_CATALOG_SCHEMA,
    transcribeCpp: '0.6.0',
    languageDetector: 'lang-id-voxlingua107-ecapa',
    englishPicks: { best: 'tiny', fast: 'tiny', accurate: 'tiny' },
    models: [
      {
        id: 'tiny',
        name: 'Tiny',
        description: '',
        repository: 'handy-computer/tiny-gguf',
        revision: 'a'.repeat(40),
        previousRevisions: [],
        license: 'mit',
        family: 'whisper',
        parameters: '39M',
        languages: ['en'],
        capabilities: {
          streaming: false,
          translate: true,
          languageDetection: true,
          timestamps: true,
          diarize: false,
        },
        quant: 'Q8_0',
        role: 'asr',
        curated: true,
        minEngine: '0.6.0',
        timestampGranularities: ['segment'],
        maxAudioSeconds: null,
        longFormStrategy: null,
        files: {
          Q8_0: { filename: 'tiny-Q8_0.gguf', size: 42, sha256: 'b'.repeat(64) },
        },
      },
    ],
    ...overrides,
  };
}

describe('parseCatalog', () => {
  it('parses a valid catalog', () => {
    const catalog = parseCatalog(minimalCatalog());
    expect(catalog.schema).toBe(SUPPORTED_CATALOG_SCHEMA);
    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]?.id).toBe('tiny');
    expect(catalog.models[0]?.files['Q8_0']?.size).toBe(42);
  });

  it.each([
    ['not an object', 'nope'],
    ['an array', []],
    ['a null', null],
  ])('rejects %s', (_label, value) => {
    expect(() => parseCatalog(value)).toThrow(AppError);
  });

  it('rejects an unsupported schema', () => {
    expect(() => parseCatalog(minimalCatalog({ schema: 99 }))).toThrow(/Unsupported catalog schema/);
  });

  it('rejects an empty model list', () => {
    expect(() => parseCatalog(minimalCatalog({ models: [] }))).toThrow(/no models/);
  });

  it('rejects a non-hex checksum', () => {
    const catalog = minimalCatalog();
    const models = catalog['models'] as Array<Record<string, unknown>>;
    const files = models[0]!['files'] as Record<string, Record<string, unknown>>;
    files['Q8_0']!['sha256'] = 'not-a-digest';
    expect(() => parseCatalog(catalog)).toThrow(/sha256/);
  });

  it('rejects a default quant missing from files', () => {
    expect(() => parseCatalog(minimalCatalog())).not.toThrow();
    const catalog = minimalCatalog();
    (catalog['models'] as Array<Record<string, unknown>>)[0]!['quant'] = 'Q4_K_M';
    expect(() => parseCatalog(catalog)).toThrow(/no matching entry/);
  });

  it('rejects duplicate model ids', () => {
    const catalog = minimalCatalog();
    const models = catalog['models'] as Array<Record<string, unknown>>;
    models.push({ ...models[0] });
    expect(() => parseCatalog(catalog)).toThrow(/Duplicate model id/);
  });

  it('rejects an unknown role', () => {
    const catalog = minimalCatalog();
    (catalog['models'] as Array<Record<string, unknown>>)[0]!['role'] = 'ocr';
    expect(() => parseCatalog(catalog)).toThrow(/role is unknown/);
  });
});

describe('bundled catalog snapshot', () => {
  const catalog = loadBundledCatalog();

  it('is schema 2 and pins transcribe.cpp 0.6.0', () => {
    expect(catalog.schema).toBe(2);
    expect(catalog.transcribeCpp).toBe('0.6.0');
  });

  it('contains the full Handy model list', () => {
    expect(catalog.models.length).toBeGreaterThan(70);
    const ids = new Set(catalog.models.map((model) => model.id));
    expect(ids.size).toBe(catalog.models.length);
  });

  it('marks whisper-tiny as an ASR model with a default file', () => {
    const tiny = catalog.models.find((model) => model.id === 'whisper-tiny');
    expect(tiny?.role).toBe('asr');
    expect(tiny?.files[tiny.quant]?.filename).toBe('whisper-tiny-Q8_0.gguf');
    expect(tiny?.repository).toBe('handy-computer/whisper-tiny-gguf');
  });

  it('has a pinned revision and an existing default file for every ASR model', () => {
    for (const model of catalog.models.filter((candidate) => candidate.role === 'asr')) {
      expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
      const file = model.files[model.quant];
      expect(file, `${model.id} default quant ${model.quant}`).toBeDefined();
      expect(file?.size).toBeGreaterThan(0);
    }
  });

  it('is cached between calls', () => {
    expect(loadBundledCatalog()).toBe(catalog);
  });
});