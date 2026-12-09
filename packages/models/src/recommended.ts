/**
 * Portuguese recommendations.
 *
 * This is deliberately the only place that ranks models. The order comes from
 * the CPU benchmark in `tools/bench/results/results.md` (synthetic pt-BR
 * corpus, `transcribe.cpp`, Apple M4): default is Cohere Transcribe 2 Nano
 * Q8_0 (3.0% WER, 27.7x realtime on 10 threads, 646 MB RSS), alternative is
 * Parakeet TDT 0.6B v3 Q8_0 (4.6% WER, 21.6x), and the light option is
 * Whisper Base Q8_0 (8.7% WER, 85 MB file, 176 MB RSS). Nemotron 0.6B has a
 * better WER than Parakeet but needs 1.2 GB, so it comes after the light
 * option. See `docs/research/models-pt.md` for the discussion.
 *
 * Editing this array is all that is needed to change what the UI suggests for
 * pt-BR. Unknown ids are ignored, so a catalog refresh cannot break it. Only
 * multilingual ASR models that advertise `pt` in `languages` are eligible;
 * anything unranked keeps catalog order behind the list below.
 */

import type { LanguageCode } from '@whatsapp-transcribe/core';
import type { Catalog, CatalogModel } from './catalog/schema.js';
import { asrModels } from './descriptor.js';

export const PORTUGUESE_MODEL_RANKING: readonly string[] = [
  'cohere-transcribe-2.0-nano',
  'parakeet-tdt-0.6b-v3',
  'whisper-base',
  'nemotron-labs-unified-asr-0.6b',
  'whisper-small',
  'whisper-medium',
  'whisper-large-v3-turbo',
  'whisper-large-v3',
  'whisper-tiny',
];

/**
 * Returns catalog models in recommendation order for `language`, limited to
 * ASR models that list the language. Models absent from the ranking come last,
 * in catalog order, so a refreshed catalog still offers new models.
 */
export function recommendedModels(
  catalog: Catalog,
  language: LanguageCode = 'pt',
  ranking: readonly string[] = PORTUGUESE_MODEL_RANKING,
): CatalogModel[] {
  const eligible = asrModels(catalog).filter((model) =>
    model.languages.some((code) => code.toLowerCase() === language.toLowerCase()),
  );

  const position = new Map<string, number>();
  ranking.forEach((id, index) => position.set(id, index));

  return [...eligible].sort((left, right) => {
    const leftIndex = position.get(left.id) ?? Number.POSITIVE_INFINITY;
    const rightIndex = position.get(right.id) ?? Number.POSITIVE_INFINITY;
    return leftIndex === rightIndex ? 0 : leftIndex - rightIndex;
  });
}