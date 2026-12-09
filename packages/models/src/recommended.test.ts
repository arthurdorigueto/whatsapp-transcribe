import { describe, expect, it } from 'vitest';
import { loadBundledCatalog } from './bundled-catalog.js';
import { recommendedModels } from './recommended.js';
import { makeTestCatalog } from './test/fixtures.js';

describe('recommendedModels', () => {
  it('only returns ASR models that advertise the language', () => {
    const catalog = loadBundledCatalog();
    const recommended = recommendedModels(catalog, 'pt');
    expect(recommended.length).toBeGreaterThan(0);
    expect(recommended.every((model) => model.role === 'asr')).toBe(true);
    expect(recommended.every((model) => model.languages.includes('pt'))).toBe(true);
  });

  it('leads the bundled catalog with the measured pt-BR picks', () => {
    const catalog = loadBundledCatalog();
    const ids = recommendedModels(catalog, 'pt')
      .slice(0, 3)
      .map((model) => model.id);
    expect(ids).toEqual(['cohere-transcribe-2.0-nano', 'parakeet-tdt-0.6b-v3', 'whisper-base']);
  });

  it('applies the ranking order', () => {
    const fixture = makeTestCatalog();
    const recommended = recommendedModels(fixture.catalog, 'pt', ['future-test', 'tiny-test']);
    expect(recommended.map((model) => model.id)).toEqual(['future-test', 'tiny-test']);
  });

  it('filters by language and keeps unranked models last in catalog order', () => {
    const fixture = makeTestCatalog();
    const recommended = recommendedModels(fixture.catalog, 'en', ['future-test']);
    expect(recommended.map((model) => model.id)).toEqual(['tiny-test']);
  });

  it('is case insensitive about the language code', () => {
    const fixture = makeTestCatalog();
    expect(recommendedModels(fixture.catalog, 'PT', []).map((model) => model.id)).toEqual([
      'tiny-test',
      'future-test',
    ]);
  });
});